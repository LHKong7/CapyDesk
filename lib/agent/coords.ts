/**
 * Screenshot <-> desktop coordinate mapping, shared by CapySpark's desktop tools
 * (which scales screenshots for the model) and the browser overlay (which
 * draws the agent's clicks on the live desktop).
 *
 * Screenshots are scaled to fit within MAX_W × MAX_H. Models see and click in
 * screenshot pixels; tools convert back to real desktop pixels.
 */
export const SCREENSHOT_MAX_WIDTH = 1280;
export const SCREENSHOT_MAX_HEIGHT = 800;

export interface ScreenshotGeometry {
  width: number;
  height: number;
  /** Desktop pixels per screenshot pixel (>= 1). */
  scale: number;
}

export function screenshotGeometry(desktopWidth: number, desktopHeight: number): ScreenshotGeometry {
  const scale = Math.max(
    1,
    desktopWidth / SCREENSHOT_MAX_WIDTH,
    desktopHeight / SCREENSHOT_MAX_HEIGHT,
  );
  return {
    width: Math.round(desktopWidth / scale),
    height: Math.round(desktopHeight / scale),
    scale,
  };
}

/** Convert a point in screenshot pixels to desktop pixels (clamped to the screen). */
export function toDesktopPoint(
  x: number,
  y: number,
  desktopWidth: number,
  desktopHeight: number,
): { x: number; y: number } {
  const { scale } = screenshotGeometry(desktopWidth, desktopHeight);
  return {
    x: Math.min(desktopWidth - 1, Math.max(0, Math.round(x * scale))),
    y: Math.min(desktopHeight - 1, Math.max(0, Math.round(y * scale))),
  };
}

/** Tools whose `x`/`y` (or `from_*`/`to_*`) arguments are screenshot coordinates. */
export const POINTER_TOOLS = new Set(["click", "move_mouse", "scroll", "drag"]);
