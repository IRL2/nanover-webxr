import { Color } from 'three';

export const AVATAR_COLORS = [
  0xff6600, 0xffc20d, 0xea0049, 0xc040e5,
  0x00d156, 0x2272e2, 0x0db6e0, 0x8c959a,
] as const;

const NAME_KEY = 'nanover-avatar-name';
const COLOR_KEY = 'nanover-avatar-color';

export class AvatarProfile {
  name = 'WebXR';
  color: [number, number, number, number];
  selectedColor: number | undefined;

  constructor(private readonly getStorage: () => Storage) {
    const randomColor = new Color().setHSL(Math.random(), 0.75, 0.55);
    this.color = [randomColor.r, randomColor.g, randomColor.b, 1];
    try {
      const storage = this.getStorage();
      const name = storage.getItem(NAME_KEY);
      if (name?.trim()) this.name = name;
      const storedColor = storage.getItem(COLOR_KEY);
      if (storedColor !== null && /^#[0-9a-f]{6}$/i.test(storedColor)) {
        const color = Number.parseInt(storedColor.slice(1), 16);
        if (AVATAR_COLORS.some(preset => preset === color)) this.applyColor(color);
      }
    } catch (error) {
      console.warn('Could not load avatar settings', error);
    }
  }

  setName(name: string) {
    if (!name.trim()) return;
    this.name = name;
    this.save(NAME_KEY, name);
  }

  setColor(color: number) {
    if (!AVATAR_COLORS.some(preset => preset === color)) {
      throw new RangeError('Unknown avatar color preset');
    }
    this.applyColor(color);
    this.save(COLOR_KEY, `#${color.toString(16).padStart(6, '0')}`);
  }

  private applyColor(color: number) {
    this.selectedColor = color;
    this.color = [(color >> 16 & 255) / 255, (color >> 8 & 255) / 255, (color & 255) / 255, 1];
  }

  private save(key: string, value: string) {
    try {
      this.getStorage().setItem(key, value);
    } catch (error) {
      console.warn('Could not save avatar settings', error);
    }
  }
}
