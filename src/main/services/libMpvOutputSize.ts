export interface VideoOutputSize { width: number; height: number }

/** Fit a physical viewport inside both the display and the transport ceiling. */
export function libMpvOutputSize(
  viewport: VideoOutputSize & { deviceScaleFactor: number },
  display: VideoOutputSize,
  cpuReadback = false,
): VideoOutputSize {
  const width = Math.max(16, Math.round(viewport.width * viewport.deviceScaleFactor));
  const height = Math.max(16, Math.round(viewport.height * viewport.deviceScaleFactor));
  const factor = Math.min(1, display.width / width, display.height / height,
    (cpuReadback ? 1920 : 3840) / width, (cpuReadback ? 1080 : 2160) / height);
  return { width: Math.max(16, Math.floor(width * factor)), height: Math.max(16, Math.floor(height * factor)) };
}
