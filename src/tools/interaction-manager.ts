import {
  CylinderGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Scene,
  Vector3,
  WebXRSpaceEventMap,
} from 'three';
import { forceType, forceScale, selectionTarget, suggestions } from '../state';
import { LiveInteractionState } from '../core/live-frame-state';
import { simulationToWorld, updateSceneMatrixWorld } from '../core/scene-transform';
import { NaiveRenderer } from '../visuals/NaiveRenderer';

export interface InteractionUpdate {
  position: [number, number, number];
  particles: number[];
  interaction_type?: string;
  scale?: number;
  mass_weighted?: boolean;
  properties?: Record<string, unknown>;
}

type InteractionSender = (interactionId: string, interaction: InteractionUpdate | null) => void;

interface ActiveInteraction {
  id: string;
  particles: number[];
  line: Mesh;
}

interface InteractionManagerOptions {
  scene: Scene;
  objects: Object3D;
}

export const MAX_INTERACTION_DISTANCE = 0.3;
// hands interact by touch: the pinch point must be right next to an atom
export const HAND_INTERACTION_DISTANCE = 0.05;

export class InteractionManager {
  private readonly objects: Object3D;
  private readonly interactionLines = new Group();
  private readonly remoteInteractionLines = new Group();
  private readonly activeInteractions = new Map<Group<WebXRSpaceEventMap>, ActiveInteraction>();
  private readonly controllerTips = new Map<Group<WebXRSpaceEventMap>, { tip: Object3D; maxDistance: number }>();
  private readonly remoteLines: Mesh[] = [];

  private readonly lineGeometry = new CylinderGeometry(0.002, 0.002, 1, 8);
  private readonly lineMaterial = new MeshBasicMaterial({
    color: 0xffff00,
    transparent: true,
    opacity: 0.8,
    depthTest: false,
  });

  private readonly simPos = new Vector3();
  private readonly worldPos = new Vector3();
  private readonly atomPos = new Vector3();
  private readonly particleCentroid = new Vector3();
  private readonly inverseObjects = new Matrix4();
  private readonly remoteSimPos = new Vector3();
  private readonly sceneMatrix = new Matrix4();

  private currentPositions: Float32Array | null = null;
  private particleResidues: Int32Array | null = null;
  private particleElements: Uint8Array | null = null;
  private interactionIdCounter = 0;
  private sendInteraction: InteractionSender = () => {};
  private ownerId = '';

  // --- highlight state ---
  private highlightRenderer: NaiveRenderer | null = null;
  private hoverParticles: Set<number> = new Set();
  private activeHighlightParticles: Set<number> = new Set();

  constructor(options: InteractionManagerOptions) {
    this.objects = options.objects;

    this.lineGeometry.rotateX(Math.PI / 2);
    this.lineGeometry.translate(0, 0, 0.5);
    options.scene.add(this.interactionLines);
    options.scene.add(this.remoteInteractionLines);
  }

  setInteractionSender(sender: InteractionSender) {
    this.sendInteraction = sender;
  }

  setOwnerId(ownerId: string) {
    this.ownerId = ownerId;
  }

  private interactionProperties(controller: Group<WebXRSpaceEventMap>): Record<string, unknown> | undefined {
    const handedness = controller.userData.handedness;
    if (!this.ownerId || (handedness !== 'left' && handedness !== 'right')) {
      return undefined;
    }
    return {
      'owner.id': this.ownerId,
      label: `hand.${handedness}`,
    };
  }

  setCurrentPositions(positions: Float32Array | null) {
    this.currentPositions = positions;
    if (!positions) {
      this.hoverParticles = new Set();
    }
  }

  setParticleElements(elements: Uint8Array | null) {
    this.particleElements = elements;
  }

  setParticleResidues(residues: Int32Array | null) {
    this.particleResidues = residues;
  }

  registerControllerTip(controller: Group<WebXRSpaceEventMap>, tip: Object3D, maxDistance = MAX_INTERACTION_DISTANCE) {
    this.controllerTips.set(controller, { tip, maxDistance });
  }

  setHighlightRenderer(renderer: NaiveRenderer | null) {
    if (this.highlightRenderer && renderer !== this.highlightRenderer) {
      this.highlightRenderer.clearHighlight();
    }
    this.highlightRenderer = renderer;
  }

  start(controller: Group<WebXRSpaceEventMap>) {
    if (this.activeInteractions.has(controller) || !this.currentPositions) {
      return;
    }

    const tipEntry = this.controllerTips.get(controller);
    if (!tipEntry) {
      return;
    }

    tipEntry.tip.getWorldPosition(this.worldPos);
    const particle = this.findNearbyParticle(this.worldPos, this.effectiveRange(tipEntry.maxDistance));
    if (particle === undefined) {
      return;
    }

    let particles: number[];
    if (selectionTarget === 'residue' && this.particleResidues) {
      const residueId = this.particleResidues[particle];
      if (residueId !== undefined) {
        particles = [];
        for (let i = 0; i < this.particleResidues.length; i += 1) {
          if (this.particleResidues[i] === residueId) {
            particles.push(i);
          }
        }
      } else {
        particles = [particle];
      }
    } else {
      particles = [particle];
    }

    const interactionId = this.generateInteractionId();
    const line = new Mesh(this.lineGeometry, this.lineMaterial);
    line.renderOrder = 999;
    this.interactionLines.add(line);

    this.activeInteractions.set(controller, {
      id: interactionId,
      particles,
      line,
    });

    this.rebuildActiveHighlightParticles();
    this.applyHighlight();

    this.toSimulationPosition(this.worldPos, this.simPos);
    this.sendInteraction(interactionId, {
      position: [this.simPos.x, this.simPos.y, this.simPos.z],
      particles,
      interaction_type: forceType,
      scale: forceScale,
      properties: this.interactionProperties(controller),
    });
  }

  update(controller: Group<WebXRSpaceEventMap>) {
    const active = this.activeInteractions.get(controller);
    if (!active) {
      return;
    }

    const tipEntry = this.controllerTips.get(controller);
    if (!tipEntry) {
      return;
    }

    tipEntry.tip.getWorldPosition(this.worldPos);

    this.toSimulationPosition(this.worldPos, this.simPos);
    this.sendInteraction(active.id, {
      position: [this.simPos.x, this.simPos.y, this.simPos.z],
      particles: active.particles,
      interaction_type: forceType,
      scale: forceScale,
      properties: this.interactionProperties(controller),
    });

    if (!this.currentPositions) {
      return;
    }
    this.objects.updateWorldMatrix(true, false);
    if (!this.getParticlesCentroidWorld(
      active.particles,
      this.currentPositions,
      this.objects.matrixWorld,
      this.atomPos,
    )) {
      return;
    }

    active.line.position.copy(this.worldPos);
    active.line.lookAt(this.atomPos);
    active.line.scale.set(1, 1, this.worldPos.distanceTo(this.atomPos));
  }

  updateActive() {
    for (const controller of this.activeInteractions.keys()) {
      this.update(controller);
    }
  }

  end(controller: Group<WebXRSpaceEventMap>) {
    const active = this.activeInteractions.get(controller);
    if (!active) {
      return;
    }

    this.sendInteraction(active.id, null);
    active.line.removeFromParent();
    this.activeInteractions.delete(controller);

    this.rebuildActiveHighlightParticles();
    this.applyHighlight();
  }

  updateHoverHighlight() {
    if (!this.highlightRenderer) return;

    const newHoverParticles = new Set<number>();

    if (this.currentPositions && this.controllerTips.size > 0) {
      this.objects.updateMatrixWorld(false);

      for (const [controller, { tip, maxDistance }] of this.controllerTips.entries()) {
        if (this.activeInteractions.has(controller)) {
          continue;
        }

        // skip untracked hand anchors (their position is stale)
        if (!tip.visible) {
          continue;
        }

        tip.getWorldPosition(this.worldPos);
        const particle = this.findNearbyParticle(this.worldPos, this.effectiveRange(maxDistance));

        if (particle !== undefined) {
          if (selectionTarget === 'residue' && this.particleResidues) {
            const residueId = this.particleResidues[particle];
            if (residueId !== undefined) {
              for (let i = 0; i < this.particleResidues.length; i++) {
                if (this.particleResidues[i] === residueId) {
                  newHoverParticles.add(i);
                }
              }
            } else {
              newHoverParticles.add(particle);
            }
          } else {
            newHoverParticles.add(particle);
          }
        }
      }
    }

    this.hoverParticles = newHoverParticles;
    this.highlightRenderer.setHighlight(this.hoverParticles, this.activeHighlightParticles);
    this.highlightRenderer.updateHighlightPulse();
  }

  renderRemoteInteractions(interactions: LiveInteractionState[], framePositions = this.currentPositions ?? undefined) {
    let renderedLineCount = 0;

    this.sceneMatrix.copy(updateSceneMatrixWorld(this.objects));

    for (const interaction of interactions) {
      if (!framePositions || !this.getParticlesCentroidWorld(
        interaction.particles,
        framePositions,
        this.sceneMatrix,
        this.atomPos,
      )) {
        continue;
      }

      if (interaction.position) {
        this.remoteSimPos.fromArray(interaction.position);
        simulationToWorld(this.sceneMatrix, this.remoteSimPos, this.worldPos);
      } else {
        this.worldPos.copy(this.atomPos);
      }

      const remoteLine = this.getRemoteLine(renderedLineCount);
      renderedLineCount += 1;
      remoteLine.visible = true;
      remoteLine.position.copy(this.worldPos);
      remoteLine.lookAt(this.atomPos);
      remoteLine.scale.set(1, 1, this.worldPos.distanceTo(this.atomPos));
    }

    for (let i = renderedLineCount; i < this.remoteLines.length; i += 1) {
      this.remoteLines[i].visible = false;
    }
  }

  private getRemoteLine(index: number): Mesh {
    if (index < this.remoteLines.length) {
      return this.remoteLines[index];
    }

    const line = new Mesh(this.lineGeometry, this.lineMaterial);
    line.renderOrder = 998;
    this.remoteInteractionLines.add(line);
    this.remoteLines.push(line);
    return line;
  }

  private generateInteractionId(): string {
    const id = `web-${Date.now()}-${this.interactionIdCounter}`;
    this.interactionIdCounter += 1;
    return id;
  }

  private toSimulationPosition(world: Vector3, target: Vector3) {
    this.inverseObjects.copy(this.objects.matrixWorld).invert();
    target.copy(world).applyMatrix4(this.inverseObjects);
  }

  private getAtomWorldPosition(atomIndex: number, target: Vector3): boolean {
    if (!this.currentPositions) {
      return false;
    }

    const from = atomIndex * 3;
    if (from + 2 >= this.currentPositions.length) {
      return false;
    }

    target.fromArray(this.currentPositions, from).applyMatrix4(this.objects.matrixWorld);
    return true;
  }

  private getParticlesCentroidWorld(
    particles: number[],
    positions: ArrayLike<number>,
    transform: Matrix4,
    target: Vector3,
  ): boolean {
    this.particleCentroid.set(0, 0, 0);
    let particleCount = 0;

    for (const particle of particles) {
      const offset = particle * 3;
      if (offset < 0 || offset + 2 >= positions.length) {
        continue;
      }

      const x = positions[offset];
      const y = positions[offset + 1];
      const z = positions[offset + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        continue;
      }

      this.particleCentroid.x += x;
      this.particleCentroid.y += y;
      this.particleCentroid.z += z;
      particleCount += 1;
    }

    if (particleCount === 0) {
      return false;
    }

    target.copy(this.particleCentroid)
      .multiplyScalar(1 / particleCount)
      .applyMatrix4(transform);
    return true;
  }

  private effectiveRange(defaultRange: number): number {
    return suggestions.range === undefined ? defaultRange : suggestions.range * this.objects.scale.x;
  }

  private findNearbyParticle(worldPos: Vector3, maxDistance = MAX_INTERACTION_DISTANCE): number | undefined {
    const closest = this.findClosestAtoms(worldPos, 1);
    if (closest.length === 0) {
      return undefined;
    }

    const particle = closest[0];
    if (!this.getAtomWorldPosition(particle, this.atomPos)
      || worldPos.distanceTo(this.atomPos) > maxDistance) {
      return undefined;
    }

    return particle;
  }

  private findClosestAtoms(worldPos: Vector3, count: number): number[] {
    if (!this.currentPositions || this.currentPositions.length === 0) {
      return [];
    }

    this.toSimulationPosition(worldPos, this.simPos);

    const atomCount = this.currentPositions.length / 3;
    const distances: { index: number; distance: number }[] = [];
    const skipHydrogens = suggestions.hydrogens === false && this.particleElements !== null;
    for (let i = 0; i < atomCount; i += 1) {
      if (skipHydrogens && this.particleElements![i] === 1) {
        continue;
      }
      this.atomPos.fromArray(this.currentPositions, i * 3);
      distances.push({
        index: i,
        distance: this.simPos.distanceTo(this.atomPos),
      });
    }

    distances.sort((a, b) => a.distance - b.distance);
    return distances.slice(0, count).map((entry) => entry.index);
  }

  private rebuildActiveHighlightParticles() {
    this.activeHighlightParticles.clear();
    for (const active of this.activeInteractions.values()) {
      for (const p of active.particles) {
        this.activeHighlightParticles.add(p);
      }
    }
  }

  private applyHighlight() {
    this.highlightRenderer?.setHighlight(this.hoverParticles, this.activeHighlightParticles);
  }
}
