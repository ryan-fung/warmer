import { PRESETS, type PresetDefinition, type PresetId } from "../engine/presets";
import {
  WarmerController,
  formatElapsed,
  formatOpsPerSec,
  type WarmerState,
} from "../engine/warmerController";

function getPresetDefinition(id: PresetId): PresetDefinition | undefined {
  return PRESETS.find((preset) => preset.id === id);
}

function formatGpuBackend(backend: WarmerState["gpu"]["backend"]): string {
  switch (backend) {
    case "webgl2":
      return "WebGL2";
    case "webgl1":
      return "WebGL1";
    case "unavailable":
      return "Unavailable";
  }
}

function formatScale(scale: number): string {
  return `${scale.toFixed(2).replace(/0$/, "")}×`;
}

function formatCpuStat(state: WarmerState): string {
  if (state.running) {
    const count = state.cpu.activeWorkers;
    const unit = count === 1 ? "thread" : "threads";
    return `${count} ${unit} · ${formatOpsPerSec(state.cpu.opsPerSec)}`;
  }
  const count = state.config.cpuThreads;
  const unit = count === 1 ? "thread" : "threads";
  return `${count} ${unit} · idle`;
}

function formatGpuStat(state: WarmerState): string {
  if (!state.config.gpuEnabled) {
    return "Disabled";
  }
  if (state.gpu.backend === "unavailable") {
    return "Unavailable";
  }
  const backend = formatGpuBackend(state.gpu.backend);
  if (state.running && state.gpu.active) {
    return `${backend} · ${state.gpu.iterations}×${state.gpu.passesPerFrame} · ${Math.round(state.gpu.fps)} fps`;
  }
  return `${backend} · ${state.config.gpuIterations}×${state.config.gpuPassesPerFrame} · standby`;
}

function formatWakeLockStat(state: WarmerState): string {
  if (state.wakeLock.active) {
    return "Wake Locked";
  }
  if (state.wakeLock.mode === "unsupported") {
    return "Unsupported";
  }
  return "Standby";
}

function formatBatteryStat(state: WarmerState): string {
  if (!state.battery.supported || state.battery.level === null) {
    return "";
  }
  const pct = Math.round(state.battery.level * 100);
  if (state.battery.charging === true) {
    return `${pct}% · Charging`;
  }
  if (state.battery.charging === false) {
    return `${pct}% · Discharging`;
  }
  return `${pct}%`;
}

function syncRangeValue(input: HTMLInputElement, value: number): void {
  const next = String(value);
  if (input.value !== next) {
    input.value = next;
  }
}

function queryRequired<T extends Element>(parent: ParentNode, selector: string): T {
  const el = parent.querySelector<T>(selector);
  if (!el) {
    throw new Error(`Warmer UI missing required element: ${selector}`);
  }
  return el;
}

export function mountWarmerApp(root: HTMLElement, controller: WarmerController): () => void {
  root.innerHTML = `
    <div class="warmer-shell" data-running="false" data-preset="toasty">
      <canvas id="thermal-canvas" aria-hidden="true"></canvas>
      <div class="thermal-vignette" aria-hidden="true"></div>
      <div class="surface-grain" aria-hidden="true"></div>

      <main class="instrument-frame">
        <header class="instrument-header">
          <h1 class="instrument-title">Warmer</h1>
          <div id="header-wakelock" class="header-status" data-active="false" aria-live="polite">
            <span class="status-led" aria-hidden="true"></span>
            <span id="header-wakelock-text">Standby</span>
          </div>
        </header>

        <section class="power-stage" aria-label="Thermal power control">
          <div class="power-bezel">
            <button
              id="power-toggle"
              type="button"
              aria-pressed="false"
              aria-label="Start thermal load"
            >
              <svg
                class="power-glyph"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M12 3v8" />
                <path d="M18.36 6.64a9 9 0 1 1-12.73 0" />
              </svg>
              <span id="power-state-label" class="power-state-label">OFF</span>
              <span id="power-sub-label" class="power-sub-label">TAP TO HEAT</span>
            </button>
          </div>

          <div class="stopwatch-block">
            <p id="elapsed-time" aria-live="off">00:00:00</p>
            <p class="stopwatch-caption">UNLIMITED · NO AUTO-STOP</p>
          </div>
        </section>

        <div class="controls-stack">
          <section class="preset-section" aria-label="Thermal intensity presets">
            <div id="preset-bar" role="group" aria-label="Intensity preset"></div>
            <p id="preset-subtitle" class="preset-subtitle"></p>
          </section>

          <section class="telemetry-section" aria-label="Live thermal telemetry">
            <div class="telemetry-strip">
              <div class="telemetry-cell">
                <span class="telemetry-label">CPU</span>
                <span id="cpu-stat" class="telemetry-value">—</span>
              </div>
              <div class="telemetry-cell">
                <span class="telemetry-label">GPU</span>
                <span id="gpu-stat" class="telemetry-value">—</span>
              </div>
              <div class="telemetry-cell">
                <span class="telemetry-label">Display</span>
                <span id="wakelock-stat" class="telemetry-value">Standby</span>
              </div>
            </div>

            <div id="battery-row" class="telemetry-battery-row" hidden>
              <span class="telemetry-label">Battery</span>
              <span id="battery-stat" class="telemetry-value">—</span>
            </div>

            <p id="engine-notice" class="engine-notice" role="status" hidden></p>
          </section>

          <details id="engine-tuning">
            <summary class="tuning-summary">
              <span class="tuning-summary-title">Engine Tuning</span>
              <span class="tuning-summary-meta">
                <span id="detected-cores-meta">—</span>
                <svg
                  class="tuning-chevron"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.6"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 6l4 4 4-4" />
                </svg>
              </span>
            </summary>

            <div class="tuning-body">
              <div class="tuning-row">
                <div class="tuning-row-head">
                  <label class="tuning-label" for="cpu-threads-input">CPU Threads</label>
                  <span id="cpu-threads-value" class="tuning-readout">—</span>
                </div>
                <input
                  id="cpu-threads-input"
                  class="tuning-slider"
                  type="range"
                  min="1"
                  max="24"
                  step="1"
                />
              </div>

              <div class="tuning-row tuning-row--inline">
                <label class="tuning-label" for="gpu-enabled-input">GPU Shader</label>
                <span class="switch-control">
                  <span id="gpu-enabled-value" class="tuning-readout">ON</span>
                  <input
                    id="gpu-enabled-input"
                    class="switch-input"
                    type="checkbox"
                    checked
                  />
                </span>
              </div>

              <div id="gpu-iterations-row" class="tuning-row">
                <div class="tuning-row-head">
                  <label class="tuning-label" for="gpu-iterations-input">GPU Iterations</label>
                  <span id="gpu-iterations-value" class="tuning-readout">—</span>
                </div>
                <input
                  id="gpu-iterations-input"
                  class="tuning-slider"
                  type="range"
                  min="64"
                  max="768"
                  step="32"
                />
              </div>

              <div id="gpu-scale-row" class="tuning-row">
                <div class="tuning-row-head">
                  <label class="tuning-label" for="gpu-scale-input">GPU Resolution Scale</label>
                  <span id="gpu-scale-value" class="tuning-readout">—</span>
                </div>
                <input
                  id="gpu-scale-input"
                  class="tuning-slider"
                  type="range"
                  min="0.25"
                  max="1"
                  step="0.25"
                />
              </div>

              <div id="gpu-passes-row" class="tuning-row">
                <div class="tuning-row-head">
                  <label class="tuning-label" for="gpu-passes-input">GPU Passes / Frame</label>
                  <span id="gpu-passes-value" class="tuning-readout">—</span>
                </div>
                <input
                  id="gpu-passes-input"
                  class="tuning-slider"
                  type="range"
                  min="1"
                  max="4"
                  step="1"
                />
              </div>
            </div>
          </details>
        </div>

        <footer class="instrument-footer">
          <p class="footer-copy">
            Continuous thermal load — runs until switched off or battery depletes.
          </p>
        </footer>
      </main>
    </div>
  `;

  const shell = queryRequired<HTMLDivElement>(root, ".warmer-shell");
  const canvas = queryRequired<HTMLCanvasElement>(root, "#thermal-canvas");
  const headerWakeLock = queryRequired<HTMLDivElement>(root, "#header-wakelock");
  const headerWakeLockText = queryRequired<HTMLSpanElement>(root, "#header-wakelock-text");
  const powerToggle = queryRequired<HTMLButtonElement>(root, "#power-toggle");
  const powerStateLabel = queryRequired<HTMLSpanElement>(root, "#power-state-label");
  const powerSubLabel = queryRequired<HTMLSpanElement>(root, "#power-sub-label");
  const elapsedTime = queryRequired<HTMLParagraphElement>(root, "#elapsed-time");
  const presetBar = queryRequired<HTMLDivElement>(root, "#preset-bar");
  const presetSubtitle = queryRequired<HTMLParagraphElement>(root, "#preset-subtitle");
  const cpuStat = queryRequired<HTMLSpanElement>(root, "#cpu-stat");
  const gpuStat = queryRequired<HTMLSpanElement>(root, "#gpu-stat");
  const wakeLockStat = queryRequired<HTMLSpanElement>(root, "#wakelock-stat");
  const batteryRow = queryRequired<HTMLDivElement>(root, "#battery-row");
  const batteryStat = queryRequired<HTMLSpanElement>(root, "#battery-stat");
  const engineNotice = queryRequired<HTMLParagraphElement>(root, "#engine-notice");
  const detectedCoresMeta = queryRequired<HTMLSpanElement>(root, "#detected-cores-meta");

  const cpuThreadsInput = queryRequired<HTMLInputElement>(root, "#cpu-threads-input");
  const cpuThreadsValue = queryRequired<HTMLSpanElement>(root, "#cpu-threads-value");
  const gpuEnabledInput = queryRequired<HTMLInputElement>(root, "#gpu-enabled-input");
  const gpuEnabledValue = queryRequired<HTMLSpanElement>(root, "#gpu-enabled-value");
  const gpuIterationsRow = queryRequired<HTMLDivElement>(root, "#gpu-iterations-row");
  const gpuIterationsInput = queryRequired<HTMLInputElement>(root, "#gpu-iterations-input");
  const gpuIterationsValue = queryRequired<HTMLSpanElement>(root, "#gpu-iterations-value");
  const gpuScaleRow = queryRequired<HTMLDivElement>(root, "#gpu-scale-row");
  const gpuScaleInput = queryRequired<HTMLInputElement>(root, "#gpu-scale-input");
  const gpuScaleValue = queryRequired<HTMLSpanElement>(root, "#gpu-scale-value");
  const gpuPassesRow = queryRequired<HTMLDivElement>(root, "#gpu-passes-row");
  const gpuPassesInput = queryRequired<HTMLInputElement>(root, "#gpu-passes-input");
  const gpuPassesValue = queryRequired<HTMLSpanElement>(root, "#gpu-passes-value");

  // Populate segmented preset buttons from PRESETS contract
  const presetButtons = new Map<PresetId, HTMLButtonElement>();
  const presetHandlers: Array<{ button: HTMLButtonElement; handler: () => void }> = [];

  for (const preset of PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = `preset-${preset.id}`;
    btn.className = "preset-btn";
    btn.dataset.presetId = preset.id;
    btn.setAttribute("aria-pressed", "false");
    btn.textContent = preset.label;

    const handler = (): void => {
      controller.setPreset(preset.id);
    };
    btn.addEventListener("click", handler);

    presetBar.appendChild(btn);
    presetButtons.set(preset.id, btn);
    presetHandlers.push({ button: btn, handler });
  }

  // Attach WebGL thermal canvas immediately
  controller.attachCanvas(canvas);

  // Direct synchronous gesture handlers (critical for iOS Safari Wake Lock + silent video)
  const onPowerToggleClick = (): void => {
    void controller.toggle();
  };

  const onCpuThreadsInput = (): void => {
    const parsed = Number.parseInt(cpuThreadsInput.value, 10);
    if (!Number.isNaN(parsed)) {
      controller.updateConfig({ cpuThreads: parsed });
    }
  };

  const onGpuEnabledChange = (): void => {
    controller.updateConfig({ gpuEnabled: gpuEnabledInput.checked });
  };

  const onGpuIterationsInput = (): void => {
    const parsed = Number.parseInt(gpuIterationsInput.value, 10);
    if (!Number.isNaN(parsed)) {
      controller.updateConfig({ gpuIterations: parsed });
    }
  };

  const onGpuScaleInput = (): void => {
    const parsed = Number.parseFloat(gpuScaleInput.value);
    if (!Number.isNaN(parsed)) {
      controller.updateConfig({ gpuResolutionScale: parsed });
    }
  };

  const onGpuPassesInput = (): void => {
    const parsed = Number.parseInt(gpuPassesInput.value, 10);
    if (!Number.isNaN(parsed)) {
      controller.updateConfig({ gpuPassesPerFrame: parsed });
    }
  };

  powerToggle.addEventListener("click", onPowerToggleClick);
  cpuThreadsInput.addEventListener("input", onCpuThreadsInput);
  gpuEnabledInput.addEventListener("change", onGpuEnabledChange);
  gpuIterationsInput.addEventListener("input", onGpuIterationsInput);
  gpuScaleInput.addEventListener("input", onGpuScaleInput);
  gpuPassesInput.addEventListener("input", onGpuPassesInput);

  const render = (state: WarmerState): void => {
    const runningStr = state.running ? "true" : "false";
    if (shell.dataset.running !== runningStr) {
      shell.dataset.running = runningStr;
    }
    if (shell.dataset.preset !== state.config.preset) {
      shell.dataset.preset = state.config.preset;
    }

    // Header wake lock indicator
    const wakeActiveStr = state.wakeLock.active ? "true" : "false";
    if (headerWakeLock.dataset.active !== wakeActiveStr) {
      headerWakeLock.dataset.active = wakeActiveStr;
    }
    const wakeText = formatWakeLockStat(state);
    if (headerWakeLockText.textContent !== wakeText) {
      headerWakeLockText.textContent = wakeText;
    }

    // Power button
    if (powerToggle.getAttribute("aria-pressed") !== runningStr) {
      powerToggle.setAttribute("aria-pressed", runningStr);
      powerToggle.setAttribute(
        "aria-label",
        state.running ? "Stop thermal load" : "Start thermal load",
      );
    }
    const nextStateLabel = state.running ? "ACTIVE" : "OFF";
    if (powerStateLabel.textContent !== nextStateLabel) {
      powerStateLabel.textContent = nextStateLabel;
    }
    const nextSubLabel = state.running ? "TAP TO STOP" : "TAP TO HEAT";
    if (powerSubLabel.textContent !== nextSubLabel) {
      powerSubLabel.textContent = nextSubLabel;
    }

    // Stopwatch
    const formattedElapsed = formatElapsed(state.elapsedMs);
    if (elapsedTime.textContent !== formattedElapsed) {
      elapsedTime.textContent = formattedElapsed;
    }

    // Presets
    for (const [id, button] of presetButtons) {
      const pressed = id === state.config.preset ? "true" : "false";
      if (button.getAttribute("aria-pressed") !== pressed) {
        button.setAttribute("aria-pressed", pressed);
      }
    }
    const activePreset = getPresetDefinition(state.config.preset);
    const nextSubtitle = activePreset ? activePreset.subtitle : "";
    if (presetSubtitle.textContent !== nextSubtitle) {
      presetSubtitle.textContent = nextSubtitle;
    }

    // Telemetry strip
    const nextCpu = formatCpuStat(state);
    if (cpuStat.textContent !== nextCpu) {
      cpuStat.textContent = nextCpu;
    }
    const nextGpu = formatGpuStat(state);
    if (gpuStat.textContent !== nextGpu) {
      gpuStat.textContent = nextGpu;
    }
    if (wakeLockStat.textContent !== wakeText) {
      wakeLockStat.textContent = wakeText;
    }

    // Optional Battery row (hidden on iOS Safari where Battery API is unsupported)
    if (state.battery.supported && state.battery.level !== null) {
      if (batteryRow.hidden) {
        batteryRow.hidden = false;
      }
      const nextBattery = formatBatteryStat(state);
      if (batteryStat.textContent !== nextBattery) {
        batteryStat.textContent = nextBattery;
      }
    } else if (!batteryRow.hidden) {
      batteryRow.hidden = true;
    }

    // Optional engine warning / error notice
    const errorMessage =
      state.cpu.lastError ?? state.gpu.lastError ?? state.wakeLock.lastError ?? null;
    if (errorMessage) {
      if (engineNotice.hidden) {
        engineNotice.hidden = false;
      }
      if (engineNotice.textContent !== errorMessage) {
        engineNotice.textContent = errorMessage;
      }
    } else if (!engineNotice.hidden) {
      engineNotice.hidden = true;
      engineNotice.textContent = "";
    }

    // Tuning controls
    const coresLabel = `${state.detectedCores} ${state.detectedCores === 1 ? "CORE" : "CORES"}`;
    if (detectedCoresMeta.textContent !== coresLabel) {
      detectedCoresMeta.textContent = coresLabel;
    }

    syncRangeValue(cpuThreadsInput, state.config.cpuThreads);
    const nextThreadsText = String(state.config.cpuThreads);
    if (cpuThreadsValue.textContent !== nextThreadsText) {
      cpuThreadsValue.textContent = nextThreadsText;
    }

    if (gpuEnabledInput.checked !== state.config.gpuEnabled) {
      gpuEnabledInput.checked = state.config.gpuEnabled;
    }
    const nextGpuEnabledText = state.config.gpuEnabled ? "ON" : "OFF";
    if (gpuEnabledValue.textContent !== nextGpuEnabledText) {
      gpuEnabledValue.textContent = nextGpuEnabledText;
    }

    const gpuDisabled = !state.config.gpuEnabled;
    const gpuDisabledStr = gpuDisabled ? "true" : "false";

    gpuIterationsInput.disabled = gpuDisabled;
    gpuScaleInput.disabled = gpuDisabled;
    gpuPassesInput.disabled = gpuDisabled;
    if (gpuIterationsRow.dataset.disabled !== gpuDisabledStr) {
      gpuIterationsRow.dataset.disabled = gpuDisabledStr;
      gpuScaleRow.dataset.disabled = gpuDisabledStr;
      gpuPassesRow.dataset.disabled = gpuDisabledStr;
    }

    syncRangeValue(gpuIterationsInput, state.config.gpuIterations);
    const nextIterationsText = String(state.config.gpuIterations);
    if (gpuIterationsValue.textContent !== nextIterationsText) {
      gpuIterationsValue.textContent = nextIterationsText;
    }

    syncRangeValue(gpuScaleInput, state.config.gpuResolutionScale);
    const nextScaleText = formatScale(state.config.gpuResolutionScale);
    if (gpuScaleValue.textContent !== nextScaleText) {
      gpuScaleValue.textContent = nextScaleText;
    }

    syncRangeValue(gpuPassesInput, state.config.gpuPassesPerFrame);
    const nextPassesText = `${state.config.gpuPassesPerFrame}×`;
    if (gpuPassesValue.textContent !== nextPassesText) {
      gpuPassesValue.textContent = nextPassesText;
    }
  };

  const unsubscribe = controller.subscribe(render);
  render(controller.getState());

  return (): void => {
    unsubscribe();
    powerToggle.removeEventListener("click", onPowerToggleClick);
    cpuThreadsInput.removeEventListener("input", onCpuThreadsInput);
    gpuEnabledInput.removeEventListener("change", onGpuEnabledChange);
    gpuIterationsInput.removeEventListener("input", onGpuIterationsInput);
    gpuScaleInput.removeEventListener("input", onGpuScaleInput);
    gpuPassesInput.removeEventListener("input", onGpuPassesInput);
    for (const { button, handler } of presetHandlers) {
      button.removeEventListener("click", handler);
    }
    root.replaceChildren();
  };
}
