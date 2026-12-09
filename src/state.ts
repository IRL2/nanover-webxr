export let isSimulationPlaying = false;
export let selectionTarget: 'single' | 'residue' = 'single';
export let forceType: 'gaussian' | 'spring' | 'constant' = 'spring';
export let forceScale = 100;

export function setSimulationPlaying(v: boolean) { isSimulationPlaying = v; }

export function setSelectionTarget(v: 'single' | 'residue') { selectionTarget = v; }

export function setForceType(v: 'gaussian' | 'spring' | 'constant') { forceType = v; }

export function setForceScale(v: number) { forceScale = v; }

export const suggestions: {
  range?: number;
  hydrogens?: boolean;
  boxLocked?: boolean;
  boxHidden?: boolean;
  avatarsHidden?: boolean;
  passthrough?: number;
} = {};

function suggestedBool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

function suggestedNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function applySuggestions(raw: Record<string, unknown>) {
  const type = raw['suggested.interaction.type'];
  if (type === 'gaussian' || type === 'spring' || type === 'constant') {
    setForceType(type);
  }
  const scale = suggestedNumber(raw['suggested.interaction.scale']);
  if (scale !== undefined) {
    setForceScale(scale);
  }
  suggestions.range = suggestedNumber(raw['suggested.interaction.range']);
  suggestions.hydrogens = suggestedBool(raw['suggested.interaction.hydrogens']);
  suggestions.boxLocked = suggestedBool(raw['suggested.box.locked']);
  suggestions.boxHidden = suggestedBool(raw['suggested.box.hidden']);
  suggestions.avatarsHidden = suggestedBool(raw['suggested.avatars.hidden']);
  const passthrough = suggestedNumber(raw['suggested.passthrough']);
  suggestions.passthrough = passthrough === undefined ? undefined : Math.min(1, Math.max(0, passthrough));
}
