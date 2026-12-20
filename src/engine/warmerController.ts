import { CpuHeater, type CpuStats } from "./cpuWorkers";
import {
  detectDeviceProfile,
  type DeviceDetectionOverrides,
  type DeviceProfile,
} from "./deviceProfile";
import { GpuHeater, type GpuOptions, type GpuStats } from "./gpuShader";
import {
  DEFAULT_PRESET,
  type PresetId,
  type WarmerConfig,
  buildConfigForPreset,
} from "./presets";
import { WakeLockManager, type WakeLockStatus } from "./wakeLock";

export type AutoTuneStatus =
  | "manual"
  | "standby"
  | "calibrating"
  | "ramping"
  | "holding"
  | "backoff";

export type StopReason = "manual" | "timer" | null;

export interface BatteryState {
  supported: boolean;
  level: number | null;
  charging: boolean | null;
}

export interface WarmerState {
  running: boolean;
  startedAtMs: number | null;
  elapsedMs: number;
  timerDurationMs: number | null;
  remainingMs: number | null;
  lastStopReason: StopReason;
  detectedCores: number;
  device: DeviceProfile;
  autoTuneStatus: AutoTuneStatus;
  autoTuneNote: string;
  config: WarmerConfig;
  cpu: CpuStats;
  gpu: GpuStats;
  wakeLock: WakeLockStatus;
  battery: BatteryState;
}

export interface CpuHeaterLike {
  start(threadCount: number): void;
  setThreadCount(threadCount: number): void;
  stop(): void;
  isRunning(): boolean;
  getStats(): CpuStats;
}

export interface GpuHeaterLike {
  attachCanvas(canvas: HTMLCanvasElement): void;
  start(options: GpuOptions): void;
  update(options: GpuOptions): void;
  stop(): void;
  destroy(): void;
  getStats(): GpuStats;
}

export interface WakeLockManagerLike {
  acquire(): Promise<WakeLockStatus>;
  release(): Promise<void>;
  getStatus(): WakeLockStatus;
  subscribe(cb: (status: WakeLockStatus) => void): () => void;
  destroy(): void;
}

export interface WarmerControllerDeps {
  cpuHeater?: CpuHeaterLike;
  gpuHeater?: GpuHeaterLike;
  wakeLockManager?: WakeLockManagerLike;
  detectedCores?: number;
  deviceProfile?: DeviceProfile;
  deviceOverrides?: DeviceDetectionOverrides;
  now?: () => number;
  telemetryIntervalMs?: number;
}

interface BatteryManagerLike extends EventTarget {
  readonly level: number;
  readonly charging: boolean;
}

interface NavigatorWithBattery {
  getBattery?: () => Promise<BatteryManagerLike>;
}

interface AutoTuneCeiling {
  maxIter: number;
  maxPasses: number;
  maxScale: number;
}

const AUTO_TUNE_CEILINGS: Record<PresetId, AutoTuneCeiling> = {
  gentle: { maxIter: 256, maxPasses: 1, maxScale: 0.75 },
  warm: { maxIter: 384, maxPasses: 2, maxScale: 1.0 },
  toasty: { maxIter: 512, maxPasses: 2, maxScale: 1.0 },
  max: { maxIter: 768, maxPasses: 4, maxScale: 1.0 },
};

const AUTO_TUNE_WARMUP_MS = 1500;
const AUTO_TUNE_INTERVAL_MS = 2500;

const NOTE_STANDBY = "Auto-tune ready — adapts GPU load live";
const NOTE_CALIBRATING = "Calibrating GPU headroom...";
const NOTE_RAMPING = "Headroom detected — ramping GPU load";
const NOTE_HOLDING = "Saturated at target load";
const NOTE_BACKOFF = "Thermal/frame backoff — keeping UI responsive";
const NOTE_MANUAL = "Manual control — sliders locked to your settings";

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampFloat(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function roundScale(scale: number): number {
  return Math.round(scale * 100) / 100;
}

function formatScaledUnit(scaled: number, suffix: string): string {
  if (scaled >= 100) {
    return `${scaled.toFixed(0)} ${suffix}`;
  }
  if (scaled >= 10) {
    return `${scaled.toFixed(1)} ${suffix}`;
  }
  return `${scaled.toFixed(2)} ${suffix}`;
}

export function formatElapsed(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const hh = String(hours).padStart(2, "0");
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatOpsPerSec(ops: number): string {
  if (!Number.isFinite(ops) || ops <= 0) {
    return "0";
  }
  if (ops >= 1_000_000_000) {
    return formatScaledUnit(ops / 1_000_000_000, "G/s");
  }
  if (ops >= 1_000_000) {
    return formatScaledUnit(ops / 1_000_000, "M/s");
  }
  if (ops >= 1_000) {
    return formatScaledUnit(ops / 1_000, "K/s");
  }
  return `${Math.round(ops)} /s`;
}

export class WarmerController {
  private readonly cpuHeater: CpuHeaterLike;
  private readonly gpuHeater: GpuHeaterLike;
  private readonly wakeLockManager: WakeLockManagerLike;
  private readonly now: () => number;
  private readonly telemetryIntervalMs: number;
  private readonly explicitDetectedCores: number | undefined;
  private readonly deviceOverrides: DeviceDetectionOverrides | undefined;
  private readonly pinnedDeviceProfile: DeviceProfile | undefined;

  private detectedCores: number;
  private device: DeviceProfile;
  private config: WarmerConfig;
  private userEditedConfig = false;

  private running = false;
  private destroyed = false;
  private startedAtMs: number | null = null;
  private elapsedMs = 0;
  private timerDurationMs: number | null = null;
  private lastStopReason: StopReason = null;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;

  private autoTuneStatus: AutoTuneStatus = "standby";
  private autoTuneNote: string = NOTE_STANDBY;
  private autoTuneStartAtMs = 0;
  private lastAutoTuneAtMs = 0;
  private lastObservedContextLostCount = 0;

  private battery: BatteryState = {
    supported: false,
    level: null,
    charging: null,
  };
  private batteryManager: BatteryManagerLike | null = null;

  private listeners = new Set<(state: WarmerState) => void>();
  private unsubscribeWakeLock: (() => void) | null = null;

  private readonly handleBatteryChange = (): void => {
    if (!this.batteryManager) {
      return;
    }
    this.battery = {
      supported: true,
      level: Number.isFinite(this.batteryManager.level)
        ? this.batteryManager.level
        : null,
      charging:
        typeof this.batteryManager.charging === "boolean"
          ? this.batteryManager.charging
          : null,
    };
    this.emit();
  };

  public constructor(deps: WarmerControllerDeps = {}) {
    this.cpuHeater = deps.cpuHeater ?? new CpuHeater();
    this.gpuHeater = deps.gpuHeater ?? new GpuHeater();
    this.wakeLockManager = deps.wakeLockManager ?? new WakeLockManager();
    this.now = deps.now ?? (() => Date.now());
    this.telemetryIntervalMs = deps.telemetryIntervalMs ?? 250;
    this.explicitDetectedCores =
      typeof deps.detectedCores === "number" &&
      Number.isFinite(deps.detectedCores) &&
      deps.detectedCores > 0
        ? clampInt(deps.detectedCores, 1, 32)
        : undefined;
    this.deviceOverrides = deps.deviceOverrides;
    this.pinnedDeviceProfile = deps.deviceProfile;

    this.device =
      this.pinnedDeviceProfile ??
      detectDeviceProfile({
        ...this.deviceOverrides,
        ...(this.explicitDetectedCores !== undefined
          ? { hardwareConcurrency: this.explicitDetectedCores }
          : {}),
        gpuRenderer:
          this.deviceOverrides?.gpuRenderer ??
          this.gpuHeater.getStats().renderer ??
          null,
      });

    this.detectedCores = this.explicitDetectedCores ?? this.device.estimatedCores;
    this.config = buildConfigForPreset(
      DEFAULT_PRESET,
      this.detectedCores,
      this.device,
    );
    this.autoTuneStatus = this.config.autoTune ? "standby" : "manual";
    this.autoTuneNote = this.config.autoTune ? NOTE_STANDBY : NOTE_MANUAL;

    this.unsubscribeWakeLock = this.wakeLockManager.subscribe(() => {
      this.emit();
    });

    this.initBatteryMonitoring();
  }

  public attachCanvas(canvas: HTMLCanvasElement): void {
    if (this.destroyed) {
      return;
    }
    this.gpuHeater.attachCanvas(canvas);

    const renderer = this.gpuHeater.getStats().renderer;
    if (!this.pinnedDeviceProfile) {
      this.device = detectDeviceProfile({
        ...this.deviceOverrides,
        ...(this.explicitDetectedCores !== undefined
          ? { hardwareConcurrency: this.explicitDetectedCores }
          : {}),
        gpuRenderer: renderer,
      });
      if (this.explicitDetectedCores === undefined) {
        this.detectedCores = this.device.estimatedCores;
      }
      if (!this.running && !this.userEditedConfig) {
        this.config = buildConfigForPreset(
          this.config.preset,
          this.detectedCores,
          this.device,
        );
      }
    }

    if (this.running && this.config.gpuEnabled) {
      this.gpuHeater.start(this.buildGpuOptions());
    }
    this.emit();
  }

  /**
   * Starts CPU workers, GPU shader (when enabled), Wake Lock, and telemetry polling.
   * When timerDurationMs is null (default), runs indefinitely with no auto-shutoff.
   */
  public async start(): Promise<void> {
    if (this.destroyed || this.running) {
      return;
    }

    const startTime = this.now();
    this.running = true;
    this.startedAtMs = startTime;
    this.elapsedMs = 0;
    this.lastStopReason = null;

    this.autoTuneStartAtMs = startTime;
    this.lastAutoTuneAtMs = 0;
    this.lastObservedContextLostCount = this.gpuHeater.getStats().contextLostCount;
    if (this.config.autoTune) {
      this.autoTuneStatus = "calibrating";
      this.autoTuneNote = NOTE_CALIBRATING;
    } else {
      this.autoTuneStatus = "manual";
      this.autoTuneNote = NOTE_MANUAL;
    }

    // Kick off WakeLock immediately so iOS Safari fallback stays in the tap gesture.
    const wakeLockPromise = this.wakeLockManager.acquire();

    this.cpuHeater.start(this.config.cpuThreads);
    if (this.config.gpuEnabled) {
      this.gpuHeater.start(this.buildGpuOptions());
    }

    this.startTelemetryInterval();
    this.emit();

    await wakeLockPromise;

    if (!this.running || this.destroyed) {
      await this.wakeLockManager.release();
      return;
    }

    this.emit();
  }

  public async stop(): Promise<void> {
    await this.stopWithReason("manual");
  }

  public async toggle(): Promise<void> {
    if (this.running) {
      await this.stop();
    } else {
      await this.start();
    }
  }

  public setPreset(preset: PresetId): void {
    if (this.destroyed) {
      return;
    }
    const prevGpuEnabled = this.config.gpuEnabled;
    this.config = buildConfigForPreset(preset, this.detectedCores, this.device);
    this.userEditedConfig = false;

    const currentNow = this.now();
    this.autoTuneStartAtMs = currentNow;
    this.lastAutoTuneAtMs = 0;
    this.lastObservedContextLostCount = this.gpuHeater.getStats().contextLostCount;

    if (this.config.autoTune) {
      this.autoTuneStatus = this.running ? "calibrating" : "standby";
      this.autoTuneNote = this.running ? NOTE_CALIBRATING : NOTE_STANDBY;
    } else {
      this.autoTuneStatus = "manual";
      this.autoTuneNote = NOTE_MANUAL;
    }

    if (this.running) {
      this.cpuHeater.setThreadCount(this.config.cpuThreads);
      if (this.config.gpuEnabled) {
        if (!prevGpuEnabled) {
          this.gpuHeater.start(this.buildGpuOptions());
        } else {
          this.gpuHeater.update(this.buildGpuOptions());
        }
      } else {
        this.gpuHeater.stop();
      }
    }

    this.emit();
  }

  public setAutoTune(enabled: boolean): void {
    if (this.destroyed) {
      return;
    }
    const nextEnabled = Boolean(enabled);
    this.config = { ...this.config, autoTune: nextEnabled };

    if (!nextEnabled) {
      this.autoTuneStatus = "manual";
      this.autoTuneNote = NOTE_MANUAL;
    } else if (this.running) {
      this.autoTuneStatus = "calibrating";
      this.autoTuneNote = NOTE_CALIBRATING;
      this.autoTuneStartAtMs = this.now();
      this.lastAutoTuneAtMs = 0;
      this.lastObservedContextLostCount = this.gpuHeater.getStats().contextLostCount;
    } else {
      this.autoTuneStatus = "standby";
      this.autoTuneNote = NOTE_STANDBY;
    }

    this.emit();
  }

  public setTimerDuration(durationMs: number | null): void {
    if (this.destroyed) {
      return;
    }

    if (durationMs === null) {
      this.timerDurationMs = null;
    } else if (
      typeof durationMs === "number" &&
      Number.isFinite(durationMs) &&
      durationMs > 0
    ) {
      this.timerDurationMs = Math.round(durationMs);
    } else {
      return;
    }

    this.lastStopReason = null;

    if (this.running && this.timerDurationMs !== null) {
      const currentElapsed =
        this.startedAtMs !== null
          ? Math.max(0, this.now() - this.startedAtMs)
          : this.elapsedMs;
      if (currentElapsed >= this.timerDurationMs) {
        void this.stopWithReason("timer");
        return;
      }
    }

    this.emit();
  }

  public updateConfig(partial: Partial<WarmerConfig>): void {
    if (this.destroyed) {
      return;
    }
    const prev = this.config;
    const touchesEngineParam =
      partial.cpuThreads !== undefined ||
      partial.gpuEnabled !== undefined ||
      partial.gpuIterations !== undefined ||
      partial.gpuResolutionScale !== undefined ||
      partial.gpuPassesPerFrame !== undefined;

    if (touchesEngineParam) {
      this.userEditedConfig = true;
    }

    const nextAutoTune =
      partial.autoTune !== undefined
        ? Boolean(partial.autoTune)
        : touchesEngineParam
          ? false
          : prev.autoTune;

    const next: WarmerConfig = {
      preset: partial.preset ?? prev.preset,
      cpuThreads:
        partial.cpuThreads !== undefined
          ? clampInt(partial.cpuThreads, 1, 24)
          : prev.cpuThreads,
      gpuEnabled:
        partial.gpuEnabled !== undefined ? Boolean(partial.gpuEnabled) : prev.gpuEnabled,
      gpuIterations:
        partial.gpuIterations !== undefined
          ? clampInt(partial.gpuIterations, 32, 1024)
          : prev.gpuIterations,
      gpuResolutionScale:
        partial.gpuResolutionScale !== undefined
          ? clampFloat(partial.gpuResolutionScale, 0.25, 2.0)
          : prev.gpuResolutionScale,
      gpuPassesPerFrame:
        partial.gpuPassesPerFrame !== undefined
          ? clampInt(partial.gpuPassesPerFrame, 1, 8)
          : prev.gpuPassesPerFrame,
      autoTune: nextAutoTune,
    };

    this.config = next;

    if (!next.autoTune) {
      this.autoTuneStatus = "manual";
      this.autoTuneNote = NOTE_MANUAL;
    } else if (next.autoTune && !prev.autoTune) {
      this.autoTuneStatus = this.running ? "calibrating" : "standby";
      this.autoTuneNote = this.running ? NOTE_CALIBRATING : NOTE_STANDBY;
      this.autoTuneStartAtMs = this.now();
      this.lastAutoTuneAtMs = 0;
      this.lastObservedContextLostCount = this.gpuHeater.getStats().contextLostCount;
    }

    if (this.running) {
      if (next.cpuThreads !== prev.cpuThreads) {
        this.cpuHeater.setThreadCount(next.cpuThreads);
      }

      if (!next.gpuEnabled && prev.gpuEnabled) {
        this.gpuHeater.stop();
      } else if (next.gpuEnabled && !prev.gpuEnabled) {
        this.gpuHeater.start(this.buildGpuOptions());
      } else if (
        next.gpuEnabled &&
        (next.gpuIterations !== prev.gpuIterations ||
          next.gpuResolutionScale !== prev.gpuResolutionScale ||
          next.gpuPassesPerFrame !== prev.gpuPassesPerFrame)
      ) {
        this.gpuHeater.update(this.buildGpuOptions());
      }
    }

    this.emit();
  }

  public getState(): WarmerState {
    const elapsedMs =
      this.running && this.startedAtMs !== null
        ? Math.max(0, this.now() - this.startedAtMs)
        : this.elapsedMs;

    const remainingMs =
      this.timerDurationMs === null
        ? null
        : Math.max(0, this.timerDurationMs - elapsedMs);

    return {
      running: this.running,
      startedAtMs: this.startedAtMs,
      elapsedMs,
      timerDurationMs: this.timerDurationMs,
      remainingMs,
      lastStopReason: this.lastStopReason,
      detectedCores: this.detectedCores,
      device: { ...this.device },
      autoTuneStatus: this.autoTuneStatus,
      autoTuneNote: this.autoTuneNote,
      config: { ...this.config },
      cpu: this.cpuHeater.getStats(),
      gpu: this.gpuHeater.getStats(),
      wakeLock: this.wakeLockManager.getStatus(),
      battery: { ...this.battery },
    };
  }

  public subscribe(listener: (state: WarmerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.clearTelemetryInterval();
    this.running = false;
    this.startedAtMs = null;
    this.elapsedMs = 0;

    if (this.unsubscribeWakeLock) {
      this.unsubscribeWakeLock();
      this.unsubscribeWakeLock = null;
    }

    if (this.batteryManager) {
      this.batteryManager.removeEventListener("levelchange", this.handleBatteryChange);
      this.batteryManager.removeEventListener(
        "chargingchange",
        this.handleBatteryChange,
      );
      this.batteryManager = null;
    }

    this.cpuHeater.stop();
    this.gpuHeater.destroy();
    this.wakeLockManager.destroy();
    this.listeners.clear();
  }

  private async stopWithReason(reason: StopReason): Promise<void> {
    this.clearTelemetryInterval();
    this.running = false;
    this.startedAtMs = null;
    this.elapsedMs = 0;
    this.lastStopReason = reason;

    if (this.config.autoTune) {
      this.autoTuneStatus = "standby";
      this.autoTuneNote = NOTE_STANDBY;
    } else {
      this.autoTuneStatus = "manual";
      this.autoTuneNote = NOTE_MANUAL;
    }

    this.cpuHeater.stop();
    this.gpuHeater.stop();
    await this.wakeLockManager.release();

    this.emit();
  }

  private buildGpuOptions(): GpuOptions {
    return {
      iterations: this.config.gpuIterations,
      resolutionScale: this.config.gpuResolutionScale,
      passesPerFrame: this.config.gpuPassesPerFrame,
    };
  }

  private startTelemetryInterval(): void {
    this.clearTelemetryInterval();
    this.telemetryTimer = setInterval(() => {
      if (!this.running || this.startedAtMs === null) {
        return;
      }

      const currentNow = this.now();
      this.elapsedMs = Math.max(0, currentNow - this.startedAtMs);

      if (
        this.timerDurationMs !== null &&
        this.elapsedMs >= this.timerDurationMs
      ) {
        void this.stopWithReason("timer");
        return;
      }

      this.runAutoTuneStep(currentNow);
      this.emit();
    }, this.telemetryIntervalMs);
  }

  private runAutoTuneStep(currentNow: number): void {
    if (!this.running || !this.config.autoTune || !this.config.gpuEnabled) {
      return;
    }

    const gpu = this.gpuHeater.getStats();
    const contextLostIncreased =
      gpu.contextLostCount > this.lastObservedContextLostCount;

    if (contextLostIncreased) {
      this.lastObservedContextLostCount = gpu.contextLostCount;
      this.lastAutoTuneAtMs = currentNow;
      this.applyAutoTuneBackoff();
      return;
    }

    if (!gpu.active) {
      return;
    }

    if (currentNow - this.autoTuneStartAtMs < AUTO_TUNE_WARMUP_MS) {
      this.autoTuneStatus = "calibrating";
      this.autoTuneNote = NOTE_CALIBRATING;
      return;
    }

    if (
      this.lastAutoTuneAtMs > 0 &&
      currentNow - this.lastAutoTuneAtMs < AUTO_TUNE_INTERVAL_MS
    ) {
      return;
    }

    this.lastAutoTuneAtMs = currentNow;

    if ((gpu.fps > 0 && gpu.fps < 7) || gpu.lastFrameTimeMs > 140) {
      this.applyAutoTuneBackoff();
      return;
    }

    const ceiling = AUTO_TUNE_CEILINGS[this.config.preset];
    const belowCeiling =
      this.config.gpuResolutionScale < ceiling.maxScale ||
      this.config.gpuIterations < ceiling.maxIter ||
      this.config.gpuPassesPerFrame < ceiling.maxPasses;

    if (gpu.fps >= 38 && gpu.lastFrameTimeMs < 24 && belowCeiling) {
      this.applyAutoTuneRampUp(ceiling);
      return;
    }

    this.autoTuneStatus = "holding";
    this.autoTuneNote = NOTE_HOLDING;
  }

  private applyAutoTuneBackoff(): void {
    let changed = false;
    const next = { ...this.config };

    if (next.gpuPassesPerFrame > 1) {
      next.gpuPassesPerFrame = Math.max(1, next.gpuPassesPerFrame - 1);
      changed = true;
    } else if (next.gpuIterations > 64) {
      next.gpuIterations = Math.max(64, next.gpuIterations - 64);
      changed = true;
    } else if (next.gpuResolutionScale > 0.25) {
      next.gpuResolutionScale = Math.max(
        0.25,
        roundScale(next.gpuResolutionScale - 0.25),
      );
      changed = true;
    }

    this.autoTuneStatus = "backoff";
    this.autoTuneNote = NOTE_BACKOFF;

    if (changed) {
      this.config = next;
      this.gpuHeater.update(this.buildGpuOptions());
    }
  }

  private applyAutoTuneRampUp(ceiling: AutoTuneCeiling): void {
    let changed = false;
    const next = { ...this.config };

    if (next.gpuResolutionScale < ceiling.maxScale) {
      next.gpuResolutionScale = Math.min(
        ceiling.maxScale,
        roundScale(next.gpuResolutionScale + 0.25),
      );
      changed = true;
    } else if (next.gpuIterations < ceiling.maxIter) {
      next.gpuIterations = Math.min(ceiling.maxIter, next.gpuIterations + 64);
      changed = true;
    } else if (next.gpuPassesPerFrame < ceiling.maxPasses) {
      next.gpuPassesPerFrame = Math.min(
        ceiling.maxPasses,
        next.gpuPassesPerFrame + 1,
      );
      changed = true;
    }

    this.autoTuneStatus = "ramping";
    this.autoTuneNote = NOTE_RAMPING;

    if (changed) {
      this.config = next;
      this.gpuHeater.update(this.buildGpuOptions());
    }
  }

  private clearTelemetryInterval(): void {
    if (this.telemetryTimer !== null) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  }

  private initBatteryMonitoring(): void {
    if (typeof navigator === "undefined") {
      return;
    }
    const nav = navigator as unknown as NavigatorWithBattery;
    if (typeof nav.getBattery !== "function") {
      return;
    }

    try {
      void nav
        .getBattery()
        .then((manager) => {
          if (this.destroyed || !manager) {
            return;
          }
          this.batteryManager = manager;
          manager.addEventListener("levelchange", this.handleBatteryChange);
          manager.addEventListener("chargingchange", this.handleBatteryChange);
          this.handleBatteryChange();
        })
        .catch(() => {
          // Progressive enhancement: ignore unsupported/rejected battery API
        });
    } catch {
      // Ignore synchronous errors from getBattery
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
