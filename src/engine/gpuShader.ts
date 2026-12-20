export type GpuBackend = "webgl2" | "webgl1" | "unavailable";

export interface GpuOptions {
  iterations: number;
  resolutionScale: number;
  passesPerFrame: number;
}

export interface GpuStats {
  active: boolean;
  backend: GpuBackend;
  renderer: string | null;
  fps: number;
  lastFrameTimeMs: number;
  iterations: number;
  passesPerFrame: number;
  pixelWidth: number;
  pixelHeight: number;
  contextLostCount: number;
  lastError: string | null;
}

const DEFAULT_OPTIONS: GpuOptions = {
  iterations: 512,
  resolutionScale: 1.0,
  passesPerFrame: 2,
};

const MAX_CANVAS_EDGE_PX = 768;
const MIN_CANVAS_EDGE_PX = 64;
const FALLBACK_CSS_EDGE_PX = 390;
const SLOW_FRAME_THRESHOLD_MS = 50;
const SLOW_INTER_FRAME_THRESHOLD_MS = 80;
const RESPONSIVENESS_YIELD_MS = 8;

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

function sanitizeOptions(options: GpuOptions): GpuOptions {
  return {
    iterations: clampInt(options.iterations, 32, 1024),
    resolutionScale: clampFloat(options.resolutionScale, 0.25, 2.0),
    passesPerFrame: clampInt(options.passesPerFrame, 1, 8),
  };
}

function buildVertexShaderSource(webgl2: boolean): string {
  if (webgl2) {
    return `#version 300 es
in vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;
  }
  return `attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;
}

/**
 * Generates a compute-heavy GLSL fragment shader (ES 3.00 for WebGL2, ES 1.00 for WebGL1)
 * with a non-optimizable transcendental domain-warped molten blackbody ember visual.
 */
export function buildFragmentShaderSource(
  iterations: number,
  webgl2: boolean,
): string {
  const maxIter = clampInt(iterations, 32, 1024);

  const header = webgl2
    ? `#version 300 es
precision highp float;
out vec4 outColor;`
    : `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif`;

  const outputStatement = webgl2
    ? "  outColor = vec4(color, 1.0);"
    : "  gl_FragColor = vec4(color, 1.0);";

  return `${header}

uniform vec2 u_resolution;
uniform float u_time;
uniform float u_pass;

const int MAX_ITER = ${maxIter};

void main() {
  vec2 uv = (gl_FragCoord.xy / max(u_resolution, vec2(1.0))) * 2.0 - 1.0;
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = vec2(uv.x * aspect, uv.y);

  float radial = length(p);
  float t = u_time * 0.45 + u_pass * 0.137;

  vec2 q = p * 1.45;
  float acc = 0.0;
  float energy = 0.0;
  float amp = 0.58;
  float freq = 1.35;

  for (int i = 0; i < MAX_ITER; i++) {
    float fi = float(i) + 1.0;
    float angle = 0.47 + 0.031 * sin(t * 0.35 + fi * 0.17);
    float ca = cos(angle);
    float sa = sin(angle);
    mat2 rot = mat2(ca, -sa, sa, ca);

    q = rot * q;
    float waveA = sin(q.x * freq + t + cos(q.y * freq * 0.85 - t * 0.7));
    float waveB = cos(q.y * freq - t * 0.8 + sin(q.x * freq * 0.92 + t * 0.5));

    float distSq = dot(q, q) + 0.25 + abs(waveA * waveB) * 0.35;
    float invLen = inversesqrt(distSq);
    float ridge = exp(-abs(waveA + waveB) * (0.85 + 0.15 * invLen));
    float harmonic = pow(max(0.05, 0.5 + 0.5 * sin(waveA * 2.1 - waveB * 1.7 + fi * 0.11)), 1.65);

    q += vec2(waveA * 0.11, waveB * 0.11) * invLen;
    q = fract(q * 0.5 + 0.5) * 2.0 - 1.0;

    acc += (ridge * harmonic) * amp;
    energy += (invLen * 0.28 + ridge * 0.42) * amp;

    amp *= 0.992;
    freq = 1.15 + 0.65 * sin(fi * 0.09 + t * 0.15);
  }

  float normIter = float(MAX_ITER);
  float field = clamp((acc / (normIter * 0.085)) * 0.85 + (energy / (normIter * 0.22)) * 0.35, 0.0, 1.5);
  float vignette = smoothstep(1.48, 0.12, radial);
  float heat = clamp(field * (0.42 + 0.78 * vignette) + (1.0 - smoothstep(0.0, 0.95, radial)) * 0.38, 0.0, 1.0);

  vec3 emberBg = vec3(0.0706, 0.0667, 0.0627);   // #121110
  vec3 deepCoal = vec3(0.38, 0.09, 0.03);
  vec3 moltenOrange = vec3(1.0, 0.302, 0.0);     // #ff4d00
  vec3 amberCore = vec3(1.0, 0.7176, 0.0118);    // #ffb703

  vec3 color = mix(emberBg, deepCoal, smoothstep(0.05, 0.36, heat));
  color = mix(color, moltenOrange, smoothstep(0.32, 0.72, heat));
  color = mix(color, amberCore, smoothstep(0.68, 0.98, heat));

  float pulse = 0.94 + 0.06 * sin(t * 2.2 + field * 4.0);
  color = clamp(color * pulse, emberBg, vec3(1.0));

${outputStatement}
}
`;
}

type GlContext = WebGL2RenderingContext | WebGLRenderingContext;

export class GpuHeater {
  private canvas: HTMLCanvasElement | null = null;
  private gl: GlContext | null = null;
  private backend: GpuBackend = "unavailable";
  private renderer: string | null = null;
  private program: WebGLProgram | null = null;
  private vertexBuffer: WebGLBuffer | null = null;
  private resolutionLoc: WebGLUniformLocation | null = null;
  private timeLoc: WebGLUniformLocation | null = null;
  private passLoc: WebGLUniformLocation | null = null;
  private positionLoc = -1;

  private options: GpuOptions = { ...DEFAULT_OPTIONS };
  private compiledIterations = 0;

  private running = false;
  private active = false;
  private contextLost = false;
  private contextLostCount = 0;
  private lastError: string | null = null;

  private rafId: number | null = null;
  private yieldTimerId: ReturnType<typeof setTimeout> | null = null;
  private startedAtMs = 0;
  private prevFrameTimestampMs = 0;
  private lastFrameTimeMs = 0;
  private fps = 0;
  private frameCount = 0;
  private lastFpsSampleMs = 0;

  private pixelWidth = 0;
  private pixelHeight = 0;
  private lastClientWidth = 0;
  private lastClientHeight = 0;

  private readonly handleContextLost = (event: Event): void => {
    event.preventDefault();
    this.contextLost = true;
    this.contextLostCount += 1;
    this.active = false;
    this.fps = 0;
    this.lastFrameTimeMs = 0;
    this.cancelFrame();
  };

  private readonly handleContextRestored = (): void => {
    this.contextLost = false;
    this.program = null;
    this.vertexBuffer = null;
    this.compiledIterations = 0;

    if (this.initializeResources()) {
      this.resizeCanvas(true);
      if (this.running) {
        this.active = true;
        this.resetFpsCounters();
        this.scheduleFrame();
      } else {
        this.renderCalmFrame();
      }
    }
  };

  public attachCanvas(canvas: HTMLCanvasElement): void {
    if (this.canvas === canvas) {
      return;
    }

    this.detachCanvasListeners();
    this.releaseGlResources();

    this.canvas = canvas;
    this.canvas.addEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.addEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
      false,
    );

    this.initContext();
    if (this.gl) {
      this.initializeResources();
      this.resizeCanvas(true);
      if (this.running) {
        this.startLoop();
      } else {
        this.renderCalmFrame();
      }
    }
  }

  public start(options: GpuOptions): void {
    this.options = sanitizeOptions(options);
    this.running = true;
    this.lastError = null;

    if (!this.canvas) {
      this.active = false;
      return;
    }

    if (!this.gl) {
      this.initContext();
    }

    if (!this.gl || this.backend === "unavailable") {
      this.active = false;
      return;
    }

    if (this.contextLost) {
      this.active = false;
      return;
    }

    if (!this.program || this.compiledIterations !== this.options.iterations) {
      if (!this.initializeResources()) {
        this.active = false;
        return;
      }
    }

    this.resizeCanvas(true);
    this.startLoop();
  }

  public update(options: GpuOptions): void {
    const next = sanitizeOptions(options);
    const iterationsChanged = next.iterations !== this.options.iterations;
    const scaleChanged = next.resolutionScale !== this.options.resolutionScale;
    this.options = next;

    if (!this.gl || this.contextLost) {
      return;
    }

    if (iterationsChanged) {
      const ok = this.compileProgram(this.options.iterations);
      if (!ok) {
        this.active = false;
        this.cancelFrame();
        return;
      }
    }

    if (scaleChanged) {
      this.resizeCanvas(true);
    }

    if (this.running && !this.active && this.program) {
      this.startLoop();
    }
  }

  public stop(): void {
    this.running = false;
    this.active = false;
    this.fps = 0;
    this.lastFrameTimeMs = 0;
    this.cancelFrame();
    this.renderCalmFrame();
  }

  public destroy(): void {
    this.stop();
    this.releaseGlResources();
    this.detachCanvasListeners();
    this.canvas = null;
    this.gl = null;
    this.backend = "unavailable";
    this.renderer = null;
    this.pixelWidth = 0;
    this.pixelHeight = 0;
  }

  public getStats(): GpuStats {
    return {
      active: this.active,
      backend: this.backend,
      renderer: this.renderer,
      fps: this.active ? Math.round(this.fps) : 0,
      lastFrameTimeMs: this.active ? this.lastFrameTimeMs : 0,
      iterations: this.options.iterations,
      passesPerFrame: this.options.passesPerFrame,
      pixelWidth: this.pixelWidth,
      pixelHeight: this.pixelHeight,
      contextLostCount: this.contextLostCount,
      lastError: this.lastError,
    };
  }

  private initContext(): void {
    if (!this.canvas) {
      this.backend = "unavailable";
      this.gl = null;
      this.renderer = null;
      return;
    }

    const attrs: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    };

    try {
      const gl2 = this.canvas.getContext("webgl2", attrs) as WebGL2RenderingContext | null;
      if (gl2) {
        this.gl = gl2;
        this.backend = "webgl2";
        this.renderer = this.queryRenderer(gl2);
        this.lastError = null;
        return;
      }

      const gl1 = (this.canvas.getContext("webgl", attrs) ||
        this.canvas.getContext("experimental-webgl", attrs)) as WebGLRenderingContext | null;
      if (gl1) {
        this.gl = gl1;
        this.backend = "webgl1";
        this.renderer = this.queryRenderer(gl1);
        this.lastError = null;
        return;
      }

      this.gl = null;
      this.backend = "unavailable";
      this.renderer = null;
      this.lastError = "WebGL is unavailable in this browser";
    } catch (error) {
      this.gl = null;
      this.backend = "unavailable";
      this.renderer = null;
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  private queryRenderer(gl: GlContext): string | null {
    try {
      const ext =
        typeof gl.getExtension === "function"
          ? (gl.getExtension("WEBGL_debug_renderer_info") as {
              UNMASKED_RENDERER_WEBGL?: number;
            } | null)
          : null;
      if (ext && typeof ext.UNMASKED_RENDERER_WEBGL === "number") {
        const unmasked = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
        if (typeof unmasked === "string" && unmasked.trim().length > 0) {
          return unmasked.trim();
        }
      }
      if (typeof gl.RENDERER === "number") {
        const fallback = gl.getParameter(gl.RENDERER);
        if (typeof fallback === "string" && fallback.trim().length > 0) {
          return fallback.trim();
        }
      }
    } catch {
      // Ignore renderer query errors in privacy-restricted contexts
    }
    return null;
  }

  private initializeResources(): boolean {
    if (!this.gl) {
      return false;
    }

    const gl = this.gl;

    if (!this.vertexBuffer) {
      const buffer = gl.createBuffer();
      if (!buffer) {
        this.lastError = "Failed to allocate WebGL vertex buffer";
        return false;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(
        gl.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
        gl.STATIC_DRAW,
      );
      this.vertexBuffer = buffer;
    }

    return this.compileProgram(this.options.iterations);
  }

  private compileProgram(iterations: number): boolean {
    if (!this.gl) {
      return false;
    }

    const gl = this.gl;
    const isWebGL2 = this.backend === "webgl2";
    const vertSrc = buildVertexShaderSource(isWebGL2);
    const fragSrc = buildFragmentShaderSource(iterations, isWebGL2);

    const vertShader = this.compileShader(gl, gl.VERTEX_SHADER, vertSrc);
    if (!vertShader) {
      return false;
    }

    const fragShader = this.compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
    if (!fragShader) {
      gl.deleteShader(vertShader);
      return false;
    }

    const nextProgram = gl.createProgram();
    if (!nextProgram) {
      gl.deleteShader(vertShader);
      gl.deleteShader(fragShader);
      this.lastError = "Failed to create WebGL shader program";
      return false;
    }

    gl.attachShader(nextProgram, vertShader);
    gl.attachShader(nextProgram, fragShader);
    gl.linkProgram(nextProgram);

    gl.deleteShader(vertShader);
    gl.deleteShader(fragShader);

    if (!gl.getProgramParameter(nextProgram, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(nextProgram) || "Unknown WebGL link error";
      gl.deleteProgram(nextProgram);
      this.lastError = `Shader link failed: ${info}`;
      return false;
    }

    if (this.program) {
      gl.deleteProgram(this.program);
    }

    this.program = nextProgram;
    this.compiledIterations = iterations;
    this.positionLoc = gl.getAttribLocation(nextProgram, "a_position");
    this.resolutionLoc = gl.getUniformLocation(nextProgram, "u_resolution");
    this.timeLoc = gl.getUniformLocation(nextProgram, "u_time");
    this.passLoc = gl.getUniformLocation(nextProgram, "u_pass");
    this.lastError = null;
    return true;
  }

  private compileShader(
    gl: GlContext,
    type: number,
    source: string,
  ): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) {
      this.lastError = "Failed to create WebGL shader";
      return null;
    }

    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader) || "Unknown shader compile error";
      gl.deleteShader(shader);
      this.lastError = `Shader compile failed: ${info}`;
      return null;
    }

    return shader;
  }

  private resizeCanvas(force: boolean): void {
    if (!this.canvas || !this.gl) {
      return;
    }

    const clientW = this.canvas.clientWidth;
    const clientH = this.canvas.clientHeight;
    if (!force && clientW === this.lastClientWidth && clientH === this.lastClientHeight) {
      return;
    }
    this.lastClientWidth = clientW;
    this.lastClientHeight = clientH;

    const baseW = clientW > 0 ? clientW : FALLBACK_CSS_EDGE_PX;
    const baseH = clientH > 0 ? clientH : FALLBACK_CSS_EDGE_PX;
    const dpr = Math.min(
      typeof window !== "undefined" && typeof window.devicePixelRatio === "number"
        ? window.devicePixelRatio || 1
        : 1,
      3,
    );

    const maxTexParam = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE);
    const gpuMaxEdge =
      typeof maxTexParam === "number" && maxTexParam > 0
        ? Math.min(MAX_CANVAS_EDGE_PX, maxTexParam)
        : MAX_CANVAS_EDGE_PX;

    let targetW = Math.round(baseW * dpr * this.options.resolutionScale);
    let targetH = Math.round(baseH * dpr * this.options.resolutionScale);

    const longest = Math.max(targetW, targetH);
    if (longest > gpuMaxEdge) {
      const ratio = gpuMaxEdge / longest;
      targetW = Math.round(targetW * ratio);
      targetH = Math.round(targetH * ratio);
    }

    targetW = Math.max(MIN_CANVAS_EDGE_PX, targetW);
    targetH = Math.max(MIN_CANVAS_EDGE_PX, targetH);

    if (this.canvas.width !== targetW) {
      this.canvas.width = targetW;
    }
    if (this.canvas.height !== targetH) {
      this.canvas.height = targetH;
    }

    this.pixelWidth = targetW;
    this.pixelHeight = targetH;
  }

  private startLoop(): void {
    if (!this.gl || !this.program || this.contextLost) {
      this.active = false;
      return;
    }

    this.active = true;
    this.startedAtMs = this.nowMs();
    this.resetFpsCounters();
    this.cancelFrame();
    this.scheduleFrame();
  }

  private scheduleFrame(): void {
    if (!this.running || !this.active || this.contextLost) {
      return;
    }
    if (typeof requestAnimationFrame !== "function") {
      return;
    }
    this.rafId = requestAnimationFrame(this.renderFrame);
  }

  private cancelFrame(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    if (this.yieldTimerId !== null) {
      clearTimeout(this.yieldTimerId);
      this.yieldTimerId = null;
    }
  }

  private readonly renderFrame = (timestamp: number): void => {
    this.rafId = null;
    if (!this.running || !this.active || this.contextLost || !this.gl || !this.program) {
      return;
    }

    const frameStart = this.nowMs();
    const interFrameDelta =
      this.prevFrameTimestampMs > 0 ? frameStart - this.prevFrameTimestampMs : 0;
    this.prevFrameTimestampMs = frameStart;

    const gl = this.gl;
    this.resizeCanvas(false);

    gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    gl.useProgram(this.program);

    if (this.vertexBuffer && this.positionLoc >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
      gl.enableVertexAttribArray(this.positionLoc);
      gl.vertexAttribPointer(this.positionLoc, 2, gl.FLOAT, false, 0, 0);
    }

    const now = Number.isFinite(timestamp) && timestamp > 0 ? timestamp : frameStart;
    const elapsedSec = Math.max(0, (now - this.startedAtMs) / 1000);

    if (this.resolutionLoc !== null) {
      gl.uniform2f(this.resolutionLoc, this.pixelWidth, this.pixelHeight);
    }
    if (this.timeLoc !== null) {
      gl.uniform1f(this.timeLoc, elapsedSec);
    }

    const passes = this.options.passesPerFrame;
    for (let pass = 0; pass < passes; pass++) {
      if (this.passLoc !== null) {
        gl.uniform1f(this.passLoc, pass);
      }
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.flush();
    }

    this.frameCount += 1;
    const fpsElapsed = now - this.lastFpsSampleMs;
    if (fpsElapsed >= 350) {
      this.fps = (this.frameCount / fpsElapsed) * 1000;
      this.frameCount = 0;
      this.lastFpsSampleMs = now;
    }

    const frameDuration = Math.max(0, this.nowMs() - frameStart);
    this.lastFrameTimeMs = Math.round(frameDuration * 10) / 10;

    if (
      frameDuration >= SLOW_FRAME_THRESHOLD_MS ||
      interFrameDelta > SLOW_INTER_FRAME_THRESHOLD_MS
    ) {
      this.yieldTimerId = setTimeout(() => {
        this.yieldTimerId = null;
        this.scheduleFrame();
      }, RESPONSIVENESS_YIELD_MS);
    } else {
      this.scheduleFrame();
    }
  };

  private renderCalmFrame(): void {
    if (!this.gl || this.contextLost) {
      return;
    }
    try {
      this.gl.clearColor(0.0706, 0.0667, 0.0627, 1.0);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    } catch {
      // Ignore clear errors if context is already gone
    }
  }

  private resetFpsCounters(): void {
    this.fps = 0;
    this.frameCount = 0;
    this.prevFrameTimestampMs = 0;
    this.lastFrameTimeMs = 0;
    this.lastFpsSampleMs = this.nowMs();
  }

  private nowMs(): number {
    return typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
  }

  private releaseGlResources(): void {
    if (this.gl && !this.contextLost) {
      try {
        if (this.program) {
          this.gl.deleteProgram(this.program);
        }
        if (this.vertexBuffer) {
          this.gl.deleteBuffer(this.vertexBuffer);
        }
      } catch {
        // Ignore cleanup errors
      }
    }
    this.program = null;
    this.vertexBuffer = null;
    this.resolutionLoc = null;
    this.timeLoc = null;
    this.passLoc = null;
    this.positionLoc = -1;
    this.compiledIterations = 0;
  }

  private detachCanvasListeners(): void {
    if (!this.canvas) {
      return;
    }
    this.canvas.removeEventListener("webglcontextlost", this.handleContextLost, false);
    this.canvas.removeEventListener(
      "webglcontextrestored",
      this.handleContextRestored,
      false,
    );
  }
}
