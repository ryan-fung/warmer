export type DeviceClass =
  | "iphone-16-pro-max"
  | "iphone-pro-max"
  | "iphone-pro"
  | "iphone"
  | "ipad"
  | "android-flagship"
  | "android"
  | "desktop"
  | "software-gpu";

export interface DeviceProfile {
  deviceClass: DeviceClass;
  label: string;
  shortLabel: string;
  isIOS: boolean;
  reportedCores: number;
  estimatedCores: number;
  screenWidth: number;
  screenHeight: number;
  dpr: number;
  gpuRenderer: string | null;
  isSoftwareGpu: boolean;
}

export type DeviceDetectionOverrides = Partial<{
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
  screenWidth: number;
  screenHeight: number;
  dpr: number;
  hardwareConcurrency: number;
  gpuRenderer: string | null;
}>;

const SOFTWARE_GPU_REGEX =
  /swiftshader|llvmpipe|software|mesa offscreen|basic render driver/i;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readReportedCores(override?: number): number {
  const raw =
    override !== undefined
      ? override
      : typeof navigator !== "undefined"
        ? navigator.hardwareConcurrency
        : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 6;
  }
  return clamp(Math.round(raw), 1, 32);
}

function readScreenDimension(
  override: number | undefined,
  axis: "width" | "height",
): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return Math.round(override);
  }
  if (typeof window === "undefined") {
    return 0;
  }
  const fromScreen = axis === "width" ? window.screen?.width : window.screen?.height;
  if (typeof fromScreen === "number" && Number.isFinite(fromScreen) && fromScreen > 0) {
    return Math.round(fromScreen);
  }
  const fromInner = axis === "width" ? window.innerWidth : window.innerHeight;
  if (typeof fromInner === "number" && Number.isFinite(fromInner) && fromInner > 0) {
    return Math.round(fromInner);
  }
  return 0;
}

function readDpr(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.devicePixelRatio === "number" &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
  ) {
    return window.devicePixelRatio;
  }
  return 1;
}

export function detectDeviceProfile(
  overrides?: DeviceDetectionOverrides,
): DeviceProfile {
  const userAgent =
    overrides?.userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent || "" : "");
  const platform =
    overrides?.platform ??
    (typeof navigator !== "undefined" ? navigator.platform || "" : "");
  const maxTouchPoints =
    overrides?.maxTouchPoints ??
    (typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number"
      ? navigator.maxTouchPoints
      : 0);

  const screenWidth = readScreenDimension(overrides?.screenWidth, "width");
  const screenHeight = readScreenDimension(overrides?.screenHeight, "height");
  const dpr = readDpr(overrides?.dpr);
  const reportedCores = readReportedCores(overrides?.hardwareConcurrency);
  const gpuRenderer = overrides?.gpuRenderer ?? null;

  const shortEdge = Math.min(screenWidth, screenHeight);
  const longEdge = Math.max(screenWidth, screenHeight);

  const isIOS =
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (/MacIntel/i.test(platform) && maxTouchPoints > 1);

  const isSoftwareGpu =
    typeof gpuRenderer === "string" && SOFTWARE_GPU_REGEX.test(gpuRenderer);

  const base = {
    isIOS,
    reportedCores,
    screenWidth,
    screenHeight,
    dpr,
    gpuRenderer,
    isSoftwareGpu,
  };

  if (isSoftwareGpu) {
    return {
      ...base,
      deviceClass: "software-gpu",
      label: "Software WebGL",
      shortLabel: "Software GPU",
      estimatedCores: reportedCores,
    };
  }

  const isIPadUa = /iPad/i.test(userAgent);
  const isIPhone =
    isIOS &&
    !isIPadUa &&
    (/iPhone/i.test(userAgent) || (shortEdge > 0 && shortEdge <= 460));

  if (isIPhone) {
    if (shortEdge >= 438 && longEdge >= 950 && dpr >= 3) {
      return {
        ...base,
        deviceClass: "iphone-16-pro-max",
        label: "iPhone 16 Pro Max class (440×956 @3×)",
        shortLabel: "iPhone 16 PM",
        estimatedCores: Math.max(reportedCores, 6),
      };
    }

    if (
      shortEdge >= 425 &&
      shortEdge <= 435 &&
      longEdge >= 925 &&
      longEdge <= 940 &&
      dpr >= 3
    ) {
      return {
        ...base,
        deviceClass: "iphone-pro-max",
        label: "iPhone 15 Pro Max class (430×932 @3×)",
        shortLabel: "iPhone Pro Max",
        estimatedCores: Math.max(reportedCores, 6),
      };
    }

    if (shortEdge >= 390 && dpr >= 3) {
      return {
        ...base,
        deviceClass: "iphone-pro",
        label: `iPhone Pro / Modern (${shortEdge}×${longEdge} @${dpr}×)`,
        shortLabel: "iPhone Pro",
        estimatedCores: Math.max(reportedCores, 6),
      };
    }

    return {
      ...base,
      deviceClass: "iphone",
      label: `iPhone (${shortEdge}×${longEdge} @${dpr}×)`,
      shortLabel: "iPhone",
      estimatedCores: Math.max(reportedCores, 4),
    };
  }

  if (isIOS) {
    return {
      ...base,
      deviceClass: "ipad",
      label: `iPad (${shortEdge}×${longEdge} @${dpr}×)`,
      shortLabel: "iPad",
      estimatedCores: Math.max(reportedCores, 8),
    };
  }

  if (/Android/i.test(userAgent)) {
    const flagship = dpr >= 3 || reportedCores >= 8;
    return {
      ...base,
      deviceClass: flagship ? "android-flagship" : "android",
      label: flagship
        ? `Android Flagship (${reportedCores} cores @${dpr}×)`
        : `Android (${reportedCores} cores @${dpr}×)`,
      shortLabel: flagship ? "Android Flagship" : "Android",
      estimatedCores: Math.max(reportedCores, 6),
    };
  }

  return {
    ...base,
    deviceClass: "desktop",
    label: `Desktop (${reportedCores} logical cores)`,
    shortLabel: "Desktop",
    estimatedCores: reportedCores,
  };
}
