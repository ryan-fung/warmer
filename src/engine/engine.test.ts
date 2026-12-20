import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CpuHeater, createCpuWorkerSource, type CpuStats } from "./cpuWorkers";
import {
  GpuHeater,
  buildFragmentShaderSource,
  type GpuOptions,
  type GpuStats,
} from "./gpuShader";
import {
  DEFAULT_PRESET,
  PRESETS,
  buildConfigForPreset,
  getDetectedCores,
} from "./presets";
import { WakeLockManager, type WakeLockStatus } from "./wakeLock";
import {
  WarmerController,
  formatElapsed,
  formatOpsPerSec,
  type CpuHeaterLike,
  type GpuHeaterLike,
  type WakeLockManagerLike,
} from "./warmerController";

class MockWorker {
  public static instances: MockWorker[] = [];
  public readonly scriptUrl: string;
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  public terminated = false;

  public constructor(scriptUrl: string) {
    this.scriptUrl = scriptUrl;
    MockWorker.instances.push(this);
  }

  public terminate(): void {
    this.terminated = true;
  }

  public emitTelemetry(ops: number, elapsedMs: number, checksum = 1.23): void {
    if (this.onmessage) {
      this.onmessage({
        data: { ops, elapsedMs, checksum },
      } as MessageEvent);
    }
  }
}

class MockWakeLockSentinel extends EventTarget {
  public released = false;
  public readonly release = vi.fn(async (): Promise<void> => {
    if (this.released) {
      return;
    }
    this.released = true;
    this.dispatchEvent(new Event("release"));
  });

  public triggerSystemRelease(): void {
    this.released = true;
    this.dispatchEvent(new Event("release"));
  }
}

describe("presets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exports presets in exact order with DEFAULT_PRESET set to max", () => {
    expect(PRESETS.map((p) => p.id)).toEqual(["gentle", "warm", "toasty", "max"]);
    expect(DEFAULT_PRESET).toBe("max");

    const maxPreset = PRESETS[3]!;
    expect(maxPreset).toMatchObject({
      id: "max",
      label: "Max",
      subtitle: "Unthrottled overdrive",
      cpuThreadMultiplier: 1.5,
      minCpuThreads: 8,
      gpuIterations: 512,
      gpuResolutionScale: 1.0,
      gpuPassesPerFrame: 2,
    });
  });

  it("enforces minimum thread floors for Safari low hardwareConcurrency", () => {
    const safariLowCores = 4;
    expect(buildConfigForPreset("max", safariLowCores)).toEqual({
      preset: "max",
      cpuThreads: 8,
      gpuEnabled: true,
      gpuIterations: 512,
      gpuResolutionScale: 1.0,
      gpuPassesPerFrame: 2,
    });

    expect(buildConfigForPreset("toasty", 2).cpuThreads).toBe(6);
    expect(buildConfigForPreset("warm", 2).cpuThreads).toBe(4);
    expect(buildConfigForPreset("gentle", 1).cpuThreads).toBe(2);
  });

  it("scales thread counts with detected cores and clamps to 24", () => {
    // A17 Pro: 6 cores
    expect(buildConfigForPreset("gentle", 6).cpuThreads).toBe(3);
    expect(buildConfigForPreset("warm", 6).cpuThreads).toBe(5);
    expect(buildConfigForPreset("toasty", 6).cpuThreads).toBe(6);
    expect(buildConfigForPreset("max", 6).cpuThreads).toBe(9);

    // High-core desktop workstation clamps at 24
    expect(buildConfigForPreset("max", 32).cpuThreads).toBe(24);
  });

  it("detects cores from navigator.hardwareConcurrency with fallback to 6", () => {
    vi.spyOn(navigator, "hardwareConcurrency", "get").mockReturnValue(8);
    expect(getDetectedCores()).toBe(8);

    vi.spyOn(navigator, "hardwareConcurrency", "get").mockReturnValue(0);
    expect(getDetectedCores()).toBe(6);

    vi.spyOn(navigator, "hardwareConcurrency", "get").mockReturnValue(64);
    expect(getDetectedCores()).toBe(32);
  });
});

describe("cpuWorkers", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    MockWorker.instances = [];
    vi.stubGlobal("Worker", MockWorker);
    URL.createObjectURL = vi.fn(() => "blob:warmer-cpu-worker");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("generates valid parseable JS with a tight unthrottled loop", () => {
    const source = createCpuWorkerSource();
    expect(() => new Function(source)).not.toThrow();
    expect(source).toContain("while (true)");
    expect(source).toContain("Float64Array");
    expect(source).toContain("Float32Array");
    expect(source).toContain("Math.sin");
    expect(source).toContain("Math.cos");
    expect(source).toContain("Math.sqrt");
    expect(source).toContain("Math.atan2");
    expect(source).toContain("Math.imul");
    expect(source).toContain("self.postMessage");
    expect(source).not.toContain("setTimeout");
  });

  it("spawns, collects telemetry, scales up/down, and terminates workers cleanly", () => {
    const heater = new CpuHeater();
    heater.start(4);

    expect(heater.isRunning()).toBe(true);
    expect(MockWorker.instances).toHaveLength(4);
    expect(heater.getStats().activeWorkers).toBe(4);

    MockWorker.instances[0]!.emitTelemetry(500_000, 500);
    MockWorker.instances[1]!.emitTelemetry(1_000_000, 500);

    let stats = heater.getStats();
    expect(stats.opsPerSec).toBe(3_000_000);
    expect(stats.totalOps).toBe(1_500_000);

    // Scale up to 6
    heater.setThreadCount(6);
    expect(MockWorker.instances).toHaveLength(6);
    expect(heater.getStats().activeWorkers).toBe(6);

    // Scale down to 2
    heater.setThreadCount(2);
    expect(heater.getStats().activeWorkers).toBe(2);
    expect(MockWorker.instances[2]!.terminated).toBe(true);
    expect(MockWorker.instances[5]!.terminated).toBe(true);
    expect(MockWorker.instances[0]!.terminated).toBe(false);

    // Stop terminates remaining workers and revokes Blob URL
    heater.stop();
    expect(heater.isRunning()).toBe(false);
    expect(MockWorker.instances[0]!.terminated).toBe(true);
    expect(MockWorker.instances[1]!.terminated).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:warmer-cpu-worker");

    stats = heater.getStats();
    expect(stats.activeWorkers).toBe(0);
    expect(stats.opsPerSec).toBe(0);
  });

  it("records lastError gracefully without throwing when Worker creation fails", () => {
    vi.stubGlobal(
      "Worker",
      class FailingWorker {
        public constructor() {
          throw new Error("Worker blocked by CSP");
        }
      },
    );

    const heater = new CpuHeater();
    expect(() => heater.start(4)).not.toThrow();
    expect(heater.isRunning()).toBe(false);
    expect(heater.getStats().activeWorkers).toBe(0);
    expect(heater.getStats().lastError).toContain("Worker blocked by CSP");
  });
});

describe("gpuShader", () => {
  it("generates valid WebGL2 (#version 300 es) and WebGL1 fragment shaders", () => {
    const gl2 = buildFragmentShaderSource(512, true);
    expect(gl2.startsWith("#version 300 es\n")).toBe(true);
    expect(gl2).toContain("const int MAX_ITER = 512;");
    expect(gl2).toContain("out vec4 outColor;");
    expect(gl2).toContain("outColor = vec4(color, 1.0);");
    expect(gl2).toContain("inversesqrt");
    expect(gl2).toContain("exp(");
    expect(gl2).toContain("pow(");

    const gl1 = buildFragmentShaderSource(256, false);
    expect(gl1).not.toContain("#version 300 es");
    expect(gl1).toContain("const int MAX_ITER = 256;");
    expect(gl1).toContain("gl_FragColor = vec4(color, 1.0);");

    // Clamps out-of-range iterations safely
    expect(buildFragmentShaderSource(4, true)).toContain("const int MAX_ITER = 32;");
    expect(buildFragmentShaderSource(9999, false)).toContain(
      "const int MAX_ITER = 1024;",
    );
  });

  it("drives multi-pass rendering and recovers from WebGL context loss", () => {
    const scheduledCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        scheduledCallbacks.push(cb);
        return scheduledCallbacks.length;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      MAX_TEXTURE_SIZE: 0x0d33,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      createBuffer: vi.fn(() => ({})),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      deleteBuffer: vi.fn(),
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      getShaderInfoLog: vi.fn(() => ""),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      getProgramInfoLog: vi.fn(() => ""),
      deleteProgram: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      getUniformLocation: vi.fn(() => ({})),
      getParameter: vi.fn(() => 4096),
      viewport: vi.fn(),
      useProgram: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      uniform2f: vi.fn(),
      uniform1f: vi.fn(),
      drawArrays: vi.fn(),
      flush: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
    };

    const canvas = document.createElement("canvas");
    vi.spyOn(canvas, "getContext").mockImplementation(((type: string) => {
      if (type === "webgl2") {
        return mockGl as unknown as WebGL2RenderingContext;
      }
      return null;
    }) as typeof canvas.getContext);

    const heater = new GpuHeater();
    heater.attachCanvas(canvas);
    heater.start({ iterations: 512, resolutionScale: 1.0, passesPerFrame: 2 });

    expect(heater.getStats().active).toBe(true);
    expect(heater.getStats().backend).toBe("webgl2");
    expect(scheduledCallbacks.length).toBeGreaterThan(0);

    // Execute one animation frame -> 2 passes + 2 flushes
    const frameCb = scheduledCallbacks.shift()!;
    frameCb(100);
    expect(mockGl.drawArrays).toHaveBeenCalledTimes(2);
    expect(mockGl.flush).toHaveBeenCalledTimes(2);

    // Update iterations triggers shader recompile
    const prevProgramCount = mockGl.createProgram.mock.calls.length;
    heater.update({ iterations: 256, resolutionScale: 0.5, passesPerFrame: 1 });
    expect(mockGl.createProgram.mock.calls.length).toBe(prevProgramCount + 1);
    expect(heater.getStats().iterations).toBe(256);

    // Context lost & restored recovery
    const lostEvent = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(lostEvent);
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(heater.getStats().contextLostCount).toBe(1);
    expect(heater.getStats().active).toBe(false);

    canvas.dispatchEvent(new Event("webglcontextrestored"));
    expect(heater.getStats().active).toBe(true);

    // Stop renders calm frame
    heater.stop();
    expect(heater.getStats().active).toBe(false);
    expect(mockGl.clear).toHaveBeenCalled();

    heater.destroy();
    vi.unstubAllGlobals();
  });

  it("caps backing canvas edge at 768px and yields briefly on slow frames", () => {
    vi.useFakeTimers();
    const scheduledCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        scheduledCallbacks.push(cb);
        return scheduledCallbacks.length;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    let perfNow = 1000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => perfNow);

    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      MAX_TEXTURE_SIZE: 0x0d33,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      createBuffer: vi.fn(() => ({})),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      deleteBuffer: vi.fn(),
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      getShaderInfoLog: vi.fn(() => ""),
      deleteShader: vi.fn(),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      getProgramInfoLog: vi.fn(() => ""),
      deleteProgram: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      getUniformLocation: vi.fn(() => ({})),
      getParameter: vi.fn(() => 8192),
      viewport: vi.fn(),
      useProgram: vi.fn(),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      uniform2f: vi.fn(),
      uniform1f: vi.fn(),
      drawArrays: vi.fn(() => {
        // Simulate a heavy 60ms software/throttled GPU draw
        perfNow += 60;
      }),
      flush: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
    };

    const canvas = document.createElement("canvas");
    Object.defineProperty(canvas, "clientWidth", { value: 1200, configurable: true });
    Object.defineProperty(canvas, "clientHeight", { value: 900, configurable: true });
    vi.spyOn(canvas, "getContext").mockImplementation(((type: string) =>
      type === "webgl2" ? (mockGl as unknown as WebGL2RenderingContext) : null
    ) as typeof canvas.getContext);

    const heater = new GpuHeater();
    heater.attachCanvas(canvas);
    heater.start({ iterations: 512, resolutionScale: 1.0, passesPerFrame: 1 });

    // Edge capped at 768px preserving 4:3 aspect ratio
    expect(heater.getStats().pixelWidth).toBe(768);
    expect(heater.getStats().pixelHeight).toBe(576);

    // Run slow frame (>= 50ms): should NOT immediately queue next rAF, should yield 8ms
    expect(scheduledCallbacks).toHaveLength(1);
    const frameCb = scheduledCallbacks.shift()!;
    frameCb(perfNow);
    expect(scheduledCallbacks).toHaveLength(0);

    vi.advanceTimersByTime(8);
    expect(scheduledCallbacks).toHaveLength(1);

    // Run another slow frame and stop() during the 8ms yield — must cancel cleanly
    const secondCb = scheduledCallbacks.shift()!;
    secondCb(perfNow);
    expect(scheduledCallbacks).toHaveLength(0);

    heater.stop();
    vi.advanceTimersByTime(20);
    expect(scheduledCallbacks).toHaveLength(0);

    heater.destroy();
    perfSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
});

describe("wakeLock", () => {
  let sentinels: MockWakeLockSentinel[];
  let requestMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sentinels = [];
    requestMock = vi.fn(async () => {
      const sentinel = new MockWakeLockSentinel();
      sentinels.push(sentinel);
      return sentinel;
    });

    Object.defineProperty(navigator, "wakeLock", {
      value: { request: requestMock },
      configurable: true,
    });

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });

    // In jsdom, make video.play reject so native mode is isolated unless overridden
    vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(
      new Error("Autoplay blocked"),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, "wakeLock");
  });

  it("acquires native wake lock, re-acquires on visibilitychange, and releases cleanly", async () => {
    const manager = new WakeLockManager();

    const status = await manager.acquire();
    expect(status.active).toBe(true);
    expect(status.mode).toBe("native");
    expect(status.reacquireCount).toBe(0);
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Simulate OS dropping lock while page becomes hidden, then returning visible
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    sentinels[0]!.triggerSystemRelease();
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.getStatus().active).toBe(true);
    expect(manager.getStatus().reacquireCount).toBe(1);

    // Explicit release must not trigger re-acquisition
    await manager.release();
    await Promise.resolve();

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.getStatus().active).toBe(false);
    expect(manager.getStatus().mode).toBe("inactive");

    manager.destroy();
  });

  it("reports hybrid mode when both native lock and fallback video succeed", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const manager = new WakeLockManager();

    const status = await manager.acquire();
    expect(status.active).toBe(true);
    expect(status.mode).toBe("hybrid");

    await manager.release();
    expect(manager.getStatus().mode).toBe("inactive");
    manager.destroy();
  });
});

describe("warmerController & formatters", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function createMockDeps(getNow: () => number) {
    let cpuRunning = false;
    let cpuWorkers = 0;

    const cpuHeater: CpuHeaterLike = {
      start: vi.fn((threads: number) => {
        cpuRunning = true;
        cpuWorkers = threads;
      }),
      setThreadCount: vi.fn((threads: number) => {
        if (cpuRunning) {
          cpuWorkers = threads;
        }
      }),
      stop: vi.fn(() => {
        cpuRunning = false;
        cpuWorkers = 0;
      }),
      isRunning: () => cpuRunning,
      getStats: (): CpuStats => ({
        activeWorkers: cpuWorkers,
        opsPerSec: cpuRunning ? cpuWorkers * 4_500_000 : 0,
        totalOps: 0,
        lastError: null,
      }),
    };

    let gpuActive = false;
    let gpuOptions: GpuOptions = {
      iterations: 512,
      resolutionScale: 1.0,
      passesPerFrame: 2,
    };

    const gpuHeater: GpuHeaterLike = {
      attachCanvas: vi.fn(),
      start: vi.fn((opts: GpuOptions) => {
        gpuActive = true;
        gpuOptions = { ...opts };
      }),
      update: vi.fn((opts: GpuOptions) => {
        gpuOptions = { ...opts };
      }),
      stop: vi.fn(() => {
        gpuActive = false;
      }),
      destroy: vi.fn(() => {
        gpuActive = false;
      }),
      getStats: (): GpuStats => ({
        active: gpuActive,
        backend: "webgl2",
        fps: gpuActive ? 60 : 0,
        iterations: gpuOptions.iterations,
        passesPerFrame: gpuOptions.passesPerFrame,
        pixelWidth: 1170,
        pixelHeight: 1170,
        contextLostCount: 0,
        lastError: null,
      }),
    };

    let wakeStatus: WakeLockStatus = {
      active: false,
      mode: "inactive",
      reacquireCount: 0,
      lastError: null,
    };
    const wakeListeners = new Set<(status: WakeLockStatus) => void>();

    const wakeLockManager: WakeLockManagerLike = {
      acquire: vi.fn(async () => {
        wakeStatus = {
          active: true,
          mode: "hybrid",
          reacquireCount: 0,
          lastError: null,
        };
        wakeListeners.forEach((cb) => cb(wakeStatus));
        return wakeStatus;
      }),
      release: vi.fn(async () => {
        wakeStatus = {
          active: false,
          mode: "inactive",
          reacquireCount: 0,
          lastError: null,
        };
        wakeListeners.forEach((cb) => cb(wakeStatus));
      }),
      getStatus: () => ({ ...wakeStatus }),
      subscribe: (cb) => {
        wakeListeners.add(cb);
        return () => wakeListeners.delete(cb);
      },
      destroy: vi.fn(() => {
        wakeListeners.clear();
      }),
    };

    return {
      cpuHeater,
      gpuHeater,
      wakeLockManager,
      detectedCores: 6,
      now: getNow,
    };
  }

  it("formats elapsed durations including > 99 hours cleanly", () => {
    expect(formatElapsed(0)).toBe("00:00:00");
    expect(formatElapsed(-5000)).toBe("00:00:00");
    expect(formatElapsed((4 * 60 + 19) * 1000)).toBe("00:04:19");
    expect(formatElapsed((125 * 3600 + 30 * 60 + 5) * 1000)).toBe("125:30:05");
  });

  it("formats operations per second across K/s, M/s, and G/s ranges", () => {
    expect(formatOpsPerSec(0)).toBe("0");
    expect(formatOpsPerSec(-10)).toBe("0");
    expect(formatOpsPerSec(420_000)).toBe("420 K/s");
    expect(formatOpsPerSec(18_400_000)).toBe("18.4 M/s");
    expect(formatOpsPerSec(1_250_000_000)).toBe("1.25 G/s");
  });

  it("manages start/stop/toggle lifecycle and live preset switching while running", async () => {
    let clock = 1_000_000;
    const deps = createMockDeps(() => clock);
    const controller = new WarmerController(deps);

    expect(controller.getState().running).toBe(false);
    expect(controller.getState().config.preset).toBe("max");
    expect(controller.getState().config.cpuThreads).toBe(9);

    await controller.toggle();
    expect(controller.getState().running).toBe(true);
    expect(deps.cpuHeater.start).toHaveBeenCalledWith(9);
    expect(deps.gpuHeater.start).toHaveBeenCalledWith({
      iterations: 512,
      resolutionScale: 1.0,
      passesPerFrame: 2,
    });
    expect(deps.wakeLockManager.acquire).toHaveBeenCalledTimes(1);

    // Live preset switch while running updates CPU and GPU immediately
    controller.setPreset("warm");
    expect(controller.getState().config.preset).toBe("warm");
    expect(deps.cpuHeater.setThreadCount).toHaveBeenCalledWith(5);
    expect(deps.gpuHeater.update).toHaveBeenCalledWith({
      iterations: 256,
      resolutionScale: 0.75,
      passesPerFrame: 1,
    });

    // Live updateConfig toggling GPU off/on
    controller.updateConfig({ gpuEnabled: false });
    expect(deps.gpuHeater.stop).toHaveBeenCalledTimes(1);
    controller.updateConfig({ gpuEnabled: true, cpuThreads: 12 });
    expect(deps.gpuHeater.start).toHaveBeenCalledTimes(2);
    expect(deps.cpuHeater.setThreadCount).toHaveBeenCalledWith(12);

    // Toggle stops everything
    await controller.toggle();
    expect(controller.getState().running).toBe(false);
    expect(deps.cpuHeater.stop).toHaveBeenCalledTimes(1);
    expect(deps.wakeLockManager.release).toHaveBeenCalledTimes(1);

    controller.destroy();
  });

  it("runs indefinitely with advancing elapsed time and NO auto-shutoff", async () => {
    let clock = 5_000;
    const deps = createMockDeps(() => clock);
    const controller = new WarmerController(deps);

    await controller.start();

    // Advance 12 hours in simulated time — must never auto-stop
    const twelveHoursMs = 12 * 60 * 60 * 1000;
    clock += twelveHoursMs;
    vi.advanceTimersByTime(1000);

    const stateAfter12h = controller.getState();
    expect(stateAfter12h.running).toBe(true);
    expect(stateAfter12h.elapsedMs).toBe(twelveHoursMs);
    expect(formatElapsed(stateAfter12h.elapsedMs)).toBe("12:00:00");
    expect(deps.cpuHeater.stop).not.toHaveBeenCalled();
    expect(deps.gpuHeater.stop).not.toHaveBeenCalled();
    expect(deps.wakeLockManager.release).not.toHaveBeenCalled();

    // Advance past 100 hours — still running with zero auto-shutoff
    const extraHundredHoursMs = 100 * 60 * 60 * 1000;
    clock += extraHundredHoursMs;
    vi.advanceTimersByTime(1000);

    const stateAfter112h = controller.getState();
    expect(stateAfter112h.running).toBe(true);
    expect(formatElapsed(stateAfter112h.elapsedMs)).toBe("112:00:00");

    await controller.stop();
    expect(controller.getState().running).toBe(false);
    controller.destroy();
  });
});
