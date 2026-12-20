import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CpuHeater, createCpuWorkerSource, type CpuStats } from "./cpuWorkers";
import { detectDeviceProfile } from "./deviceProfile";
import {
  GpuHeater,
  buildFragmentShaderSource,
  type GpuOptions,
  type GpuStats,
} from "./gpuShader";
import {
  DEFAULT_PRESET,
  PRESETS,
  TIMER_OPTIONS,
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

describe("deviceProfile", () => {
  it("classifies iPhone 15 Pro Max (including Safari 4-core cap and landscape normalization)", () => {
    const profile = detectDeviceProfile({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      platform: "iPhone",
      maxTouchPoints: 5,
      screenWidth: 430,
      screenHeight: 932,
      dpr: 3,
      hardwareConcurrency: 4,
      gpuRenderer: "Apple GPU",
    });

    expect(profile.deviceClass).toBe("iphone-pro-max");
    expect(profile.label).toBe("iPhone 15 Pro Max class (430×932 @3×)");
    expect(profile.shortLabel).toBe("iPhone Pro Max");
    expect(profile.isIOS).toBe(true);
    expect(profile.reportedCores).toBe(4);
    expect(profile.estimatedCores).toBe(6);
    expect(profile.isSoftwareGpu).toBe(false);

    // Landscape orientation produces the exact same classification
    const landscape = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)",
      screenWidth: 932,
      screenHeight: 430,
      dpr: 3,
      hardwareConcurrency: 4,
    });
    expect(landscape.deviceClass).toBe("iphone-pro-max");
  });

  it("classifies iPhone 16 Pro Max, older iPhone, Desktop, and Software GPU", () => {
    const iphone16 = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
      screenWidth: 440,
      screenHeight: 956,
      dpr: 3,
      hardwareConcurrency: 4,
      gpuRenderer: "Apple GPU",
    });
    expect(iphone16.deviceClass).toBe("iphone-16-pro-max");
    expect(iphone16.estimatedCores).toBe(6);
    expect(iphone16.shortLabel).toBe("iPhone 16 PM");

    const olderIphone = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X)",
      screenWidth: 375,
      screenHeight: 667,
      dpr: 2,
      hardwareConcurrency: 2,
    });
    expect(olderIphone.deviceClass).toBe("iphone");
    expect(olderIphone.estimatedCores).toBe(4);

    const desktop = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0",
      platform: "Linux x86_64",
      maxTouchPoints: 0,
      screenWidth: 1920,
      screenHeight: 1080,
      dpr: 1,
      hardwareConcurrency: 12,
      gpuRenderer: "ANGLE (NVIDIA GeForce RTX 4090)",
    });
    expect(desktop.deviceClass).toBe("desktop");
    expect(desktop.estimatedCores).toBe(12);
    expect(desktop.isIOS).toBe(false);

    const software = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/130.0.0.0",
      screenWidth: 1280,
      screenHeight: 720,
      dpr: 1,
      hardwareConcurrency: 8,
      gpuRenderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))",
    });
    expect(software.deviceClass).toBe("software-gpu");
    expect(software.isSoftwareGpu).toBe(true);
    expect(software.label).toBe("Software WebGL");
    expect(software.shortLabel).toBe("Software GPU");
    expect(software.estimatedCores).toBe(8);
  });
});

describe("presets", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exports presets in exact order with DEFAULT_PRESET set to max and TIMER_OPTIONS", () => {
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

    expect(TIMER_OPTIONS[0]).toEqual({
      id: "nonstop",
      label: "∞",
      durationMs: null,
    });
    expect(TIMER_OPTIONS.map((t) => t.id)).toEqual([
      "nonstop",
      "5m",
      "10m",
      "15m",
      "30m",
      "60m",
    ]);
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
      autoTune: true,
    });

    expect(buildConfigForPreset("toasty", 2).cpuThreads).toBe(6);
    expect(buildConfigForPreset("warm", 2).cpuThreads).toBe(4);
    expect(buildConfigForPreset("gentle", 1).cpuThreads).toBe(2);
  });

  it("tunes starting config per DeviceProfile (iPhone 15 Pro Max vs Software GPU)", () => {
    const iphone15Pm = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)",
      screenWidth: 430,
      screenHeight: 932,
      dpr: 3,
      hardwareConcurrency: 4,
      gpuRenderer: "Apple GPU",
    });

    const maxOnIphone = buildConfigForPreset("max", 4, iphone15Pm);
    expect(maxOnIphone.cpuThreads).toBeGreaterThanOrEqual(8);
    expect(maxOnIphone.gpuIterations).toBe(512);
    expect(maxOnIphone.gpuResolutionScale).toBe(1.0);
    expect(maxOnIphone.gpuPassesPerFrame).toBe(2);
    expect(maxOnIphone.autoTune).toBe(true);

    const softwareProfile = detectDeviceProfile({
      userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
      hardwareConcurrency: 8,
      gpuRenderer: "Google SwiftShader",
    });

    const maxOnSw = buildConfigForPreset("max", 8, softwareProfile);
    expect(maxOnSw.cpuThreads).toBe(12);
    expect(maxOnSw.gpuIterations).toBe(256);
    expect(maxOnSw.gpuResolutionScale).toBe(0.75);
    expect(maxOnSw.gpuPassesPerFrame).toBe(1);

    const toastyOnSw = buildConfigForPreset("toasty", 8, softwareProfile);
    expect(toastyOnSw.gpuIterations).toBe(192);
    expect(toastyOnSw.gpuResolutionScale).toBe(0.5);
    expect(toastyOnSw.gpuPassesPerFrame).toBe(1);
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

  it("drives multi-pass rendering, reports renderer, and recovers from WebGL context loss", () => {
    const scheduledCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        scheduledCallbacks.push(cb);
        return scheduledCallbacks.length;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    const UNMASKED_RENDERER = 0x9246;
    const mockGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      MAX_TEXTURE_SIZE: 0x0d33,
      RENDERER: 0x1f01,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      getExtension: vi.fn((name: string) =>
        name === "WEBGL_debug_renderer_info"
          ? { UNMASKED_RENDERER_WEBGL: UNMASKED_RENDERER }
          : null,
      ),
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
      getParameter: vi.fn((param: number) => {
        if (param === UNMASKED_RENDERER) {
          return "Apple GPU";
        }
        return 4096;
      }),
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
    expect(heater.getStats().renderer).toBe("Apple GPU");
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

    // Stop renders calm frame and resets lastFrameTimeMs
    heater.stop();
    expect(heater.getStats().active).toBe(false);
    expect(heater.getStats().lastFrameTimeMs).toBe(0);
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

    // Run slow frame (>= 50ms): records lastFrameTimeMs and yields 8ms before next rAF
    expect(scheduledCallbacks).toHaveLength(1);
    const frameCb = scheduledCallbacks.shift()!;
    frameCb(perfNow);
    expect(heater.getStats().lastFrameTimeMs).toBe(60);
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

  function createMockDeps(
    getNow: () => number,
    initialGpu?: Partial<{
      fps: number;
      lastFrameTimeMs: number;
      contextLostCount: number;
      renderer: string | null;
    }>,
  ) {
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
    const gpuTelemetry = {
      fps: initialGpu?.fps ?? 30,
      lastFrameTimeMs: initialGpu?.lastFrameTimeMs ?? 30,
      contextLostCount: initialGpu?.contextLostCount ?? 0,
      renderer: initialGpu?.renderer ?? "Apple GPU",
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
        renderer: gpuTelemetry.renderer,
        fps: gpuActive ? gpuTelemetry.fps : 0,
        lastFrameTimeMs: gpuActive ? gpuTelemetry.lastFrameTimeMs : 0,
        iterations: gpuOptions.iterations,
        passesPerFrame: gpuOptions.passesPerFrame,
        pixelWidth: 768,
        pixelHeight: 768,
        contextLostCount: gpuTelemetry.contextLostCount,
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
      gpuTelemetry,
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
    expect(controller.getState().timerDurationMs).toBeNull();
    expect(controller.getState().remainingMs).toBeNull();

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

    // Live updateConfig toggling GPU off/on switches autoTune to manual
    controller.updateConfig({ gpuEnabled: false });
    expect(deps.gpuHeater.stop).toHaveBeenCalledTimes(1);
    expect(controller.getState().config.autoTune).toBe(false);
    expect(controller.getState().autoTuneStatus).toBe("manual");

    controller.updateConfig({ gpuEnabled: true, cpuThreads: 12 });
    expect(deps.gpuHeater.start).toHaveBeenCalledTimes(2);
    expect(deps.cpuHeater.setThreadCount).toHaveBeenCalledWith(12);

    // Toggle stops everything with manual stop reason
    await controller.toggle();
    expect(controller.getState().running).toBe(false);
    expect(controller.getState().lastStopReason).toBe("manual");
    expect(deps.cpuHeater.stop).toHaveBeenCalledTimes(1);
    expect(deps.wakeLockManager.release).toHaveBeenCalledTimes(1);

    controller.destroy();
  });

  it("runs indefinitely when timerDurationMs is null (default) with NO auto-shutoff", async () => {
    let clock = 5_000;
    const deps = createMockDeps(() => clock);
    const controller = new WarmerController(deps);

    expect(controller.getState().timerDurationMs).toBeNull();
    await controller.start();

    // Advance 12 hours in simulated time — must never auto-stop
    const twelveHoursMs = 12 * 60 * 60 * 1000;
    clock += twelveHoursMs;
    vi.advanceTimersByTime(1000);

    const stateAfter12h = controller.getState();
    expect(stateAfter12h.running).toBe(true);
    expect(stateAfter12h.elapsedMs).toBe(twelveHoursMs);
    expect(stateAfter12h.remainingMs).toBeNull();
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

  it("supports optional finite timer duration, counts down, auto-stops cleanly, and cancels when switched to null", async () => {
    let clock = 10_000;
    const deps = createMockDeps(() => clock);
    const controller = new WarmerController(deps);

    const fiveMinMs = 5 * 60 * 1000;
    controller.setTimerDuration(fiveMinMs);
    expect(controller.getState().timerDurationMs).toBe(fiveMinMs);
    expect(controller.getState().remainingMs).toBe(fiveMinMs);

    // Changing preset preserves selected timer duration
    controller.setPreset("toasty");
    expect(controller.getState().timerDurationMs).toBe(fiveMinMs);

    await controller.start();

    // Advance 2 minutes -> 3 minutes remaining
    clock += 2 * 60 * 1000;
    vi.advanceTimersByTime(250);
    expect(controller.getState().running).toBe(true);
    expect(controller.getState().remainingMs).toBe(3 * 60 * 1000);

    // Advance past 5 minutes -> auto-stops cleanly with lastStopReason === "timer"
    clock += 3 * 60 * 1000;
    vi.advanceTimersByTime(250);
    await Promise.resolve();

    expect(controller.getState().running).toBe(false);
    expect(controller.getState().lastStopReason).toBe("timer");
    expect(deps.cpuHeater.stop).toHaveBeenCalledTimes(1);
    expect(deps.gpuHeater.stop).toHaveBeenCalledTimes(1);
    expect(deps.wakeLockManager.release).toHaveBeenCalledTimes(1);

    // Restart and switch timer back to null (non-stop) while running
    await controller.start();
    expect(controller.getState().lastStopReason).toBeNull();

    controller.setTimerDuration(null);
    expect(controller.getState().timerDurationMs).toBeNull();
    expect(controller.getState().remainingMs).toBeNull();

    // Advance well past 5 minutes — must keep running indefinitely!
    clock += 20 * 60 * 1000;
    vi.advanceTimersByTime(500);
    expect(controller.getState().running).toBe(true);
    expect(controller.getState().lastStopReason).toBeNull();

    controller.destroy();
  });

  it("auto-tuner ramps UP with headroom, backs OFF when overloaded or on context loss, and yields to manual edits", async () => {
    let clock = 50_000;
    const deps = createMockDeps(() => clock, {
      fps: 55,
      lastFrameTimeMs: 12,
      renderer: "Apple GPU",
    });
    const controller = new WarmerController(deps);

    // Start on Warm (256 iter, 0.75 scale, 1 pass; ceiling: 384 iter, 1.0 scale, 2 passes)
    controller.setPreset("warm");
    await controller.start();
    expect(controller.getState().autoTuneStatus).toBe("calibrating");

    // Step 1 after 1500ms warmup: ramps resolutionScale 0.75 -> 1.0
    clock += 1600;
    vi.advanceTimersByTime(250);
    expect(controller.getState().autoTuneStatus).toBe("ramping");
    expect(controller.getState().config.gpuResolutionScale).toBe(1.0);
    expect(deps.gpuHeater.update).toHaveBeenLastCalledWith({
      iterations: 256,
      resolutionScale: 1.0,
      passesPerFrame: 1,
    });

    // Step 2 after 2500ms cadence: ramps iterations 256 -> 320
    clock += 2600;
    vi.advanceTimersByTime(250);
    expect(controller.getState().autoTuneStatus).toBe("ramping");
    expect(controller.getState().config.gpuIterations).toBe(320);

    // Simulate overload (fps: 4, lastFrameTimeMs: 180) -> backs off iterations 320 -> 256
    deps.gpuTelemetry.fps = 4;
    deps.gpuTelemetry.lastFrameTimeMs = 180;
    clock += 2600;
    vi.advanceTimersByTime(250);
    expect(controller.getState().autoTuneStatus).toBe("backoff");
    expect(controller.getState().config.gpuIterations).toBe(256);

    // Simulate WebGL context loss -> immediate backoff even before 2500ms cadence
    deps.gpuTelemetry.contextLostCount += 1;
    clock += 250;
    vi.advanceTimersByTime(250);
    expect(controller.getState().autoTuneStatus).toBe("backoff");
    expect(controller.getState().config.gpuIterations).toBe(192);

    // User edits a slider via updateConfig -> switches cleanly to manual mode
    controller.updateConfig({ gpuIterations: 384 });
    expect(controller.getState().config.autoTune).toBe(false);
    expect(controller.getState().autoTuneStatus).toBe("manual");

    // Even under overload, manual mode does not modify user's slider value
    clock += 3000;
    vi.advanceTimersByTime(250);
    expect(controller.getState().config.gpuIterations).toBe(384);
    expect(controller.getState().autoTuneStatus).toBe("manual");

    controller.destroy();
  });

  it("refreshes device profile and starting config on attachCanvas when Software GPU is detected", () => {
    let clock = 1_000;
    const deps = createMockDeps(() => clock, {
      renderer: null,
    });

    const controller = new WarmerController({
      cpuHeater: deps.cpuHeater,
      gpuHeater: deps.gpuHeater,
      wakeLockManager: deps.wakeLockManager,
      now: deps.now,
      deviceOverrides: {
        userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
        hardwareConcurrency: 8,
      },
    });

    expect(controller.getState().device.deviceClass).toBe("desktop");
    expect(controller.getState().config.gpuIterations).toBe(512);

    // Simulate attachCanvas revealing SwiftShader renderer
    deps.gpuTelemetry.renderer = "Google SwiftShader";
    controller.attachCanvas(document.createElement("canvas"));

    expect(controller.getState().device.deviceClass).toBe("software-gpu");
    expect(controller.getState().config.gpuIterations).toBe(256);
    expect(controller.getState().config.gpuResolutionScale).toBe(0.75);
    expect(controller.getState().config.gpuPassesPerFrame).toBe(1);

    controller.destroy();
  });
});
