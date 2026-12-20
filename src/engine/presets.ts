export type PresetId = "gentle" | "warm" | "toasty" | "max";

export interface WarmerConfig {
  preset: PresetId;
  cpuThreads: number;
  gpuEnabled: boolean;
  gpuIterations: number;
  gpuResolutionScale: number;
  gpuPassesPerFrame: number;
}

export interface PresetDefinition {
  id: PresetId;
  label: string;
  subtitle: string;
  cpuThreadMultiplier: number;
  minCpuThreads: number;
  gpuIterations: number;
  gpuResolutionScale: number;
  gpuPassesPerFrame: number;
}

export const PRESETS: readonly PresetDefinition[] = [
  {
    id: "gentle",
    label: "Gentle",
    subtitle: "Steady mild heat",
    cpuThreadMultiplier: 0.5,
    minCpuThreads: 2,
    gpuIterations: 128,
    gpuResolutionScale: 0.5,
    gpuPassesPerFrame: 1,
  },
  {
    id: "warm",
    label: "Warm",
    subtitle: "Balanced CPU + GPU",
    cpuThreadMultiplier: 0.75,
    minCpuThreads: 4,
    gpuIterations: 256,
    gpuResolutionScale: 0.75,
    gpuPassesPerFrame: 1,
  },
  {
    id: "toasty",
    label: "Toasty",
    subtitle: "Full cores + 384-step shader",
    cpuThreadMultiplier: 1.0,
    minCpuThreads: 6,
    gpuIterations: 384,
    gpuResolutionScale: 1.0,
    gpuPassesPerFrame: 1,
  },
  {
    id: "max",
    label: "Max",
    subtitle: "Unthrottled overdrive",
    cpuThreadMultiplier: 1.5,
    minCpuThreads: 8,
    gpuIterations: 512,
    gpuResolutionScale: 1.0,
    gpuPassesPerFrame: 2,
  },
] as const;

export const DEFAULT_PRESET: PresetId = "max";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function getDetectedCores(): number {
  const raw =
    typeof navigator !== "undefined" ? navigator.hardwareConcurrency : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 6;
  }
  return clamp(Math.round(raw), 1, 32);
}

export function getPresetDefinition(presetId: PresetId): PresetDefinition {
  const found = PRESETS.find((preset) => preset.id === presetId);
  if (found) {
    return found;
  }
  // Fallback to DEFAULT_PRESET ("max")
  return PRESETS[PRESETS.length - 1]!;
}

export function buildConfigForPreset(
  presetId: PresetId,
  detectedCores?: number,
): WarmerConfig {
  const preset = getPresetDefinition(presetId);
  const cores =
    typeof detectedCores === "number" &&
    Number.isFinite(detectedCores) &&
    detectedCores > 0
      ? clamp(Math.round(detectedCores), 1, 32)
      : getDetectedCores();

  const cpuThreads = clamp(
    Math.max(preset.minCpuThreads, Math.round(cores * preset.cpuThreadMultiplier)),
    1,
    24,
  );

  return {
    preset: preset.id,
    cpuThreads,
    gpuEnabled: true,
    gpuIterations: preset.gpuIterations,
    gpuResolutionScale: preset.gpuResolutionScale,
    gpuPassesPerFrame: preset.gpuPassesPerFrame,
  };
}
