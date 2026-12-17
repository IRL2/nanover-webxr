import { Mesh, MeshBasicMaterial, Object3D, Quaternion, Raycaster, Vector3 } from 'three';
import XRKeys from 'xrkeys';
import keyboardModelUrl from 'xrkeys/dist/xrkeys.glb?url';

export class XRNameInput {
  private keyboard: XRKeys | undefined;
  private loading = false;
  private revision = 0;
  private preview: string | null = null;
  private readonly raycaster = new Raycaster();
  private readonly origin = new Vector3();
  private readonly direction = new Vector3();
  private readonly position = new Vector3();
  private readonly rotation = new Quaternion();
  private readonly parentRotation = new Quaternion();
  private readonly keyboardRotation = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2);
  private readonly offset = new Vector3();

  constructor(
    private readonly parent: Object3D,
    private readonly anchor: Object3D,
    private readonly onPreview: (text: string | null) => void,
    private readonly onCommit: (text: string) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  async open() {
    if (this.keyboard || this.loading) return;
    this.loading = true;
    const revision = ++this.revision;
    this.setPreview('');
    try {
      const keyboard = await XRKeys.create({ path: keyboardModelUrl });
      if (revision !== this.revision) {
        this.dispose(keyboard);
        return;
      }
      this.keyboard = keyboard;
      keyboard.scale.setScalar(2);
      keyboard.onEnter = (text) => {
        this.onCommit(text);
        this.close();
        return {};
      };
      this.parent.add(keyboard);
      this.positionKeyboard();
    } catch (error) {
      if (revision === this.revision) {
        this.setPreview(null);
        this.onError(error);
      }
    } finally {
      if (revision === this.revision) this.loading = false;
    }
  }

  update(controllers: Object3D[]) {
    if (!this.keyboard) return;
    this.positionKeyboard();
    const controller = controllers.find(candidate => this.hitDistance(candidate) !== undefined);
    if (controller) {
      const keyboard = this.keyboard;
      keyboard.update(controller, controller.userData.keyboardSelect === true);
      if (this.keyboard === keyboard) this.setPreview(keyboard.text);
    }
  }

  hitDistance(controller: Object3D): number | undefined {
    if (!this.keyboard || !controller.visible) return undefined;
    controller.getWorldPosition(this.origin);
    controller.getWorldDirection(this.direction).negate();
    this.raycaster.set(this.origin, this.direction);
    return this.raycaster.intersectObject(this.keyboard.activeKeyboard, true)[0]?.distance;
  }

  press(controller: Object3D): boolean {
    if (!this.keyboard || this.hitDistance(controller) === undefined) return false;
    const keyboard = this.keyboard;
    keyboard.update(controller, false);
    keyboard.update(controller, true);
    if (this.keyboard === keyboard) this.setPreview(keyboard.text);
    return true;
  }

  release(controller: Object3D) {
    this.keyboard?.update(controller, false);
  }

  close() {
    if (!this.keyboard && !this.loading) return;
    this.revision++;
    this.loading = false;
    if (this.keyboard) {
      this.parent.remove(this.keyboard);
      this.dispose(this.keyboard);
      this.keyboard = undefined;
    }
    this.setPreview(null);
  }

  private setPreview(text: string | null) {
    if (text === this.preview) return;
    this.preview = text;
    this.onPreview(text);
  }

  private positionKeyboard() {
    if (!this.keyboard) return;
    this.anchor.getWorldPosition(this.position);
    this.parent.worldToLocal(this.position);
    this.anchor.getWorldQuaternion(this.rotation);
    this.parent.getWorldQuaternion(this.parentRotation).invert();
    this.rotation.premultiply(this.parentRotation);
    this.offset.set(0, -0.22, 0.06).applyQuaternion(this.rotation);
    this.keyboard.position.copy(this.position).add(this.offset);
    this.keyboard.quaternion.copy(this.rotation).multiply(this.keyboardRotation);
    this.keyboard.updateMatrixWorld(true);
  }

  private dispose(keyboard: XRKeys) {
    const geometries = new Set<Mesh['geometry']>();
    const materials = new Set<MeshBasicMaterial>();
    keyboard.traverse(object => {
      if (!(object instanceof Mesh)) return;
      geometries.add(object.geometry);
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        if (material instanceof MeshBasicMaterial) materials.add(material);
      }
    });
    geometries.forEach(geometry => geometry.dispose());
    materials.forEach(material => {
      material.map?.dispose();
      material.dispose();
    });
  }
}
