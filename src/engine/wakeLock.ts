export type WakeLockMode =
  | "native"
  | "video-fallback"
  | "hybrid"
  | "inactive"
  | "unsupported";

export interface WakeLockStatus {
  active: boolean;
  mode: WakeLockMode;
  reacquireCount: number;
  lastError: string | null;
}

interface WakeLockSentinelLike extends EventTarget {
  readonly released?: boolean;
  release(): Promise<void>;
}

interface NavigatorWakeLockLike {
  request(type: "screen"): Promise<WakeLockSentinelLike>;
}


/**
 * Minimal valid silent MP4 container (ftyp + moov + mdat) used as a last-resort
 * looping video source when canvas.captureStream is unavailable.
 */
const SILENT_MP4_DATA_URI =
  "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAu1tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE0OCByMjc5NSBhYWE5YWExIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlyaWdodCAyMDAzLTIwMTcgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfY3JmPTI1LjAwIG1idHJlZT0xIHJhdGV0b2w9MS4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAB6ZQ==";

export class WakeLockManager {
  private desired = false;
  private destroyed = false;
  private nativeSentinel: WakeLockSentinelLike | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private videoActive = false;
  private fallbackStream: MediaStream | null = null;
  private fallbackTickId: ReturnType<typeof setInterval> | null = null;
  private reacquireCount = 0;
  private lastError: string | null = null;
  private listeners = new Set<(status: WakeLockStatus) => void>();
  private visibilityListenerAttached = false;

  private readonly handleSentinelRelease = (): void => {
    const sentinel = this.nativeSentinel;
    if (sentinel) {
      sentinel.removeEventListener("release", this.handleSentinelRelease);
      this.nativeSentinel = null;
    }

    this.notify();

    if (
      this.desired &&
      !this.destroyed &&
      typeof document !== "undefined" &&
      document.visibilityState === "visible"
    ) {
      void this.reacquireNative();
    }
  };

  private readonly handleVisibilityChange = (): void => {
    if (
      !this.desired ||
      this.destroyed ||
      typeof document === "undefined" ||
      document.visibilityState !== "visible"
    ) {
      return;
    }

    if (!this.nativeSentinel) {
      void this.reacquireNative();
    }
    if (this.videoEl && this.videoEl.paused) {
      void this.playFallbackVideo();
    }
  };

  public async acquire(): Promise<WakeLockStatus> {
    if (this.destroyed) {
      return this.getStatus();
    }

    this.desired = true;
    this.lastError = null;
    this.attachVisibilityListener();

    // Trigger both native Wake Lock and fallback video immediately so playback
    // stays within the initiating user gesture call stack on iOS Safari.
    const nativePromise = this.requestNativeWakeLock();
    const fallbackPromise = this.startFallbackVideo();

    await Promise.all([nativePromise, fallbackPromise]);

    // If release() or destroy() was called while acquire() was in flight, clean up.
    if (!this.desired || this.destroyed) {
      await this.cleanupAll();
      return this.getStatus();
    }

    this.notify();
    return this.getStatus();
  }

  public async release(): Promise<void> {
    this.desired = false;
    await this.cleanupAll();
    this.notify();
  }

  public getStatus(): WakeLockStatus {
    const nativeActive = this.nativeSentinel !== null;
    const videoActive = this.videoActive;

    let mode: WakeLockMode;
    let active: boolean;

    if (!this.desired) {
      mode = "inactive";
      active = false;
    } else if (nativeActive && videoActive) {
      mode = "hybrid";
      active = true;
    } else if (nativeActive) {
      mode = "native";
      active = true;
    } else if (videoActive) {
      mode = "video-fallback";
      active = true;
    } else {
      mode = "unsupported";
      active = false;
    }

    return {
      active,
      mode,
      reacquireCount: this.reacquireCount,
      lastError: this.lastError,
    };
  }

  public subscribe(cb: (status: WakeLockStatus) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  public destroy(): void {
    this.destroyed = true;
    this.desired = false;
    this.detachVisibilityListener();
    void this.cleanupAll();
    this.listeners.clear();
  }

  private getNativeWakeLockApi(): NavigatorWakeLockLike | null {
    if (typeof navigator === "undefined") {
      return null;
    }
    const candidate = (navigator as unknown as { wakeLock?: NavigatorWakeLockLike })
      .wakeLock;
    if (candidate && typeof candidate.request === "function") {
      return candidate;
    }
    return null;
  }

  private async requestNativeWakeLock(): Promise<boolean> {
    if (this.nativeSentinel) {
      return true;
    }

    const api = this.getNativeWakeLockApi();
    if (!api) {
      return false;
    }

    try {
      const sentinel = await api.request("screen");
      if (!this.desired || this.destroyed) {
        try {
          await sentinel.release();
        } catch {
          // Ignore release errors during cancellation
        }
        return false;
      }

      this.nativeSentinel = sentinel;
      sentinel.addEventListener("release", this.handleSentinelRelease);
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  private async reacquireNative(): Promise<void> {
    const acquired = await this.requestNativeWakeLock();
    if (acquired) {
      this.reacquireCount += 1;
      this.lastError = null;
      this.notify();
    }
  }

  private async startFallbackVideo(): Promise<boolean> {
    if (typeof document === "undefined") {
      return false;
    }

    if (!this.videoEl) {
      try {
        const video = document.createElement("video");
        video.muted = true;
        video.loop = true;
        video.playsInline = true;
        video.width = 1;
        video.height = 1;
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.setAttribute("webkit-playsinline", "");
        video.setAttribute("aria-hidden", "true");
        video.style.position = "fixed";
        video.style.top = "0";
        video.style.left = "0";
        video.style.width = "1px";
        video.style.height = "1px";
        video.style.opacity = "0.001";
        video.style.pointerEvents = "none";

        const streamAttached = this.attachCanvasStream(video);
        if (!streamAttached) {
          video.src = SILENT_MP4_DATA_URI;
        }

        if (document.body) {
          document.body.appendChild(video);
        }
        this.videoEl = video;
      } catch {
        this.videoActive = false;
        return false;
      }
    }

    return this.playFallbackVideo();
  }

  private attachCanvasStream(video: HTMLVideoElement): boolean {
    if (typeof document === "undefined") {
      return false;
    }
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 2;
      canvas.height = 2;
      if (typeof canvas.captureStream !== "function") {
        return false;
      }
      const ctx = canvas.getContext("2d");
      let toggle = false;
      const drawFrame = (): void => {
        if (!ctx) {
          return;
        }
        ctx.fillStyle = toggle ? "#010101" : "#000000";
        ctx.fillRect(0, 0, 2, 2);
        toggle = !toggle;
      };
      drawFrame();

      const stream = canvas.captureStream(1);
      this.fallbackStream = stream;
      this.fallbackTickId = setInterval(drawFrame, 1000);
      video.srcObject = stream;
      return true;
    } catch {
      return false;
    }
  }

  private async playFallbackVideo(): Promise<boolean> {
    if (!this.videoEl) {
      this.videoActive = false;
      return false;
    }

    try {
      const playFn = this.videoEl.play;
      if (typeof playFn !== "function") {
        this.videoActive = false;
        return false;
      }
      const playResult = playFn.call(this.videoEl);
      if (playResult && typeof playResult.then === "function") {
        await playResult;
        this.videoActive = this.desired && !this.destroyed;
        return this.videoActive;
      }
      this.videoActive = false;
      return false;
    } catch {
      this.videoActive = false;
      return false;
    }
  }

  private async cleanupAll(): Promise<void> {
    if (this.nativeSentinel) {
      const sentinel = this.nativeSentinel;
      this.nativeSentinel = null;
      sentinel.removeEventListener("release", this.handleSentinelRelease);
      try {
        await sentinel.release();
      } catch {
        // Ignore release errors
      }
    }

    if (this.fallbackTickId !== null) {
      clearInterval(this.fallbackTickId);
      this.fallbackTickId = null;
    }

    if (this.fallbackStream) {
      try {
        for (const track of this.fallbackStream.getTracks()) {
          track.stop();
        }
      } catch {
        // Ignore track stop errors
      }
      this.fallbackStream = null;
    }

    if (this.videoEl) {
      try {
        this.videoEl.pause();
      } catch {
        // Ignore pause errors in jsdom/headless
      }
      try {
        this.videoEl.srcObject = null;
        this.videoEl.removeAttribute("src");
        this.videoEl.remove();
      } catch {
        // Ignore DOM cleanup errors
      }
      this.videoEl = null;
    }

    this.videoActive = false;
  }

  private attachVisibilityListener(): void {
    if (this.visibilityListenerAttached || typeof document === "undefined") {
      return;
    }
    document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.visibilityListenerAttached = true;
  }

  private detachVisibilityListener(): void {
    if (!this.visibilityListenerAttached || typeof document === "undefined") {
      return;
    }
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.visibilityListenerAttached = false;
  }

  private notify(): void {
    const snapshot = this.getStatus();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}
