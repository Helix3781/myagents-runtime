/**
 * Pure geometry helpers for the screenshot overlay window.
 *
 * All coordinates handed to `cmd_screenshot_crop` are **overlay-window CSS
 * pixels**; Rust converts them to image pixels with `imageWidth / viewportWidth`.
 * Keeping the conversion server-side is what makes multi-monitor DPI setups
 * work without the renderer knowing the current scale factor.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Matches the Rust command shapes (`cmd_screenshot_frame` / `_crop`). */
export interface ScreenshotFrame extends Size {
  path: string;
  /** Same-origin PNG data URL — required for untainted canvas annotation export. */
  dataUrl: string;
}

export interface ScreenshotCropResult extends Size {
  dataUrl: string;
}

/** Selections thinner than this (CSS px, either axis) are treated as a mis-click. */
export const MIN_SELECTION_PX = 4;

function clamp(value: number, min: number, max: number): number {
  // A stray non-finite pointer coordinate must never reach the crop IPC.
  if (!Number.isFinite(value)) return min;
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Freeze a drag anchor + current pointer position into a normalised rect.
 * Both ends are clamped to the viewport so a drag that leaves the window
 * (pointer capture keeps emitting) never produces negative/out-of-bounds
 * geometry for the crop command.
 */
export function normalizeSelection(start: Point, current: Point, viewport: Size): Rect {
  const x1 = clamp(start.x, 0, viewport.width);
  const y1 = clamp(start.y, 0, viewport.height);
  const x2 = clamp(current.x, 0, viewport.width);
  const y2 = clamp(current.y, 0, viewport.height);
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1),
  };
}

export function isUsableSelection(
  rect: Rect | null,
  min = MIN_SELECTION_PX,
): rect is Rect {
  return rect !== null && rect.width >= min && rect.height >= min;
}

/** Integer rect for IPC — Rust receives whole CSS pixels, `>= 1` on both axes. */
export function roundRectForCrop(rect: Rect): Rect {
  const x = Math.max(0, Math.round(rect.x));
  const y = Math.max(0, Math.round(rect.y));
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
    width: Math.max(1, Math.round(rect.width) || 1),
    height: Math.max(1, Math.round(rect.height) || 1),
  };
}

/**
 * Device-pixel ratio between the captured frame and the window viewport.
 * On a 150%-scaled display the frame is e.g. 3840px wide while `innerWidth`
 * is 2560 → 1.5. Used only for the on-screen size readout; the crop command
 * does its own conversion.
 */
export function frameScale(frame: Size, viewport: Size): { x: number; y: number } {
  return {
    x: viewport.width > 0 ? frame.width / viewport.width : 1,
    y: viewport.height > 0 ? frame.height / viewport.height : 1,
  };
}

/** Selection size in **image** pixels — what the user reads as "real" resolution. */
export function toImageSize(rect: Rect, scale: { x: number; y: number }): Size {
  return {
    width: Math.max(0, Math.round(rect.width * scale.x)),
    height: Math.max(0, Math.round(rect.height * scale.y)),
  };
}
