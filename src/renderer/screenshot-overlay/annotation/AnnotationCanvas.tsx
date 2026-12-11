/**
 * Screenshot annotation Canvas drawing engine — 1:1 port of the WorkBuddy
 * desktop screenshot editor (tools: rectangle / ellipse / arrow / freedraw /
 * mosaic / text).
 *
 * The <canvas> backing store is kept at the *source image* resolution so the
 * exported PNG never loses quality; pointer coordinates arrive in CSS px and
 * are converted with `imageScale = sourceWidth / width` (image px per CSS px).
 * Consequently a stroke that must look 3 CSS px wide is drawn with
 * `3 * imageScale` canvas pixels. (Equivalent to WorkBuddy's `3 / scale`
 * notation, where their `scale` is CSS-per-image = width / sourceWidth.)
 *
 * Undo/redo are full-ImageData snapshots (max 100). A snapshot of the
 * committed pixels is taken before every operation; previews are composed
 * onto the visible canvas from that snapshot and committed on pointer-up.
 *
 * Keyboard shortcuts are intentionally NOT handled here (the parent overlay
 * owns Esc / Enter / Ctrl+Z / Ctrl+Y / Delete).
 */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';

import {
  ANNOTATION_FONT_SIZE,
  ANNOTATION_STROKE_WIDTH,
  type AnnotationTool,
  type Point,
} from './types';

export interface AnnotationCanvasHandle {
  /** Load the full-screen screenshot as background (dataUrl or convertFileSrc result). */
  loadBackground(src: string, width: number, height: number): Promise<void>;
  /** Undo one step; returns whether a step was undone. */
  undo(): boolean;
  redo(): boolean;
  clear(): void;
  /** Export the selection (CSS coords) composited with annotations, as a PNG dataUrl. */
  exportSelection(sel: { x: number; y: number; width: number; height: number }): string;
  /** Whether there is at least one committed annotation. */
  hasAnnotations(): boolean;
}

export interface AnnotationCanvasProps {
  tool: AnnotationTool | null;
  color: string;
  /** CSS display size of the canvas (usually window.innerWidth/innerHeight). */
  width: number;
  height: number;
  /** Background pixel size (frame.width/height), used for scale conversion. */
  sourceWidth: number;
  sourceHeight: number;
  /** Optional selection rect in CSS px — annotations are confined to it. */
  clipRect?: { x: number; y: number; width: number; height: number } | null;
  disabled?: boolean;
}

interface Stamp {
  x: number;
  y: number;
  r: number;
}

type AvgTable = Map<number, [number, number, number]>;

interface Stroke {
  tool: AnnotationTool;
  start: Point;
  current: Point;
  /** Freedraw polyline (image px). */
  points: Point[];
  shift: boolean;
  /** Committed pixels captured before this stroke. */
  base: ImageData;
  /** Mosaic-only working buffer + cached per-block averages. */
  stamps: Stamp[];
  work: ImageData | null;
  avg: AvgTable | null;
  cols: number;
  rows: number;
  block: number;
}

interface TextEditorState {
  cssX: number;
  cssY: number;
  image: Point;
  base: ImageData;
}

const TEXT_FONT = 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif';
const HISTORY_LIMIT = 100;
/** Preview brush radius in CSS px (WorkBuddy uses ~12 * scale). */
const MOSAIC_BRUSH_CSS = 12;

/** Manual rounded rect so we do not depend on ctx.roundRect availability. */
function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/** WorkBuddy `Dw`: one RGB mean per block, computed from the image once. */
function computeBlockAverages(
  img: ImageData,
  block: number,
): { avg: AvgTable; cols: number; rows: number } {
  const { width: w, height: h, data } = img;
  const cols = Math.ceil(w / block);
  const rows = Math.ceil(h / block);
  const sums = new Float64Array(cols * rows * 3);
  const counts = new Uint32Array(cols * rows);

  for (let y = 0; y < h; y++) {
    const by = (y / block) | 0;
    const rowBase = by * cols;
    for (let x = 0; x < w; x++) {
      const k = rowBase + ((x / block) | 0);
      const i = (y * w + x) * 4;
      sums[k * 3] += data[i];
      sums[k * 3 + 1] += data[i + 1];
      sums[k * 3 + 2] += data[i + 2];
      counts[k]++;
    }
  }

  const avg: AvgTable = new Map();
  for (let k = 0; k < cols * rows; k++) {
    if (counts[k] === 0) continue;
    avg.set(k, [
      sums[k * 3] / counts[k],
      sums[k * 3 + 1] / counts[k],
      sums[k * 3 + 2] / counts[k],
    ]);
  }
  return { avg, cols, rows };
}

/** WorkBuddy `Mi`: replace every covered block with its precomputed mean. */
function applyStamps(
  work: ImageData,
  avg: AvgTable,
  cols: number,
  rows: number,
  block: number,
  stamps: Stamp[],
): void {
  const { width: w, height: h, data } = work;
  for (const s of stamps) {
    const r = s.r;
    const r2 = r * r;
    const minBX = Math.max(0, Math.floor((s.x - r) / block));
    const maxBX = Math.min(cols - 1, Math.floor((s.x + r) / block));
    const minBY = Math.max(0, Math.floor((s.y - r) / block));
    const maxBY = Math.min(rows - 1, Math.floor((s.y + r) / block));
    for (let by = minBY; by <= maxBY; by++) {
      for (let bx = minBX; bx <= maxBX; bx++) {
        const color = avg.get(by * cols + bx);
        if (!color) continue;
        const x0 = bx * block;
        const y0 = by * block;
        const x1 = Math.min(w, x0 + block);
        const y1 = Math.min(h, y0 + block);
        // Capsule/block-rect intersection (not just centre test) so a stamp
        // smaller than a block still mosaics the block under the cursor.
        const nearX = Math.max(x0, Math.min(s.x, x1));
        const nearY = Math.max(y0, Math.min(s.y, y1));
        const dx = nearX - s.x;
        const dy = nearY - s.y;
        if (dx * dx + dy * dy > r2) continue;
        const cr = Math.round(color[0]);
        const cg = Math.round(color[1]);
        const cb = Math.round(color[2]);
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * w + x) * 4;
            data[i] = cr;
            data[i + 1] = cg;
            data[i + 2] = cb;
          }
        }
      }
    }
  }
}

/** Interpolate stamps along the drag at `r * 0.5` spacing; returns the new stamps. */
function addMosaicStamps(stroke: Stroke, x: number, y: number, r: number): Stamp[] {
  const added: Stamp[] = [];
  const last = stroke.stamps[stroke.stamps.length - 1];
  if (!last) {
    const stamp = { x, y, r };
    stroke.stamps.push(stamp);
    added.push(stamp);
    return added;
  }
  const dx = x - last.x;
  const dy = y - last.y;
  const dist = Math.hypot(dx, dy);
  const step = r * 0.5;
  const count = Math.max(1, Math.ceil(dist / step));
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    const stamp = { x: last.x + dx * t, y: last.y + dy * t, r };
    stroke.stamps.push(stamp);
    added.push(stamp);
  }
  return added;
}

/** WorkBuddy `Pi`: shaft + filled triangular head (half-angle atan(0.45) ≈ 24.2°). */
function drawArrow(
  ctx: CanvasRenderingContext2D,
  a: Point,
  b: Point,
  strokeWidth: number,
): void {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const ux = dx / len;
  const uy = dy / len;
  const head = Math.min(len * 0.6, strokeWidth * 4.5);
  const bx = b.x - ux * head;
  const by = b.y - uy * head;
  const half = head * 0.45;
  const px = -uy * half;
  const py = ux * half;

  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(bx, by);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(bx + px, by + py);
  ctx.lineTo(b.x, b.y);
  ctx.lineTo(bx - px, by - py);
  ctx.closePath();
  ctx.fill();
}

/** Composite the in-progress shape onto the canvas (caller has restored `base`). */
function drawShape(
  ctx: CanvasRenderingContext2D,
  stroke: Stroke,
  color: string,
  strokeWidth: number,
): void {
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = strokeWidth;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const a = stroke.start;
  let b = stroke.current;

  if (stroke.tool === 'freedraw') {
    const pts = stroke.points;
    if (pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  if (stroke.tool === 'arrow' && stroke.shift) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-6) {
      const snap = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
      b = { x: a.x + len * Math.cos(snap), y: a.y + len * Math.sin(snap) };
    }
  }

  if (stroke.tool === 'rectangle' || stroke.tool === 'ellipse') {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    if (stroke.shift) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx < 0 ? -1 : 1) * side;
      dy = (dy < 0 ? -1 : 1) * side;
    }
    if (stroke.tool === 'rectangle') {
      roundedRectPath(
        ctx,
        Math.min(a.x, a.x + dx),
        Math.min(a.y, a.y + dy),
        Math.abs(dx),
        Math.abs(dy),
        strokeWidth * (2 / 3),
      );
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.ellipse(a.x + dx / 2, a.y + dy / 2, Math.abs(dx) / 2, Math.abs(dy) / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  } else if (stroke.tool === 'arrow') {
    drawArrow(ctx, a, b, strokeWidth);
  }

  ctx.restore();
}

function drawText(
  ctx: CanvasRenderingContext2D,
  origin: Point,
  text: string,
  color: string,
  fontSize: number,
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.font = `${fontSize}px ${TEXT_FONT}`;
  ctx.textBaseline = 'alphabetic';
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    ctx.fillText(lines[i], origin.x, origin.y + fontSize * (1 + i * 1.4));
  }
  ctx.restore();
}

export const AnnotationCanvas = forwardRef<AnnotationCanvasHandle, AnnotationCanvasProps>(
  function AnnotationCanvas(
    { tool, color, width, height, sourceWidth, sourceHeight, clipRect = null, disabled = false },
    ref,
  ) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const drawingRef = useRef<Stroke | null>(null);
    const pastRef = useRef<ImageData[]>([]);
    const futureRef = useRef<ImageData[]>([]);
    const backgroundRef = useRef<HTMLImageElement | null>(null);
    const loadTokenRef = useRef(0);
    const textEditRef = useRef<TextEditorState | null>(null);
    const [textEditor, setTextEditor] = useState<TextEditorState | null>(null);

    // Imperative methods use refs so they never read stale prop closures.
    // Keep them in sync in an effect (React's lint forbids ref writes during render).
    const propsRef = useRef({ width, height, sourceWidth, sourceHeight });
    const toolRef = useRef(tool);
    const colorRef = useRef(color);
    const disabledRef = useRef(disabled);
    const clipRef = useRef(clipRect);
    useEffect(() => {
      propsRef.current = { width, height, sourceWidth, sourceHeight };
      toolRef.current = tool;
      colorRef.current = color;
      disabledRef.current = disabled;
      clipRef.current = clipRect;
    }, [width, height, sourceWidth, sourceHeight, tool, color, disabled, clipRect]);

    const getCtx = (): CanvasRenderingContext2D | null =>
      canvasRef.current?.getContext('2d', { willReadFrequently: true }) ?? null;

    const getScale = (): { sx: number; sy: number } => {
      const p = propsRef.current;
      return {
        sx: p.width > 0 ? p.sourceWidth / p.width : 1,
        sy: p.height > 0 ? p.sourceHeight / p.height : 1,
      };
    };

    const snapshot = (ctx: CanvasRenderingContext2D): ImageData =>
      ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);

    const pushHistory = (before: ImageData): void => {
      pastRef.current = [...pastRef.current.slice(-(HISTORY_LIMIT - 1)), before];
      futureRef.current = [];
    };

    const redrawPreview = (stroke: Stroke): void => {
      const ctx = getCtx();
      if (!ctx) return;
      ctx.putImageData(stroke.base, 0, 0);
      const { sx } = getScale();
      drawShape(ctx, stroke, colorRef.current, ANNOTATION_STROKE_WIDTH * sx);
    };

    const commitText = (submit: boolean): void => {
      // Clear the ref synchronously: pointerdown + the resulting blur may both
      // call this, but only the first one may commit.
      const editor = textEditRef.current;
      if (!editor) return;
      textEditRef.current = null;
      const value = textareaRef.current?.value ?? '';
      const { base, image } = editor;
      setTextEditor(null);
      textareaRef.current = null;

      if (!submit || value.trim() === '') {
        const ctx = getCtx();
        if (ctx) ctx.putImageData(base, 0, 0);
        return;
      }
      const ctx = getCtx();
      if (ctx) {
        pushHistory(base);
        const { sx } = getScale();
        drawText(ctx, image, value, colorRef.current, ANNOTATION_FONT_SIZE * sx);
      }
    };

    const toImagePoint = (e: ReactPointerEvent<HTMLCanvasElement>): Point => {
      const rect = e.currentTarget.getBoundingClientRect();
      const { sx, sy } = getScale();
      return {
        x: (e.clientX - rect.left) * sx,
        y: (e.clientY - rect.top) * sy,
      };
    };

    const handlePointerDown = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
      if (disabledRef.current) return;
      // Constrain annotation to the chosen region; clicks outside fall through
      // to the overlay host (which may start a new selection / cancel).
      const clip = clipRef.current;
      if (clip) {
        const bounds = e.currentTarget.getBoundingClientRect();
        const lx = e.clientX - bounds.left;
        const ly = e.clientY - bounds.top;
        if (lx < clip.x || ly < clip.y || lx > clip.x + clip.width || ly > clip.y + clip.height) {
          return;
        }
      }
      if (textEditRef.current) {
        commitText(true);
        return;
      }
      const activeTool = toolRef.current;
      if (!activeTool) return;
      const ctx = getCtx();
      if (!ctx || ctx.canvas.width === 0 || ctx.canvas.height === 0) return;

      const base = snapshot(ctx);
      const point = toImagePoint(e);
      const { sx } = getScale();

      if (activeTool === 'text') {
        const rect = e.currentTarget.getBoundingClientRect();
        const editor: TextEditorState = {
          cssX: e.clientX - rect.left,
          cssY: e.clientY - rect.top,
          image: point,
          base,
        };
        textEditRef.current = editor;
        setTextEditor(editor);
        return;
      }

      const stroke: Stroke = {
        tool: activeTool,
        start: point,
        current: point,
        points: [point],
        shift: e.shiftKey,
        base,
        stamps: [],
        work: null,
        avg: null,
        cols: 0,
        rows: 0,
        block: 0,
      };

      if (activeTool === 'mosaic') {
        // kl(o) = max(6, round(max(w,h)/80)) on the image pixel dimensions.
        const block = Math.max(6, Math.round(Math.max(ctx.canvas.width, ctx.canvas.height) / 80));
        const { avg, cols, rows } = computeBlockAverages(base, block);
        stroke.block = block;
        stroke.avg = avg;
        stroke.cols = cols;
        stroke.rows = rows;
        stroke.work = new ImageData(new Uint8ClampedArray(base.data), base.width, base.height);
        const added = addMosaicStamps(stroke, point.x, point.y, MOSAIC_BRUSH_CSS * sx);
        applyStamps(stroke.work, avg, cols, rows, block, added);
        ctx.putImageData(stroke.work, 0, 0);
      } else {
        redrawPreview(stroke);
      }

      drawingRef.current = stroke;
      e.currentTarget.setPointerCapture(e.pointerId);
    };

    const handlePointerMove = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
      const stroke = drawingRef.current;
      if (!stroke || disabledRef.current) return;
      const ctx = getCtx();
      if (!ctx) return;

      stroke.current = toImagePoint(e);
      stroke.shift = e.shiftKey;
      const { sx } = getScale();

      if (stroke.tool === 'mosaic') {
        if (!stroke.work || !stroke.avg) return;
        const added = addMosaicStamps(
          stroke,
          stroke.current.x,
          stroke.current.y,
          MOSAIC_BRUSH_CSS * sx,
        );
        applyStamps(stroke.work, stroke.avg, stroke.cols, stroke.rows, stroke.block, added);
        ctx.putImageData(stroke.work, 0, 0);
        return;
      }

      if (stroke.tool === 'freedraw') {
        const last = stroke.points[stroke.points.length - 1];
        if (Math.hypot(stroke.current.x - last.x, stroke.current.y - last.y) >= (ANNOTATION_STROKE_WIDTH * sx) / 6) {
          stroke.points.push(stroke.current);
        }
      }
      redrawPreview(stroke);
    };

    const finishStroke = (): void => {
      const stroke = drawingRef.current;
      if (!stroke) return;
      drawingRef.current = null;

      const moved = Math.hypot(stroke.current.x - stroke.start.x, stroke.current.y - stroke.start.y);
      const meaningful =
        stroke.tool === 'mosaic'
          ? stroke.stamps.length > 0
          : stroke.tool === 'freedraw'
            ? stroke.points.length > 1
            : moved > 0.5;

      if (!meaningful) {
        const ctx = getCtx();
        if (ctx) ctx.putImageData(stroke.base, 0, 0);
        return;
      }
      // The visible canvas already holds the committed final pixels.
      pushHistory(stroke.base);
    };

    const handlePointerUp = (e: ReactPointerEvent<HTMLCanvasElement>): void => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      finishStroke();
    };

    const handlePointerCancel = (): void => {
      const stroke = drawingRef.current;
      drawingRef.current = null;
      if (stroke) {
        const ctx = getCtx();
        if (ctx) ctx.putImageData(stroke.base, 0, 0);
      }
    };

    useImperativeHandle(
      ref,
      (): AnnotationCanvasHandle => ({
        loadBackground(src: string, imgWidth: number, imgHeight: number): Promise<void> {
          const token = ++loadTokenRef.current;
          return new Promise<void>((resolve, reject) => {
            const img = new Image();
            // data:/asset: are same-origin; only remote URLs need CORS mode.
            if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
            img.onload = () => {
              if (token !== loadTokenRef.current) {
                reject(new Error('[AnnotationCanvas] loadBackground superseded'));
                return;
              }
              const canvas = canvasRef.current;
              const ctx = getCtx();
              if (!canvas || !ctx) {
                reject(new Error('[AnnotationCanvas] canvas is not mounted'));
                return;
              }
              const w = imgWidth > 0 ? imgWidth : img.naturalWidth;
              const h = imgHeight > 0 ? imgHeight : img.naturalHeight;
              canvas.width = w;
              canvas.height = h;
              ctx.clearRect(0, 0, w, h);
              ctx.drawImage(img, 0, 0, w, h);
              backgroundRef.current = img;
              pastRef.current = [];
              futureRef.current = [];
              drawingRef.current = null;
              textEditRef.current = null;
              setTextEditor(null);
              resolve();
            };
            img.onerror = () => reject(new Error(`[AnnotationCanvas] failed to load background: ${src}`));
            img.src = src;
          });
        },

        undo(): boolean {
          if (pastRef.current.length === 0) return false;
          const ctx = getCtx();
          if (!ctx) return false;
          const current = snapshot(ctx);
          futureRef.current = [...futureRef.current.slice(-(HISTORY_LIMIT - 1)), current];
          const previous = pastRef.current[pastRef.current.length - 1];
          pastRef.current = pastRef.current.slice(0, -1);
          ctx.putImageData(previous, 0, 0);
          return true;
        },

        redo(): boolean {
          if (futureRef.current.length === 0) return false;
          const ctx = getCtx();
          if (!ctx) return false;
          const current = snapshot(ctx);
          pastRef.current = [...pastRef.current.slice(-(HISTORY_LIMIT - 1)), current];
          const next = futureRef.current[0];
          futureRef.current = futureRef.current.slice(1);
          ctx.putImageData(next, 0, 0);
          return true;
        },

        clear(): void {
          const ctx = getCtx();
          if (ctx) {
            ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
            if (backgroundRef.current) {
              ctx.drawImage(backgroundRef.current, 0, 0, ctx.canvas.width, ctx.canvas.height);
            }
          }
          pastRef.current = [];
          futureRef.current = [];
          drawingRef.current = null;
          textEditRef.current = null;
          setTextEditor(null);
        },

        exportSelection(sel): string {
          const canvas = canvasRef.current;
          if (!canvas || canvas.width === 0 || canvas.height === 0) return '';
          const { sx, sy } = getScale();
          const rawX = sel.x * sx;
          const rawY = sel.y * sy;
          const x = Math.max(0, Math.min(canvas.width - 1, Math.round(rawX)));
          const y = Math.max(0, Math.min(canvas.height - 1, Math.round(rawY)));
          const w = Math.max(1, Math.min(canvas.width - x, Math.round(sel.width * sx)));
          const h = Math.max(1, Math.min(canvas.height - y, Math.round(sel.height * sy)));
          const out = document.createElement('canvas');
          out.width = w;
          out.height = h;
          const octx = out.getContext('2d');
          if (!octx) return '';
          octx.drawImage(canvas, x, y, w, h, 0, 0, w, h);
          return out.toDataURL('image/png');
        },

        hasAnnotations(): boolean {
          return pastRef.current.length > 0;
        },
      }),
      [],
    );

    const cursor = disabled
      ? 'default'
      : tool === 'mosaic'
        ? 'crosshair'
        : tool === 'text'
          ? 'text'
          : tool
            ? 'crosshair'
            : 'default';

    return (
      <div style={{ position: 'relative', width, height, overflow: 'hidden' }}>
        <canvas
          ref={canvasRef}
          width={sourceWidth}
          height={sourceHeight}
          style={{
            display: 'block',
            width: `${width}px`,
            height: `${height}px`,
            cursor,
            touchAction: 'none',
            ...(clipRect
              ? {
                  clipPath: `inset(${clipRect.y}px ${width - clipRect.x - clipRect.width}px ${height - clipRect.y - clipRect.height}px ${clipRect.x}px)`,
                }
              : {}),
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
        />
        {textEditor && (
          <textarea
            ref={textareaRef}
            autoFocus
            wrap="off"
            spellCheck={false}
            defaultValue=""
            style={{
              position: 'absolute',
              left: textEditor.cssX,
              top: textEditor.cssY,
              minWidth: 40,
              border: 'none',
              outline: '1px dashed currentColor',
              padding: 0,
              margin: 0,
              resize: 'none',
              overflow: 'hidden',
              background: 'transparent',
              color,
              font: `${ANNOTATION_FONT_SIZE}px ${TEXT_FONT}`,
              lineHeight: 1.4,
              whiteSpace: 'pre',
            }}
            onBlur={() => commitText(true)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                commitText(true);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                commitText(false);
              }
            }}
          />
        )}
      </div>
    );
  },
);
