import { CpuHeater, type CpuStats } from "./cpuWorkers";
import { GpuHeater, type GpuOptions, type GpuStats } from "./gpuShader";
import {
  DEFAULT_PRESET,
  type PresetId,
  type WarmerConfig,
  buildConfigForPreset,
  getDetectedCores,
} from "./presets";
import { WakeLockManager, type WakeLockStatus } from "./wakeLock";

export interface BatteryState {
  supported: boolean;
  level: number | null;
  charging: boolean | null;
}

export interface WarmerState {
  running: boolean;
  startedAtMs: number | null;
  elapsedMs: number;
  detectedCores: number;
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
  private readonly detectedCores: number;
  private readonly now: () => number;
  private readonly telemetryIntervalMs: number;

  private config: WarmerConfig;
  private running = false;
  private destroyed = false;
  private startedAtMs: number | null = null;
  private elapsedMs = 0;
  private telemetryTimer: ReturnType<typeof setInterval> | null = null;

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
    this.detectedCores =
      typeof deps.detectedCores === "number" &&
      Number.isFinite(deps.detectedCores) &&
      deps.detectedCores > 0
        ? clampInt(deps.detectedCores, 1, 32)
        : getDetectedCores();
    this.now = deps.now ?? (() => Date.now());
    this.telemetryIntervalMs = deps.telemetryIntervalMs ?? 250;

    this.config = buildConfigForPreset(DEFAULT_PRESET, this.detectedCores);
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
    if (this.running && this.config.gpuEnabled) {
      this.gpuHeater.start(this.buildGpuOptions());
    }
    this.emit();
  }

  /**
   * Starts CPU workers, GPU shader (when enabled), Wake Lock, and indefinite
   * telemetry polling. Intentionally never schedules any auto-shutoff timer.
   */
  public async start(): Promise<void> {
    if (this.destroyed || this.running) {
      return;
    }

    this.running = true;
    this.startedAtMs = this.now();
    this.elapsedMs = 0;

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
    this.clearTelemetryInterval();
    this.running = false;
    this.startedAtMs = null;
    this.elapsedMs = 0;

    this.cpuHeater.stop();
    this.gpuHeater.stop();
    await this.wakeLockManager.release();

    this.emit();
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
    this.config = buildConfigForPreset(preset, this.detectedCores);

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

  public updateConfig(partial: Partial<WarmerConfig>): void {
    if (this.destroyed) {
      return;
    }
    const prev = this.config;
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
    };

    this.config = next;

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

    return {
      running: this.running,
      startedAtMs: this.startedAtMs,
      elapsedMs,
      detectedCores: this.detectedCores,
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
      this.elapsedMs = Math.max(0, this.now() - this.startedAtMs);
      this.emit();
    }, this.telemetryIntervalMs);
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
