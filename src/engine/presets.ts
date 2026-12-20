import type { DeviceProfile } from "./deviceProfile";

export type PresetId = "gentle" | "warm" | "toasty" | "max";

export interface WarmerConfig {
  preset: PresetId;
  cpuThreads: number;
  gpuEnabled: boolean;
  gpuIterations: number;
  gpuResolutionScale: number;
  gpuPassesPerFrame: number;
  autoTune: boolean;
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

export interface TimerOption {
  id: string;
  label: string;
  durationMs: number | null;
}

export const TIMER_OPTIONS: readonly TimerOption[] = [
  { id: "nonstop", label: "∞", durationMs: null },
  { id: "5m", label: "5m", durationMs: 5 * 60 * 1000 },
  { id: "10m", label: "10m", durationMs: 10 * 60 * 1000 },
  { id: "15m", label: "15m", durationMs: 15 * 60 * 1000 },
  { id: "30m", label: "30m", durationMs: 30 * 60 * 1000 },
  { id: "60m", label: "60m", durationMs: 60 * 60 * 1000 },
] as const;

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
  profile?: DeviceProfile,
): WarmerConfig {
  const preset = getPresetDefinition(presetId);

  const effectiveCores = profile
    ? clamp(Math.round(profile.estimatedCores), 1, 32)
    : typeof detectedCores === "number" &&
        Number.isFinite(detectedCores) &&
        detectedCores > 0
      ? clamp(Math.round(detectedCores), 1, 32)
      : getDetectedCores();

  let cpuThreads = clamp(
    Math.max(
      preset.minCpuThreads,
      Math.round(effectiveCores * preset.cpuThreadMultiplier),
    ),
    1,
    24,
  );

  let gpuIterations = preset.gpuIterations;
  let gpuResolutionScale = preset.gpuResolutionScale;
  let gpuPassesPerFrame = preset.gpuPassesPerFrame;

  const deviceClass = profile?.deviceClass;

  if (deviceClass === "iphone-16-pro-max" || deviceClass === "iphone-pro-max") {
    if (preset.id === "max") {
      cpuThreads = clamp(Math.max(8, Math.round(effectiveCores * 1.5)), 1, 24);
      gpuIterations = 512;
      gpuResolutionScale = 1.0;
      gpuPassesPerFrame = 2;
    } else if (preset.id === "toasty") {
      gpuIterations = 384;
      gpuResolutionScale = 1.0;
      gpuPassesPerFrame = 1;
    }
  } else if (deviceClass === "iphone") {
    if (preset.id === "toasty") {
      gpuIterations = 384;
      gpuResolutionScale = 0.75;
      gpuPassesPerFrame = 1;
    } else if (preset.id === "max") {
      gpuIterations = 384;
      gpuResolutionScale = 0.75;
      gpuPassesPerFrame = 2;
    }
  } else if (deviceClass === "software-gpu") {
    if (preset.id === "gentle" || preset.id === "warm") {
      gpuIterations = 128;
      gpuResolutionScale = 0.5;
      gpuPassesPerFrame = 1;
    } else if (preset.id === "toasty") {
      gpuIterations = 192;
      gpuResolutionScale = 0.5;
      gpuPassesPerFrame = 1;
    } else if (preset.id === "max") {
      gpuIterations = 256;
      gpuResolutionScale = 0.75;
      gpuPassesPerFrame = 1;
    }
  }

  return {
    preset: preset.id,
    cpuThreads,
    gpuEnabled: true,
    gpuIterations,
    gpuResolutionScale,
    gpuPassesPerFrame,
    autoTune: true,
  };
}
