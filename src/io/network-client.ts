import {
  BoxGeometry,
  Color,
  DoubleSide,
  EdgesGeometry,
  Matrix3,
  Object3D,
  Vector2,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import NaiveRenderer from '../visuals/NaiveRenderer';
import { CartoonRenderer } from '../visuals/CartoonRenderer';
import { SimpleCartoonRenderer } from '../visuals/SimpleCartoonRenderer';
import { ProteinSurfaceRenderer } from '../visuals/ProteinSurfaceRenderer';
import { AvatarRendering } from '../visuals/avatar-rendering';
import { InteractionManager, InteractionUpdate } from '../tools/interaction-manager';
import {
  LiveAvatarState,
  LiveInteractionState,
  LiveSceneTransform,
  LiveSelectionState,
  normalizeLivePayload,
  ROOT_SELECTION_ID,
} from '../core/live-frame-state';
import { AvatarComponentsState } from '../core/avatar-state';
import { applySuggestions, suggestions } from '../state';
import {
  CommandRegisterData,
  CommandRequestData,
  SendMessageData as WorkerSendMessageData,
  ServerCommandMessage,
} from './workers/websocket-worker';
import { buildAtomColors } from './trajectory-loader';
import {
  applyLiveSceneTransform,
  copySceneState,
  sceneStateChanged,
  SceneStateTuple,
  simulationToWorld,
  updateSceneMatrixWorld,
  writeSceneState,
} from '../core/scene-transform';
import { CursorState } from '../core/primitives';
import { PrimitivesRenderer } from '../visuals/primitives-renderer';
import { ConnectionHealth } from './connection-health';

interface NetworkClientOptions {
  objects: Object3D;
  cameraControls: OrbitControls;
  liveRenderer: NaiveRenderer;
  cartoonRenderer: CartoonRenderer;
  simpleCartoonRenderer: SimpleCartoonRenderer;
  surfaceRenderer: ProteinSurfaceRenderer;
  avatarRendering: AvatarRendering;
  interactionManager: InteractionManager;
  primitivesRenderer: PrimitivesRenderer;
  onStateDelta: (updates: Record<string, unknown> | undefined, removals: string[] | undefined) => void;
  onStateReset: () => void;
}

type SharedStateUpdate = {
  updates?: Record<string, unknown>;
  removals?: string[];
};

export type UserCommand = {
  name: string;
  label?: string;
  icon?: string;
};

const BOX_EDGE_WIDTH_PX = 3;
const MAX_PENDING_SCENES = 64;
const SCENE_ECHO_EPSILON = 1e-4;
const USER_COMMANDS_REFRESH_MS = 1000;

const RENDERER_NAIVE = 0;
const RENDERER_CARTOON = 1;
const RENDERER_CARTOON_SPLINE = 2;
const RENDERER_SURFACE = 3;

export type ProteinRendererStyle = 'simple' | 'advanced' | 'surface';

function rendererKind(renderer: string | undefined, style: ProteinRendererStyle): number {
  if (renderer && renderer.startsWith('cartoon')) {
    if (style === 'surface') {
      return RENDERER_SURFACE;
    }
    return style === 'simple' ? RENDERER_CARTOON : RENDERER_CARTOON_SPLINE;
  }
  return RENDERER_NAIVE;
}

export class NetworkClient {
  private readonly objects: Object3D;
  private readonly cameraControls: OrbitControls;
  private readonly liveRenderer: NaiveRenderer;
  private readonly cartoonRenderer: CartoonRenderer;
  private readonly simpleCartoonRenderer: SimpleCartoonRenderer;
  private readonly surfaceRenderer: ProteinSurfaceRenderer;
  private readonly avatarRendering: AvatarRendering;
  private readonly interactionManager: InteractionManager;
  private readonly primitivesRenderer: PrimitivesRenderer;
  private readonly onStateDelta: NetworkClientOptions['onStateDelta'];
  private readonly onStateReset: NetworkClientOptions['onStateReset'];
  private readonly worker: Worker;
  private readonly channel = new MessageChannel();
  private readonly connectionHealth = new ConnectionHealth();
  private connectionId = 0;
  private stateFlushTimer: number | undefined;
  private userCommandsRefreshTimer: number | undefined;
  private nextUserCommandsRefreshId = 0;
  private activeUserCommandsRefreshId: number | undefined;

  private topologyNames: string[] | null = null;
  private topologyResidues: Int32Array | null = null;
  private topologyResidueNames: string[] | null = null;
  private topologyChains: Uint32Array | null = null;
  private lastElements: Uint8Array | null = null;
  private lastBonds: Uint32Array | null = null;
  private lastPositions: Float32Array | null = null;
  private lastSelections: LiveSelectionState[] = [];
  private proteinRendererStyle: ProteinRendererStyle = 'advanced';

  setProteinRendererStyle(style: ProteinRendererStyle) {
    if (style === this.proteinRendererStyle) {
      return;
    }
    this.proteinRendererStyle = style;
    this.applyRenderers();
  }
  private lastSelectionSignature = '';

  private readonly boxEdgesGeometry = new LineSegmentsGeometry();
  private readonly boxEdgesMaterial = new LineMaterial({
    color: 'orange',
    transparent: true,
    opacity: 0.9,
    linewidth: BOX_EDGE_WIDTH_PX,
    resolution: new Vector2(1, 1),
    side: DoubleSide,
  });
  private readonly boxEdges = new LineSegments2(this.boxEdgesGeometry, this.boxEdgesMaterial);
  private readonly sharedState: Record<string, unknown> = {};
  private readonly pendingCommands = new Map<number, (value: unknown) => void>();
  private readonly localAvatarId = this.createLocalAvatarId();
  private readonly localAvatarName = `WebXR`;
  private readonly localAvatarColor = this.createLocalAvatarColor();
  private hasBox = false;
  private readonly pendingSentScenes: SceneStateTuple[] = [];
  private readonly incomingSceneState: SceneStateTuple = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  private readonly sceneCenter = new Vector3(0.5, 0.5, 0.5);
  private readonly sceneCenterWorld = new Vector3();
  private readonly currentSceneState: SceneStateTuple = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  private readonly lastSentSceneState: SceneStateTuple = [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
  private readonly localInteractionIds = new Set<string>();
  private remoteInteractions: LiveInteractionState[] = [];
  private hasSentSceneState = false;
  private nextCommandId = 1;
  private notificationHandler: ((message: string) => void) | null = null;
  private userCommandsHandler: ((commands: UserCommand[]) => void) | null = null;
  private userCommands: UserCommand[] = [];
  private userCommandsSignature = '';
  private readonly publishedCursorKeys = new Set<string>();
  private readonly lastSentCursors = new Map<string, string>();

  private readonly boxMatrix = new Matrix3();
  private readonly boxAxisX = new Vector3();
  private readonly boxAxisY = new Vector3();
  private readonly boxAxisZ = new Vector3();
  private readonly boxSize = new Vector3();
  private readonly boxHalfSize = new Vector3();
  private readonly boxResolution = new Vector2();

  constructor(options: NetworkClientOptions) {
    this.objects = options.objects;
    this.cameraControls = options.cameraControls;
    this.liveRenderer = options.liveRenderer;
    this.cartoonRenderer = options.cartoonRenderer;
    this.simpleCartoonRenderer = options.simpleCartoonRenderer;
    this.surfaceRenderer = options.surfaceRenderer;
    this.avatarRendering = options.avatarRendering;
    this.interactionManager = options.interactionManager;
    this.primitivesRenderer = options.primitivesRenderer;
    this.onStateDelta = options.onStateDelta;
    this.onStateReset = options.onStateReset;
    this.interactionManager.setOwnerId(this.localAvatarId);

    this.boxEdges.visible = false;
    this.boxEdges.frustumCulled = false;
    this.boxEdges.onBeforeRender = (renderer) => {
      const webglRenderer = renderer as WebGLRenderer;
      webglRenderer.getDrawingBufferSize(this.boxResolution);
      this.boxEdgesMaterial.resolution.copy(this.boxResolution);
    };
    this.updateBoxEdgeResolution();
    window.addEventListener('resize', this.updateBoxEdgeResolution);
    this.objects.add(this.boxEdges);

    this.worker = new Worker(new URL('workers/websocket-worker.ts', import.meta.url), { type: 'module' });
    this.worker.postMessage({ port: this.channel.port2 }, { transfer: [this.channel.port2] });
    this.channel.port1.addEventListener('message', this.onWorkerMessage);
    this.channel.port1.start();
  }

  connect(host: string) {
    this.stopStateFlush();
    this.stopUserCommandsRefresh();
    this.connectionId += 1;
    this.connectionHealth.setStatus('connecting');
    writeSceneState(this.objects, this.lastSentSceneState);
    this.hasSentSceneState = true;
    this.localInteractionIds.clear();
    this.resetUserCommands();
    this.primitivesRenderer.clear();
    this.onStateReset();
    this.publishedCursorKeys.clear();
    this.lastSentCursors.clear();
    this.topologyNames = null;
    this.topologyResidues = null;
    this.topologyResidueNames = null;
    this.topologyChains = null;
    this.lastElements = null;
    this.lastBonds = null;
    this.lastPositions = null;
    this.lastSelections = [];
    this.lastSelectionSignature = '';
    this.cartoonRenderer.visible = false;
    this.simpleCartoonRenderer.visible = false;
    this.surfaceRenderer.visible = false;
    this.liveRenderer.visible = true;
    this.worker.postMessage({ host, connectionId: this.connectionId });
  }

  getConnectionHealth() {
    return this.connectionHealth.snapshot(performance.now());
  }

  setNotificationHandler(handler: (message: string) => void) {
    this.notificationHandler = handler;
  }

  setUserCommandsHandler(handler: (commands: UserCommand[]) => void) {
    this.userCommandsHandler = handler;
    handler(this.userCommands);
  }

  private get notifyCommandName(): string {
    return `${this.localAvatarId}/notify`;
  }

  private registerNotifyCommand() {
    const register: CommandRegisterData = {
      name: this.notifyCommandName,
      arguments: { message: '' },
    };
    this.channel.port1.postMessage({ command: { register } });
  }

  sendInteractionUpdate(interactionId: string, interaction: InteractionUpdate | null) {
    if (interaction === null) {
      this.localInteractionIds.delete(interactionId);
    } else {
      this.localInteractionIds.add(interactionId);
    }

    const state: SharedStateUpdate = interaction === null
      ? { removals: [`interaction.${interactionId}`] }
      : {
          updates: {
            [`interaction.${interactionId}`]: {
              ...(interaction.properties ?? {}),
              position: interaction.position,
              particles: interaction.particles,
              interaction_type: interaction.interaction_type ?? 'spring',
              scale: interaction.scale ?? 100,
              mass_weighted: interaction.mass_weighted ?? true,
            },
          },
        };

    this.connectionHealth.queueState(state.updates, state.removals);
  }

  updateLocalState(avatarComponents: AvatarComponentsState, cursors: CursorState[] = []) {
    const updates: Record<string, unknown> = {};
    const removals: string[] = [];
    writeSceneState(this.objects, this.currentSceneState);
    const sceneChanged = !this.hasSentSceneState
      || sceneStateChanged(this.currentSceneState, this.lastSentSceneState);
    if (sceneChanged) {
      updates.scene = [...this.currentSceneState];
      copySceneState(this.currentSceneState, this.lastSentSceneState);
      this.hasSentSceneState = true;
      this.pendingSentScenes.push([...this.currentSceneState] as SceneStateTuple);
      if (this.pendingSentScenes.length > MAX_PENDING_SCENES) {
        this.pendingSentScenes.shift();
      }
    }

    updates[`avatar.${this.localAvatarId}`] = {
      playerid: this.localAvatarId,
      name: this.localAvatarName,
      color: this.localAvatarColor,
      components: avatarComponents,
    };

    const nextCursorKeys = new Set<string>();
    for (const cursor of cursors) {
      const key = `cursor.${this.localAvatarId}.${cursor.handedness}`;
      nextCursorKeys.add(key);

      const value = {
        ownerid: this.localAvatarId,
        position: cursor.position,
        rotation: cursor.rotation,
        heldbuttons: cursor.heldbuttons,
        joystick: cursor.joystick,
      };

      const serialized = JSON.stringify(value);
      if (this.lastSentCursors.get(key) === serialized) {
        continue;
      }

      this.lastSentCursors.set(key, serialized);
      updates[key] = value;
    }

    for (const key of this.publishedCursorKeys) {
      if (!nextCursorKeys.has(key)) {
        removals.push(key);
        this.lastSentCursors.delete(key);
      }
    }
    this.publishedCursorKeys.clear();
    for (const key of nextCursorKeys) {
      this.publishedCursorKeys.add(key);
    }

    if (Object.keys(updates).length === 0 && removals.length === 0) {
      return;
    }

    this.connectionHealth.queueState(updates, removals);
  }

  runCommand(name: string, args?: Record<string, unknown>): Promise<unknown> {
    return new Promise<unknown>((resolve) => {
      const request: CommandRequestData = {
        id: this.nextCommandId,
        name,
      };

      if (args) {
        request.arguments = args;
      }

      this.nextCommandId += 1;
      this.pendingCommands.set(request.id, resolve);
      this.channel.port1.postMessage({ command: { request } });
    });
  }

  setSharedState(updates: Record<string, unknown>, removals?: string[]) {
    this.connectionHealth.queueState(updates, removals);
  }

  private stopStateFlush() {
    if (this.stateFlushTimer !== undefined) {
      window.clearInterval(this.stateFlushTimer);
      this.stateFlushTimer = undefined;
    }
  }

  private flushState() {
    const state = this.connectionHealth.takeStateUpdate(`update.index.${this.localAvatarId}`, performance.now());
    if (state) this.channel.port1.postMessage({ state });
  }

  private stopUserCommandsRefresh() {
    if (this.userCommandsRefreshTimer !== undefined) {
      window.clearInterval(this.userCommandsRefreshTimer);
      this.userCommandsRefreshTimer = undefined;
    }
    this.activeUserCommandsRefreshId = undefined;
  }

  private startUserCommandsRefresh() {
    this.stopUserCommandsRefresh();
    this.userCommandsRefreshTimer = window.setInterval(
      () => this.refreshUserCommands(),
      USER_COMMANDS_REFRESH_MS,
    );
  }

  private refreshUserCommands() {
    if (this.activeUserCommandsRefreshId !== undefined) {
      return;
    }

    const refreshId = ++this.nextUserCommandsRefreshId;
    const connectionId = this.connectionId;
    this.activeUserCommandsRefreshId = refreshId;

    void this.runCommand('commands/list')
      .then((result) => {
        if (connectionId !== this.connectionId || refreshId !== this.activeUserCommandsRefreshId) {
          return;
        }
        this.applyUserCommands(this.parseUserCommands(result));
      })
      .finally(() => {
        if (refreshId === this.activeUserCommandsRefreshId) {
          this.activeUserCommandsRefreshId = undefined;
        }
      });
  }

  private resetUserCommands() {
    this.activeUserCommandsRefreshId = undefined;
    this.userCommandsSignature = '';
    this.setUserCommands([]);
  }

  private onWorkerMessage = (event: MessageEvent<WorkerSendMessageData>) => {
    const message = event.data;
    if (message.connectionId !== this.connectionId) return;

    if (message.event === 'open') {
      this.connectionHealth.setStatus('connected');
      this.stopStateFlush();
      this.stateFlushTimer = window.setInterval(() => this.flushState(), 33);
      this.registerNotifyCommand();
      this.refreshUserCommands();
      this.startUserCommandsRefresh();
    } else if (message.event === 'close') {
      this.stopStateFlush();
      this.stopUserCommandsRefresh();
      this.connectionHealth.setStatus('disconnected');
      this.resetUserCommands();
      this.primitivesRenderer.clear();
      this.onStateReset();
      this.publishedCursorKeys.clear();
      this.lastSentCursors.clear();
    }

    const primitivesDelta = message.frame.state as SharedStateUpdate | undefined;
    const now = performance.now();
    this.connectionHealth.record(message.frame.frame, !!primitivesDelta, now);
    this.connectionHealth.receiveStateIndex(primitivesDelta?.updates?.[`update.index.${this.localAvatarId}`], now);
    if (primitivesDelta && (primitivesDelta.updates || primitivesDelta.removals)) {
      this.primitivesRenderer.applyStateDelta(primitivesDelta.updates, primitivesDelta.removals);
      this.onStateDelta(primitivesDelta.updates, primitivesDelta.removals);
    }

    const normalized = normalizeLivePayload(message, this.sharedState);

    this.handleCommandMessages(message.command);

    if (message.frame.frame?.['frame.index'] === 0) {
      this.topologyNames = null;
      this.topologyResidues = null;
      this.topologyResidueNames = null;
      this.topologyChains = null;
      this.lastPositions = normalized.positions ?? null;
      this.interactionManager.setParticleResidues(null);
      this.interactionManager.setParticleElements(null);
    }

    if (normalized.residues) {
      this.interactionManager.setParticleResidues(normalized.residues);
    }

    let topologyChanged = false;
    if (normalized.elements && normalized.bonds) {
      this.lastElements = normalized.elements;
      this.interactionManager.setParticleElements(normalized.elements);
      this.lastBonds = normalized.bonds;
      topologyChanged = true;
    }
    if (normalized.names) {
      this.topologyNames = normalized.names;
      topologyChanged = true;
    }
    if (normalized.residues) {
      this.topologyResidues = normalized.residues;
      topologyChanged = true;
    }
    if (normalized.residueNames) {
      this.topologyResidueNames = normalized.residueNames;
      topologyChanged = true;
    }
    if (normalized.chains) {
      this.topologyChains = normalized.chains;
      topologyChanged = true;
    }
    if (topologyChanged) {
      this.applyRenderers();
    }

    if (normalized.positions) {
      this.lastPositions = normalized.positions;
      this.liveRenderer.setPositions(normalized.positions);
      this.cartoonRenderer.setPositions(normalized.positions);
      this.simpleCartoonRenderer.setPositions(normalized.positions);
      this.surfaceRenderer.setPositions(normalized.positions);
      this.interactionManager.setCurrentPositions(normalized.positions);
    }

    if (normalized.box) {
      this.updateBoxGeometry(normalized.box);
    }

    if (normalized.hasStateUpdate && normalized.state) {
      applySuggestions(normalized.state.raw);
      this.boxEdges.visible = this.hasBox && !suggestions.boxHidden;

      this.applySceneState(normalized.state.scene, primitivesDelta?.updates?.scene !== undefined);
      this.applySelections(normalized.state.selections);
      const remoteAvatars: LiveAvatarState[] = [];
      for (const avatar of normalized.state.avatars) {
        if (avatar.id !== this.localAvatarId) {
          remoteAvatars.push(avatar);
        }
      }
      this.avatarRendering.render(suggestions.avatarsHidden ? [] : remoteAvatars);
      const remoteInteractions: LiveInteractionState[] = [];
      for (const interaction of normalized.state.interactions) {
        if (!this.localInteractionIds.has(interaction.id)) {
          remoteInteractions.push(interaction);
        }
      }
      this.remoteInteractions = remoteInteractions;
    }

    if (normalized.positions || normalized.hasStateUpdate) {
      this.interactionManager.renderRemoteInteractions(this.remoteInteractions, normalized.positions);
    }
  };

  private handleCommandMessages(command: WorkerSendMessageData['command']) {
    if (!command) {
      return;
    }

    const messages: ServerCommandMessage[] = Array.isArray(command) ? command : [command];
    for (const message of messages) {
      if (!message || typeof message !== 'object') {
        continue;
      }

      const request = message.request;
      if (!request) {
        continue;
      }

      if ('response' in message || 'exception' in message) {
        const resolve = this.pendingCommands.get(request.id);
        if (!resolve) {
          continue;
        }

        this.pendingCommands.delete(request.id);
        resolve(message.response);
        continue;
      }

      this.handleIncomingCommandRequest(request);
    }
  }

  private handleIncomingCommandRequest(request: CommandRequestData) {
    if (request.name === this.notifyCommandName) {
      const message = request.arguments?.message;
      if (typeof message === 'string' && this.notificationHandler) {
        this.notificationHandler(message);
      }
    }

    this.channel.port1.postMessage({
      command: { request: { id: request.id, name: request.name }, response: {} },
    });
  }

  private setUserCommands(commands: UserCommand[]) {
    this.userCommands = commands;
    this.userCommandsHandler?.(commands);
  }

  private applyUserCommands(commands: UserCommand[]) {
    const signature = JSON.stringify(commands);
    if (signature === this.userCommandsSignature) {
      return;
    }

    this.userCommandsSignature = signature;
    this.setUserCommands(commands);
  }

  private parseUserCommands(result: unknown): UserCommand[] {
    if (!result || typeof result !== 'object') {
      return [];
    }

    const commands = (result as { commands?: unknown }).commands;
    if (!Array.isArray(commands)) {
      return [];
    }

    const userCommands: UserCommand[] = [];
    for (const command of commands) {
      if (!command || typeof command !== 'object') {
        continue;
      }

      const { name, label, icon } = command as {
        name?: unknown;
        label?: unknown;
        icon?: unknown;
      };
      if (typeof name !== 'string' || !name.startsWith('user/')) {
        continue;
      }

      userCommands.push({
        name,
        label: typeof label === 'string' ? label : undefined,
        icon: typeof icon === 'string' ? icon : undefined,
      });
    }

    return userCommands;
  }

  private consumeSceneEcho(scene: LiveSceneTransform): boolean {
    const incoming = this.incomingSceneState;
    incoming[0] = scene.position[0];
    incoming[1] = scene.position[1];
    incoming[2] = scene.position[2];
    incoming[3] = scene.rotation[0];
    incoming[4] = scene.rotation[1];
    incoming[5] = scene.rotation[2];
    incoming[6] = scene.rotation[3];
    incoming[7] = scene.scale[0];
    incoming[8] = scene.scale[1];
    incoming[9] = scene.scale[2];

    const index = this.pendingSentScenes.findIndex(
      (sent) => !sceneStateChanged(sent, incoming, SCENE_ECHO_EPSILON),
    );
    if (index < 0) {
      this.pendingSentScenes.length = 0;
      return false;
    }

    this.pendingSentScenes.splice(0, index + 1);
    return true;
  }

  private applySceneState(scene: LiveSceneTransform | undefined, sceneUpdated: boolean) {
    if (!scene || !sceneUpdated || this.consumeSceneEcho(scene)) {
      return;
    }

    applyLiveSceneTransform(this.objects, scene);
    writeSceneState(this.objects, this.lastSentSceneState);
    this.hasSentSceneState = true;

    simulationToWorld(updateSceneMatrixWorld(this.objects), this.sceneCenter, this.sceneCenterWorld);
    this.cameraControls.target.copy(this.sceneCenterWorld);
    this.cameraControls.update();
  }

  private applySelections(selections: LiveSelectionState[]) {
    const signature = selections
      .map(({ id, renderer, hide, particleIds }) => {
        if (particleIds === null) {
          return `${id}|${renderer ?? ''}|${hide}|*`;
        }
        let sum = 0;
        for (const particle of particleIds) {
          sum += particle;
        }
        return `${id}|${renderer ?? ''}|${hide}|${particleIds.length}:${sum}:${particleIds[0]}:${particleIds[particleIds.length - 1]}`;
      })
      .join(';');
    if (signature === this.lastSelectionSignature) {
      return;
    }
    this.lastSelectionSignature = signature;
    this.lastSelections = selections;
    this.applyRenderers();
  }

  private applyRenderers() {
    if (!this.lastElements || !this.lastBonds) {
      return;
    }

    const atomCount = this.lastElements.length;
    const kinds = new Uint8Array(atomCount).fill(RENDERER_NAIVE);
    const hiddenAtoms = new Uint8Array(atomCount);

    const root = this.lastSelections.find(({ id }) => id === ROOT_SELECTION_ID);
    if (root) {
      kinds.fill(rendererKind(root.renderer, this.proteinRendererStyle));
    }
    for (const selection of this.lastSelections) {
      if (!selection.hide) {
        continue;
      }
      if (selection.particleIds === null) {
        hiddenAtoms.fill(1);
        continue;
      }
      for (const particle of selection.particleIds) {
        if (particle >= 0 && particle < atomCount) {
          hiddenAtoms[particle] = 1;
        }
      }
    }

    for (const selection of this.lastSelections) {
      if (selection.id === ROOT_SELECTION_ID || selection.renderer === undefined) {
        continue;
      }
      const kind = rendererKind(selection.renderer, this.proteinRendererStyle);
      if (selection.particleIds === null) {
        kinds.fill(kind);
        continue;
      }
      for (const particle of selection.particleIds) {
        if (particle >= 0 && particle < atomCount) {
          kinds[particle] = kind;
        }
      }
    }

    // each cartoon renderer only draws the particles assigned to it
    const simpleAtoms = new Set<number>();
    const splineAtoms = new Set<number>();
    const surfaceAtoms = new Set<number>();
    for (let i = 0; i < atomCount; ++i) {
      if (hiddenAtoms[i]) {
        continue;
      }
      if (kinds[i] === RENDERER_CARTOON) {
        simpleAtoms.add(i);
      } else if (kinds[i] === RENDERER_CARTOON_SPLINE) {
        splineAtoms.add(i);
      } else if (kinds[i] === RENDERER_SURFACE) {
        surfaceAtoms.add(i);
      }
    }
    this.surfaceRenderer.setTopology(this.lastElements, surfaceAtoms, this.lastPositions);
    this.simpleCartoonRenderer.setTopology(
      this.topologyNames ?? [],
      this.topologyResidues ?? [],
      this.topologyResidueNames ?? [],
      this.topologyChains ?? [],
      simpleAtoms,
    );
    this.cartoonRenderer.setTopology(
      this.topologyNames ?? [],
      this.topologyResidues ?? [],
      this.topologyResidueNames ?? [],
      this.topologyChains ?? [],
      splineAtoms,
    );

    // particles the ribbons cover are excluded from ball-and-stick; everything
    // else not assigned to a cartoon selection (ligands, solvent) defaults to it
    const simpleRibbonResidues = this.simpleCartoonRenderer.ribbonResidues;
    const splineRibbonResidues = this.cartoonRenderer.ribbonResidues;
    const residues = this.topologyResidues;
    const naiveAtoms = new Set<number>();
    for (let i = 0; i < atomCount; ++i) {
      const residue = residues !== null ? residues[i] : -1;
      const ribbon = residues !== null
        && (simpleRibbonResidues.has(residue) || splineRibbonResidues.has(residue));

      if (!hiddenAtoms[i] && !ribbon && kinds[i] === RENDERER_NAIVE) {
        naiveAtoms.add(i);
      }
    }

    const colors = buildAtomColors(this.lastElements);
    this.liveRenderer.setData(
      this.lastPositions?.length === atomCount * 3 ? this.lastPositions : new Array(atomCount * 3).fill(0),
      colors,
      this.lastBonds,
      naiveAtoms,
    );

    this.liveRenderer.visible = naiveAtoms.size > 0;
    this.simpleCartoonRenderer.visible = this.simpleCartoonRenderer.hasData;
    this.cartoonRenderer.visible = this.cartoonRenderer.hasData;
    this.surfaceRenderer.visible = this.surfaceRenderer.hasData;
  }

  private updateBoxGeometry(box: Float32Array) {
    if (box.length < 9) {
      return;
    }

    this.boxMatrix.set(
      box[0], box[1], box[2],
      box[3], box[4], box[5],
      box[6], box[7], box[8],
    );

    this.boxMatrix.extractBasis(this.boxAxisX, this.boxAxisY, this.boxAxisZ);
    this.boxSize.set(this.boxAxisX.length(), this.boxAxisY.length(), this.boxAxisZ.length());
    this.boxHalfSize.copy(this.boxSize).multiplyScalar(0.5);

    const boxGeometry = new BoxGeometry(this.boxSize.x, this.boxSize.y, this.boxSize.z);
    boxGeometry.translate(this.boxHalfSize.x, this.boxHalfSize.y, this.boxHalfSize.z);
    const edgesGeometry = new EdgesGeometry(boxGeometry);
    const edgePositions = edgesGeometry.attributes.position.array;
    this.boxEdgesGeometry.setPositions(
      edgePositions instanceof Float32Array
        ? edgePositions
        : Float32Array.from(edgePositions as ArrayLike<number>),
    );
    this.boxEdgesGeometry.computeBoundingSphere();
    edgesGeometry.dispose();
    boxGeometry.dispose();

    this.hasBox = true;
    this.boxEdges.visible = !suggestions.boxHidden;
  }

  private createLocalAvatarId(): string {
    try {
      const stored = window.localStorage.getItem('nanover-avatar-id');
      if (stored) {
        return stored;
      }
    } catch {
      // storage unavailable
    }

    const randomUUID = globalThis.crypto?.randomUUID;
    const id = typeof randomUUID === 'function'
      ? `web-${randomUUID.call(globalThis.crypto)}`
      : `web-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

    try {
      window.localStorage.setItem('nanover-avatar-id', id);
    } catch {
      // storage unavailable
    }

    return id;
  }

  private createLocalAvatarColor(): [number, number, number] {
    const color = new Color().setHSL(Math.random(), 0.75, 0.55);
    return [color.r, color.g, color.b];
  }

  private updateBoxEdgeResolution = () => {
    this.boxEdgesMaterial.resolution.set(
      window.innerWidth * window.devicePixelRatio,
      window.innerHeight * window.devicePixelRatio,
    );
  };
}
