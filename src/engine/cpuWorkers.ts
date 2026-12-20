export interface CpuStats {
  activeWorkers: number;
  opsPerSec: number;
  totalOps: number;
  lastError: string | null;
}

interface WorkerTelemetryMessage {
  ops: number;
  elapsedMs: number;
  checksum: number;
}

interface ManagedWorker {
  worker: Worker;
  opsPerSec: number;
}

function clampThreadCount(threadCount: number): number {
  if (!Number.isFinite(threadCount)) {
    return 1;
  }
  return Math.min(24, Math.max(0, Math.round(threadCount)));
}

/**
 * Generates self-contained JS for a Blob Web Worker that runs a tight continuous
 * FP64 + FP32 + integer + L1 cache stress loop with no timer gaps so iOS WebKit
 * cannot throttle execution.
 */
export function createCpuWorkerSource(): string {
  return `"use strict";
(function () {
  var BUF_LEN = 4096;
  var BUF_MASK = BUF_LEN - 1;
  var BATCH_ITERS = 32768;
  var REPORT_INTERVAL_MS = 350;

  var f64 = new Float64Array(BUF_LEN);
  var f32 = new Float32Array(BUF_LEN);

  for (var initIdx = 0; initIdx < BUF_LEN; initIdx++) {
    f64[initIdx] = 1.137 + (initIdx + 1) * 0.000731;
    f32[initIdx] = 0.793 + (initIdx + 1) * 0.000419;
  }

  var nowFn =
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? function () { return performance.now(); }
      : function () { return Date.now(); };

  var lastReport = nowFn();
  var opsSinceReport = 0;
  var checksum = 1.61803398875;
  var intAcc = 0x9e3779b9 | 0;
  var cursor = 0;

  while (true) {
    var localSum = checksum;
    var localInt = intAcc;

    for (var i = 0; i < BATCH_ITERS; i++) {
      var idx = (cursor + i) & BUF_MASK;
      var nextIdx = (idx + 137) & BUF_MASK;

      var a = f64[idx];
      var b = f32[nextIdx];

      var s = Math.sin(a + localSum * 1e-6);
      var c = Math.cos(b - s * 0.5);
      var r = Math.sqrt(Math.abs(a * c + b * s) + 1.0001);
      var t = Math.atan2(s + 0.125, c + r);

      localInt = (Math.imul(localInt ^ idx, 0x45d9f3b) + (i | 0)) | 0;
      var mix = (localInt & 0xffff) * 0.0000152587890625;

      var updated64 = (r + t + mix) * 0.5 + 0.25;
      var updated32 = (s * c + r * 0.25 + mix);

      f64[idx] = updated64;
      f32[nextIdx] = updated32;

      localSum = localSum * 0.999999 + (updated64 + updated32) * 0.000001;
    }

    cursor = (cursor + 997) & BUF_MASK;
    checksum = Number.isFinite(localSum) ? localSum : 1.61803398875;
    intAcc = localInt;
    opsSinceReport += BATCH_ITERS;

    var now = nowFn();
    var elapsedMs = now - lastReport;
    if (elapsedMs >= REPORT_INTERVAL_MS) {
      self.postMessage({
        ops: opsSinceReport,
        elapsedMs: elapsedMs,
        checksum: checksum + (intAcc & 0xff) * 1e-9
      });
      opsSinceReport = 0;
      lastReport = now;
    }
  }
})();
`;
}

export class CpuHeater {
  private workers: ManagedWorker[] = [];
  private workerUrl: string | null = null;
  private running = false;
  private totalOps = 0;
  private lastError: string | null = null;

  public start(threadCount: number): void {
    const target = clampThreadCount(threadCount);
    if (this.running) {
      this.setThreadCount(target);
      return;
    }

    this.lastError = null;
    this.totalOps = 0;
    this.running = true;

    if (target === 0) {
      return;
    }

    if (!this.ensureWorkerUrl()) {
      this.running = false;
      return;
    }

    this.scaleTo(target);
    if (this.workers.length === 0 && this.lastError !== null) {
      this.running = false;
      this.revokeWorkerUrl();
    }
  }

  public setThreadCount(threadCount: number): void {
    const target = clampThreadCount(threadCount);
    if (!this.running) {
      return;
    }

    if (target > this.workers.length && !this.ensureWorkerUrl()) {
      return;
    }

    this.scaleTo(target);
  }

  public stop(): void {
    for (const entry of this.workers) {
      try {
        entry.worker.terminate();
      } catch {
        // Ignore termination errors during teardown
      }
    }
    this.workers = [];
    this.running = false;
    this.revokeWorkerUrl();
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getStats(): CpuStats {
    let opsPerSec = 0;
    if (this.running) {
      for (const entry of this.workers) {
        opsPerSec += entry.opsPerSec;
      }
    }

    return {
      activeWorkers: this.running ? this.workers.length : 0,
      opsPerSec: this.running ? Math.round(opsPerSec) : 0,
      totalOps: this.totalOps,
      lastError: this.lastError,
    };
  }

  private ensureWorkerUrl(): boolean {
    if (this.workerUrl !== null) {
      return true;
    }

    try {
      if (typeof Blob === "undefined") {
        throw new Error("Blob API is unavailable in this environment");
      }
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        throw new Error("URL.createObjectURL is unavailable in this environment");
      }
      const blob = new Blob([createCpuWorkerSource()], {
        type: "application/javascript",
      });
      this.workerUrl = URL.createObjectURL(blob);
      return true;
    } catch (error) {
      this.lastError =
        error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  private revokeWorkerUrl(): void {
    if (this.workerUrl === null) {
      return;
    }
    const urlToRevoke = this.workerUrl;
    this.workerUrl = null;
    try {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(urlToRevoke);
      }
    } catch {
      // Ignore revoke errors
    }
  }

  private scaleTo(target: number): void {
    while (this.workers.length > target) {
      const removed = this.workers.pop();
      if (removed) {
        try {
          removed.worker.terminate();
        } catch {
          // Ignore termination errors
        }
      }
    }

    while (this.workers.length < target) {
      const spawned = this.spawnWorker();
      if (!spawned) {
        break;
      }
      this.workers.push(spawned);
    }
  }

  private spawnWorker(): ManagedWorker | null {
    if (this.workerUrl === null) {
      this.lastError = "Worker script URL is not initialized";
      return null;
    }

    try {
      if (typeof Worker === "undefined") {
        throw new Error("Web Workers are unavailable in this environment");
      }
      const worker = new Worker(this.workerUrl);
      const managed: ManagedWorker = {
        worker,
        opsPerSec: 0,
      };

      worker.onmessage = (event: MessageEvent<WorkerTelemetryMessage>) => {
        if (!this.running) {
          return;
        }
        const data = event.data;
        if (
          data &&
          typeof data.ops === "number" &&
          Number.isFinite(data.ops) &&
          typeof data.elapsedMs === "number" &&
          data.elapsedMs > 0
        ) {
          this.totalOps += data.ops;
          managed.opsPerSec = (data.ops / data.elapsedMs) * 1000;
        }
      };

      worker.onerror = (event: ErrorEvent) => {
        this.lastError =
          event?.message || "CPU worker encountered a runtime error";
      };

      return managed;
    } catch (error) {
      this.lastError =
        error instanceof Error ? error.message : String(error);
      return null;
    }
  }
}
