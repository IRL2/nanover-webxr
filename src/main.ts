import GUI, { Controller } from 'lil-gui';
import {
  AmbientLight,
  BackSide,
  Clock,
  Color,
  DirectionalLight,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  SRGBColorSpace,
  Scene,
  SphereGeometry,
  Texture,
  TextureLoader,
  UVMapping,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import Stats from 'stats.js';
import { XRButton } from 'three/examples/jsm/webxr/XRButton.js';
import { OBJLoader } from 'three/examples/jsm/Addons.js';
import { reversePainterSortStable } from '@pmndrs/uikit';
import { toggleFullScreen } from './helpers/fullscreen';
import { suggestions } from './state';
import { resizeRendererToDisplaySize } from './helpers/responsiveness';
import './style.css';
import NaiveRenderer from './visuals/NaiveRenderer';
import { CartoonRenderer } from './visuals/CartoonRenderer';
import { SimpleCartoonRenderer } from './visuals/SimpleCartoonRenderer';
import { ProteinSurfaceRenderer } from './visuals/ProteinSurfaceRenderer';
import {
  controlPanel,
  getColocationMode,
  setUserCommands,
  showPanelInDesktop,
  setConnectedToServer,
  setShowPanelInDesktop,
  setupXRUI,
  updateXRUI,
} from './ui/xrUI';
import { setupXRCustomUI, updateXRCustomUI, customControlPanel } from './ui/xrCustomUI';
import { applyCustomUIState, configureCustomUI, resetCustomUI } from './ui/customUI';
import { setupWebUI, updateWebUI, setWebConnected, setWebUserCommands } from './ui/webUI';
import { setupNotificationUI, showNotification, updateNotificationUI } from './ui/xrNotification';
import { AvatarRendering } from './visuals/avatar-rendering';
import { InteractionManager } from './tools/interaction-manager';
import { NetworkClient } from './io/network-client';
import { loadResourceTexture } from './io/resource-texture';
import { DEFAULT_TRAJECTORIES, TrajectoryLoader } from './io/trajectory-loader';
import { XRInputManager } from './xr/xrInput';
import { PrimitivesRenderer } from './visuals/primitives-renderer';

const CANVAS_ID = 'scene';
const SKYBOX_KEY = 'suggestions.skybox';

function getURLParam(param: string): string | null {
  const urlParams = new URLSearchParams(window.location.search);
  return urlParams.get(param);
}

class SceneApp {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: WebGLRenderer;
  private readonly scene = new Scene();

  private readonly camera: PerspectiveCamera;
  private readonly cameraControls: OrbitControls;

  private readonly stats = new Stats();
  private readonly frameClock = new Clock();

  private readonly calibratedSpace = new Object3D();
  private readonly objects = new Object3D();
  private readonly panelRot = new Object3D();
  private fallbackSkyboxTexture: Texture | null = null;
  private skyboxTexture: Texture | null = null;
  private skyboxOpacity = 0;
  private readonly skyboxMaterial = new MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: BackSide,
    toneMapped: false,
  });
  private readonly skyboxDome = new Mesh(new SphereGeometry(500, 48, 32), this.skyboxMaterial);
  private skyboxRevision = 0;
  private readonly live = new NaiveRenderer();
  private readonly cartoon = new CartoonRenderer();
  private readonly simpleCartoon = new SimpleCartoonRenderer();
  private readonly surface = new ProteinSurfaceRenderer();
  private readonly trajectoryNameElement: HTMLElement | null;
  private readonly avatarRendering: AvatarRendering;

  private readonly interactionManager: InteractionManager;
  private readonly trajectoryLoader: TrajectoryLoader;
  private readonly networkClient: NetworkClient;
  private readonly primitivesRenderer: PrimitivesRenderer;

  private readonly xrInput: XRInputManager;
  
  private readonly recenterPosition = new Vector3();
  private readonly recenterDirection = new Vector3();
  private readonly skyboxPosition = new Vector3();

  private frameSeek!: Controller;
  private framePlay!: Controller;
  private frameTimer = 0;

  constructor() {
    this.canvas = document.querySelector(`canvas#${CANVAS_ID}`)!;
    this.trajectoryNameElement = document.getElementById('trajectory-name');

    this.renderer = new WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.xr.enabled = true;
    this.renderer.localClippingEnabled = true;
    this.renderer.setTransparentSort(reversePainterSortStable);

    const threeScene = this.scene;
    threeScene.add(this.calibratedSpace);
    this.calibratedSpace.add(this.objects);
    this.objects.add(this.live);
    this.objects.add(this.cartoon);
    this.objects.add(this.simpleCartoon);
    this.objects.add(this.surface);
    this.cartoon.visible = false;
    this.simpleCartoon.visible = false;
    this.surface.visible = false;
    threeScene.add(this.panelRot);
    this.skyboxDome.frustumCulled = false;
    this.skyboxDome.renderOrder = -1000;
    threeScene.add(this.skyboxDome);

    this.camera = new PerspectiveCamera(75, this.canvas.clientWidth / this.canvas.clientHeight, 0.1, 1000);
    this.camera.position.set(2, 2, 5);

    this.camera.add(new DirectionalLight(new Color(), Math.PI));
    threeScene.add(new AmbientLight(new Color(), 0.25 * Math.PI));
    threeScene.add(this.camera);

    this.cameraControls = new OrbitControls(this.camera, this.canvas);
    this.cameraControls.target.set(0, 1, 0);
    this.cameraControls.enableDamping = true;
    this.cameraControls.autoRotate = false;
    this.cameraControls.update();

    new TextureLoader().load(
      './images/panoramic_skybox.png',
      (texture) => {
        texture.mapping = UVMapping;
        texture.colorSpace = SRGBColorSpace;
        this.fallbackSkyboxTexture = texture;
        this.updateSkyboxMaterial();
      },
      undefined,
      (error) => {
        console.error('Failed to load fallback skybox', error);
      },
    );

    this.avatarRendering = new AvatarRendering({
      parent: this.calibratedSpace,
      camera: this.camera,
    });

    this.interactionManager = new InteractionManager({
      scene: threeScene,
      objects: this.objects,
    });

    this.trajectoryLoader = new TrajectoryLoader({
      objects: this.objects,
      updateTrajectoryName: this.updateTrajectoryName,
    });

    this.primitivesRenderer = new PrimitivesRenderer({
      root: this.calibratedSpace,
      simulation: this.objects,
      runCommand: (name, args) => this.networkClient.runCommand(name, args),
    });

    this.networkClient = new NetworkClient({
      objects: this.objects,
      cameraControls: this.cameraControls,
      liveRenderer: this.live,
      cartoonRenderer: this.cartoon,
      simpleCartoonRenderer: this.simpleCartoon,
      surfaceRenderer: this.surface,
      avatarRendering: this.avatarRendering,
      interactionManager: this.interactionManager,
      primitivesRenderer: this.primitivesRenderer,
      onStateDelta: (updates, removals) => {
        applyCustomUIState(updates, removals);
        if (updates && Object.hasOwn(updates, SKYBOX_KEY)) {
          this.updateSkybox(updates[SKYBOX_KEY]);
        }
        if (removals?.includes(SKYBOX_KEY)) {
          this.clearSkybox();
        }
      },
      onStateReset: () => {
        this.clearSkybox();
        resetCustomUI();
      },
    });

    setupNotificationUI(threeScene);
    this.networkClient.setNotificationHandler(showNotification);
    this.networkClient.setUserCommandsHandler((commands) => {
      setUserCommands(commands);
      setWebUserCommands(commands);
    });

    this.interactionManager.setInteractionSender((interactionId, interaction) => {
      this.networkClient.sendInteractionUpdate(interactionId, interaction);
    });

    this.interactionManager.setHighlightRenderer(this.live);

    this.xrInput = new XRInputManager({
      renderer: this.renderer,
      scene: threeScene,
      camera: this.camera,
      objects: this.objects,
      panelRot: this.panelRot,
      calibratedSpace: this.calibratedSpace,
      interactionManager: this.interactionManager,
      getColocationMode,
    });
    this.xrInput.setRecenter(this.recenter);

    configureCustomUI({
      runCommand: (name, args) => this.networkClient.runCommand(name, args),
      publishSharedState: (updates) => this.networkClient.setSharedState(updates),
    });
    setupXRCustomUI(threeScene);

    // setup UI and supply nesessary functuons 
    setupXRUI(this.panelRot, {
      getFrameSeek: () => this.frameSeek,
      getFramePlay: () => this.framePlay,
      getSkyboxOpacity: () => 100 - this.skyboxOpacity,
      getConnectionHealth: () => this.networkClient.getConnectionHealth(),
      getXRSession: () => this.renderer.xr.getSession(),
      avatarProfile: this.networkClient.avatarProfile,
      setSkyboxOpacity: passthrough => this.setSkyboxOpacity(100 - passthrough),
      recenter: this.recenter,
      publishSharedState: (updates, removals) => this.networkClient.setSharedState(updates, removals),
      runCommand: (name, args) => this.networkClient.runCommand(name, args),
    });

    setupWebUI({
      getFrameSeek: () => this.frameSeek,
      getFramePlay: () => this.framePlay,
      updateTrajectoryName: this.updateTrajectoryName,
      setProteinRendererStyle: style => this.networkClient.setProteinRendererStyle(style),
      getSkyboxOpacity: () => 100 - this.skyboxOpacity,
      setSkyboxOpacity: passthrough => this.setSkyboxOpacity(100 - passthrough),
      runCommand: (name, args) => this.networkClient.runCommand(name, args),
      connectToServer: (host: string) => {
        this.networkClient.connect(host);
        this.trajectoryLoader.hideAll();
        this.framePlay.setValue(false);
        setConnectedToServer(true);
        setWebConnected(true);
      },
    });

    const showDebug = getURLParam('debug') !== null;
    if (showDebug) {
      document.body.appendChild(this.stats.dom);
    }

    document.body.appendChild(XRButton.createButton(this.renderer, { optionalFeatures: ['anchors', 'hand-tracking'] }));

    this.setupDebugGui(showDebug);

    const loader = new OBJLoader();
    loader.load(new URL('./data/circlet.obj', window.location.href).toString(), (data) => {
      const source = data.children[0] as Mesh;
      source.geometry.rotateX(-Math.PI * 0.5);
      this.avatarRendering.setHeadsetGeometry(source.geometry);
    });

    window.addEventListener('dblclick', this.onDoubleClick);
    this.renderer.setAnimationLoop(this.animate);
  }

  private updateTrajectoryName = (name: string) => {
    if (!this.trajectoryNameElement) {
      return;
    }

    this.trajectoryNameElement.textContent = name || 'No trajectory loaded';
  };

  private updateSkybox(value: unknown) {
    if (Array.isArray(value) && value.length === 0) {
      this.clearSkybox();
      return;
    }

    const revision = ++this.skyboxRevision;
    void loadResourceTexture((name, args) => this.networkClient.runCommand(name, args), SKYBOX_KEY)
      .then((texture) => {
        if (revision === this.skyboxRevision) {
          this.setSkyboxTexture(texture);
        }
        texture.dispose();
      }).catch((error: unknown) => {
        console.warn('Failed to load skybox resource', error);
        if (revision === this.skyboxRevision) {
          this.setSkyboxTexture(null);
        }
      });
  }

  private clearSkybox() {
    this.skyboxRevision += 1;
    this.setSkyboxTexture(null);
  }

  private setSkyboxTexture(texture: Texture | null) {
    this.skyboxTexture?.dispose();
    this.skyboxTexture = null;

    if (texture) {
      this.skyboxTexture = texture.clone();
      this.skyboxTexture.mapping = UVMapping;
      this.skyboxTexture.colorSpace = SRGBColorSpace;
      this.skyboxTexture.needsUpdate = true;
    }

    this.updateSkyboxMaterial();
  }

  private setSkyboxOpacity(opacity: number) {
    this.skyboxOpacity = Number.isFinite(opacity) ? Math.min(100, Math.max(0, opacity)) : 0;
    this.updateSkyboxMaterial();
  }

  private updateSkyboxMaterial() {
    const texture = this.skyboxTexture ?? this.fallbackSkyboxTexture;
    if (this.skyboxMaterial.map !== texture) {
      this.skyboxMaterial.map = texture;
      this.skyboxMaterial.needsUpdate = true;
    }
    this.skyboxMaterial.opacity = this.skyboxOpacity / 100;
  }

  private recenter = () => {
    const xrCamera = this.renderer.xr.getCamera();
    xrCamera.getWorldPosition(this.recenterPosition);
    xrCamera.getWorldDirection(this.recenterDirection);
    this.objects.position
      .copy(this.recenterPosition)
      .addScaledVector(this.recenterDirection, 1)
      .sub(this.cameraControls.target);
  };

  private onDoubleClick = (event: MouseEvent) => {
    if (event.target === this.canvas) {
      toggleFullScreen(this.canvas);
    }
  };

  private setupDebugGui(showDebug: boolean): GUI {
    const gui = new GUI({ title: '🐞 Debug GUI', width: 300 });
    if (!showDebug) {
      gui.hide();
    }

    const uikitFolder = gui.addFolder('UIKit Debug');
    uikitFolder
      .add({ showInDesktop: showPanelInDesktop }, 'showInDesktop')
      .name('Show Panel in Desktop')
      .onChange((value: boolean) => {
        setShowPanelInDesktop(value);
      });
    uikitFolder.open();

    const surfaceSettings = this.surface.getDebugSettings();
    const surfaceFolder = gui.addFolder('Protein Surface');
    const updateSurfaceSettings = () => this.surface.setDebugSettings(surfaceSettings);
    surfaceFolder
      .add(surfaceSettings, 'resolution', 16, 96, 1)
      .name('Resolution')
      .onFinishChange(updateSurfaceSettings);
    surfaceFolder
      .add(surfaceSettings, 'maxPolygons', 1_000, 500_000, 1_000)
      .name('Max Polygons')
      .onFinishChange(updateSurfaceSettings);
    surfaceFolder
      .add(surfaceSettings, 'gaussianBlur', 0.1, 5, 0.1)
      .name('Gaussian Blur')
      .onFinishChange(updateSurfaceSettings);
    surfaceFolder
      .add(surfaceSettings, 'cutoffRadius', 1, 3, 0.1)
      .name('Cutoff Radius')
      .onFinishChange(updateSurfaceSettings);
    surfaceFolder
      .add(surfaceSettings, 'surfaceMargin', 0.05, 1.5, 0.01)
      .name('Surface Margin')
      .onFinishChange(updateSurfaceSettings);
    surfaceFolder.open();

    const connect = (host: string) => {
      this.networkClient.connect(host);
      this.trajectoryLoader.hideAll();
      this.framePlay.setValue(false);
      setConnectedToServer(true);
      setWebConnected(true);
    };

    const connectFolder = gui.addFolder('Direct');
    connectFolder.add({ connect: () => connect('wss://nanover-server-js.onrender.com') }, 'connect').name('Connect');

    const discoveryFolder = gui.addFolder('Discovery');
    let serversFolder = discoveryFolder.addFolder('Servers');
    const refresh = () => {
      void fetch('https://irl-discovery.onrender.com/list')
        .then((response) => response.json() as Promise<Array<{ info: { name: string; wss: string } }>>)
        .then((list) => {
          serversFolder.destroy();
          serversFolder = discoveryFolder.addFolder('Servers');
          if (list.length === 0) {
            serversFolder.close();
            return;
          }

          for (const { info } of list) {
            serversFolder.add({ click: () => connect(info.wss) }, 'click').name(info.name);
          }
          serversFolder.open();
        });
    };
    discoveryFolder.add({ refresh }, 'refresh').name('Refresh');

    const trajectoryFolder = gui.addFolder('Trajectories');
    for (const trajectory of DEFAULT_TRAJECTORIES) {
      trajectoryFolder
        .add(
          {
            load: () => this.trajectoryLoader.loadPaths(trajectory.paths, trajectory.name),
          },
          'load',
        )
        .name(trajectory.name);
    }

    this.frameSeek = trajectoryFolder.add({ frame: 0 }, 'frame', 0, 1, 1).name('Frame');
    this.framePlay = trajectoryFolder.add({ play: true }, 'play').name('Play');
    this.frameSeek.$widget.onpointerdown = () => this.framePlay.setValue(false);

    const simulationsFolder = gui.addFolder('Simulations');
    const commandsFolder = gui.addFolder('Commands');
    commandsFolder.add({ reset: () => this.networkClient.runCommand('playback/reset') }, 'reset').name('Reset');
    commandsFolder.add(
      {
        list: async () => {
          const result = await this.networkClient.runCommand('playback/list') as { simulations?: string[] };
          const simulations = Array.isArray(result.simulations) ? result.simulations : [];

          for (let i = 0; i < simulations.length; i += 1) {
            simulationsFolder.add(
              { load: () => this.networkClient.runCommand('playback/load', { index: i }) },
              'load',
            ).name(simulations[i]);
          }
        },
      },
      'list',
    ).name('List Sims');

    const trajUrl = getURLParam('traj');
    if (trajUrl) {
      void this.trajectoryLoader.loadFromUrl(trajUrl).catch((error: unknown) => {
        console.error('Failed to load trajectory from URL', error);
        this.updateTrajectoryName('Failed to load');
      });
    } else {
      const defaultTrajectory = DEFAULT_TRAJECTORIES[2];
      this.trajectoryLoader.loadPaths(defaultTrajectory.paths, defaultTrajectory.name);
    }

    return gui;
  }

  private animate = () => {
    const dt = Math.min(1 / 15, this.frameClock.getDelta());
    const maxFrames = this.trajectoryLoader.getMaxFrameCount();
    this.frameSeek.max(maxFrames);

    if (this.framePlay.getValue()) {
      this.frameTimer += dt;
      if (this.frameTimer > (1 / 30)) {
        this.frameTimer -= (1 / 30);
        this.frameSeek.setValue((this.frameSeek.getValue() + 1) % maxFrames);
      }
    } else {
      this.frameTimer = 0;
    }

    if (this.trajectoryLoader.hasTrajectories()) {
      this.trajectoryLoader.applyFrame(this.frameSeek.getValue(), this.cameraControls);
    }

    this.stats.begin();

    const activeCamera = this.renderer.xr.isPresenting
      ? (this.renderer.xr.getCamera() as unknown as PerspectiveCamera)
      : this.camera;
    activeCamera.getWorldPosition(this.skyboxPosition);
    this.skyboxDome.position.copy(this.skyboxPosition);

    // update XR input first so panels follow the current frame's grab anchors
    this.xrInput.update(controlPanel, customControlPanel);

    updateXRUI(
      dt,
      this.renderer.xr.isPresenting,
      activeCamera,
      this.panelRot,
      this.frameSeek.getValue(),
      maxFrames,
      this.xrInput.controllers,
    );

    updateXRCustomUI(dt, this.renderer.xr.isPresenting, activeCamera, this.xrInput.controllers);

    updateWebUI(this.frameSeek.getValue(), maxFrames);

    updateNotificationUI(
      dt,
      this.renderer.xr.isPresenting,
      activeCamera,
      this.xrInput.getRightController(),
    );

    this.primitivesRenderer.update(activeCamera);
    this.cartoon.update(dt, activeCamera);
    this.simpleCartoon.update(dt, activeCamera);
    this.surface.update();

    if (!this.renderer.xr.isPresenting && resizeRendererToDisplaySize(this.renderer)) {
      this.camera.aspect = this.canvas.clientWidth / this.canvas.clientHeight;
      this.camera.updateProjectionMatrix();
    }

    this.cameraControls.update();
    if (suggestions.passthrough !== undefined) {
      this.setSkyboxOpacity((1 - suggestions.passthrough) * 100);
    }
    this.networkClient.updateLocalState(this.xrInput.collectAvatarComponents(), this.xrInput.collectCursors());
    this.renderer.render(this.scene, this.camera);
    this.stats.end();
  };
}

new SceneApp();
