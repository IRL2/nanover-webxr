import { DoubleSide, MeshStandardMaterial, Object3D } from 'three';
import { MarchingCubes } from 'three/addons/objects/MarchingCubes.js';

export interface ProteinSurfaceSettings {
  resolution: number;
  maxPolygons: number;
  gaussianBlur: number;
  cutoffRadius: number;
  surfaceMargin: number;
}

const DEFAULT_SETTINGS: ProteinSurfaceSettings = {
  resolution: 64,
  maxPolygons: 100_000,
  gaussianBlur: 1.5,
  cutoffRadius: 1.8,
  surfaceMargin: 0.36,
};

function clampSetting(value: number, fallback: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function atomicRadius(element: number): number {
  switch (element) {
    case 1: return 0.12;
    case 7: return 0.155;
    case 8: return 0.152;
    case 15:
    case 16: return 0.18;
    case 17: return 0.175;
    default: return 0.17;
  }
}

export class ProteinSurfaceRenderer extends Object3D {
  private readonly surfaceMaterial = new MeshStandardMaterial({
    color: 0x9fb4d8,
    roughness: 0.45,
    side: DoubleSide,
  });
  private settings = { ...DEFAULT_SETTINGS };
  private surface: MarchingCubes;
  private atomIndices = new Uint32Array(0);
  private atomRadii = new Float32Array(0);
  private positions: ArrayLike<number> | null = null;
  private dirty = false;

  constructor() {
    super();
    this.surface = this.createSurface();
    this.add(this.surface);
  }

  getDebugSettings(): ProteinSurfaceSettings {
    return { ...this.settings };
  }

  setDebugSettings(settings: ProteinSurfaceSettings) {
    const next = {
      resolution: Math.round(clampSetting(settings.resolution, this.settings.resolution, 16, 96)),
      maxPolygons: Math.round(clampSetting(settings.maxPolygons, this.settings.maxPolygons, 1_000, 500_000)),
      gaussianBlur: clampSetting(settings.gaussianBlur, this.settings.gaussianBlur, 0.1, 5),
      cutoffRadius: clampSetting(settings.cutoffRadius, this.settings.cutoffRadius, 1, 3),
      surfaceMargin: clampSetting(settings.surfaceMargin, this.settings.surfaceMargin, 0.05, 1.5),
    };
    const recreateSurface = next.resolution !== this.settings.resolution
      || next.maxPolygons !== this.settings.maxPolygons;
    this.settings = next;

    if (recreateSurface) {
      this.remove(this.surface);
      this.surface.geometry.dispose();
      this.surface = this.createSurface();
      this.add(this.surface);
    }

    this.dirty = true;
  }

  get hasData(): boolean {
    return this.atomIndices.length > 0;
  }

  setTopology(
    elements: Uint8Array,
    particleFilter: ReadonlySet<number>,
    positions: ArrayLike<number> | null,
  ) {
    const indices: number[] = [];
    const radii: number[] = [];
    for (const particle of particleFilter) {
      if (particle >= 0 && particle < elements.length) {
        indices.push(particle);
        radii.push(atomicRadius(elements[particle]));
      }
    }

    this.atomIndices = Uint32Array.from(indices);
    this.atomRadii = Float32Array.from(radii);
    this.positions = positions;
    this.dirty = true;
    if (!this.hasData) {
      this.surface.geometry.setDrawRange(0, 0);
    }
  }

  setPositions(positions: ArrayLike<number>) {
    this.positions = positions;
    this.dirty = true;
  }

  update() {
    if (!this.dirty || !this.positions || !this.hasData) {
      return;
    }

    this.rebuildSurface();
    this.dirty = false;
  }

  private rebuildSurface() {
    const positions = this.positions;
    if (!positions || positions.length === 0) {
      return;
    }

    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;

    for (const particle of this.atomIndices) {
      const offset = particle * 3;
      const x = positions[offset];
      const y = positions[offset + 1];
      const z = positions[offset + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        continue;
      }
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      maxZ = Math.max(maxZ, z);
    }

    if (!Number.isFinite(minX)) {
      this.surface.geometry.setDrawRange(0, 0);
      return;
    }

    const centerX = (minX + maxX) * 0.5;
    const centerY = (minY + maxY) * 0.5;
    const centerZ = (minZ + maxZ) * 0.5;
    const halfExtent = Math.max(
      (maxX - minX) * 0.5,
      (maxY - minY) * 0.5,
      (maxZ - minZ) * 0.5,
    ) + this.settings.surfaceMargin;
    const gridScale = (this.settings.resolution - 1) / (2 * halfExtent);
    const voxelSize = 1 / gridScale;
    const originX = centerX - halfExtent;
    const originY = centerY - halfExtent;
    const originZ = centerZ - halfExtent;
    const field = this.surface.field;
    const size = this.surface.size;
    const sizeSquared = size * size;

    this.surface.reset();
    for (let atom = 0; atom < this.atomIndices.length; atom += 1) {
      const offset = this.atomIndices[atom] * 3;
      const atomX = positions[offset];
      const atomY = positions[offset + 1];
      const atomZ = positions[offset + 2];
      if (!Number.isFinite(atomX) || !Number.isFinite(atomY) || !Number.isFinite(atomZ)) {
        continue;
      }

      const radius = this.atomRadii[atom];
      const cutoff = radius * this.settings.cutoffRadius;
      const cutoffSquared = cutoff * cutoff;
      const gx = (atomX - originX) * gridScale;
      const gy = (atomY - originY) * gridScale;
      const gz = (atomZ - originZ) * gridScale;
      const extent = Math.ceil(cutoff * gridScale);
      const minGridX = Math.max(1, Math.floor(gx - extent));
      const maxGridX = Math.min(size - 2, Math.ceil(gx + extent));
      const minGridY = Math.max(1, Math.floor(gy - extent));
      const maxGridY = Math.min(size - 2, Math.ceil(gy + extent));
      const minGridZ = Math.max(1, Math.floor(gz - extent));
      const maxGridZ = Math.min(size - 2, Math.ceil(gz + extent));
      const inverseRadiusSquared = 1 / (radius * radius);

      for (let z = minGridZ; z <= maxGridZ; z += 1) {
        const dz = originZ + z * voxelSize - atomZ;
        const dzSquared = dz * dz;
        for (let y = minGridY; y <= maxGridY; y += 1) {
          const dy = originY + y * voxelSize - atomY;
          const dySquared = dy * dy;
          const row = sizeSquared * z + size * y;
          for (let x = minGridX; x <= maxGridX; x += 1) {
            const dx = originX + x * voxelSize - atomX;
            const distanceSquared = dx * dx + dySquared + dzSquared;
            if (distanceSquared <= cutoffSquared) {
              field[row + x] += Math.exp(
                -this.settings.gaussianBlur * (distanceSquared * inverseRadiusSquared - 1),
              );
            }
          }
        }
      }
    }

    this.surface.position.set(centerX, centerY, centerZ);
    this.surface.scale.setScalar(halfExtent);
    this.surface.update();
  }

  private createSurface(): MarchingCubes {
    const surface = new MarchingCubes(
      this.settings.resolution,
      this.surfaceMaterial,
      false,
      false,
      this.settings.maxPolygons,
    );
    surface.isolation = 1;
    surface.frustumCulled = false;
    return surface;
  }
}
