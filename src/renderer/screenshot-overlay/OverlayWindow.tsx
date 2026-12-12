import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from 'react';
import { invoke } from '@tauri-apps/api/core';
import { emitTo } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import {
  frameScale,
  isUsableSelection,
  normalizeSelection,
  roundRectForCrop,
  toImageSize,
  type Point,
  type Rect,
  type ScreenshotFrame,
  type Size,
} from './selectionMath';
import {
  AnnotationCanvas,
  type AnnotationCanvasHandle,
} from './annotation/AnnotationCanvas';
import {
  AnnotationToolbar,
} from './annotation/AnnotationToolbar';
import {
  DEFAULT_ANNOTATION_COLOR,
  type AnnotationTool,
} from './annotation/types';
import './overlay.css';
import './annotation/annotation.css';

/** Contract with the chat composer (listener lives in `SimpleChatInput`). */
const CAPTURED_EVENT = 'screenshot:captured';
/** The screenshot is delivered to the main window, not this overlay. */
const TARGET_WINDOW = 'main';

type Phase = 'idle' | 'dragging' | 'selected' | 'editing';
type Notice = 'tooSmall' | 'failed' | null;

// Module scope = before React's first paint for this window, so the document
// is already black when the (still empty) overlay mounts. The stylesheet that
// pairs with this class is imported by the same chunk, and `main.tsx` also
// sets an inline black background for the gap before the chunk executes.
document.documentElement.classList.add('screenshot-overlay');

function readViewport(): Size {
  return { width: window.innerWidth, height: window.innerHeight };
}

function warn(message: string, error: unknown): void {
  console.warn(`[screenshot-overlay] ${message}:`, error);
}

/** Overlay console output does NOT reach the unified log — bridge via Rust. */
function slog(message: string): void {
  void invoke('cmd_screenshot_log', { message }).catch(() => undefined);
}

/**
 * Full-screen capture-and-select overlay (Snipaste / 微信截图 feel).
 *
 * Drag → release → click ✓ / double-click / Enter to crop. Esc / ✕ /
 * right-click cancels. Mouse-only confirmation matters: a frameless overlay
 * can lose keyboard focus (e.g. to a DevTools window), so Enter must remain
 * optional. The window itself is created, sized and torn down by Rust; this
 * component only paints the frame and forwards the chosen rect. See
 * `cmd_screenshot_frame` / `cmd_screenshot_crop` / `cmd_screenshot_cancel`.
 */

/** How long to wait for the frame before showing an explicit error state. */
const FRAME_TIMEOUT_MS = 12000;
export default function OverlayWindow() {
  const { t } = useTranslation('chat');

  const [frame, setFrame] = useState<ScreenshotFrame | null>(null);
  const [frameError, setFrameError] = useState(false);
  const [viewport, setViewport] = useState<Size>(readViewport);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [notice, setNotice] = useState<Notice>(null);

  // ── Annotation editor (WorkBuddy-style toolbar) ──────────────────────
  const [tool, setTool] = useState<AnnotationTool | null>(null);
  const [color, setColor] = useState<string>(DEFAULT_ANNOTATION_COLOR);
  const [canUndo, setCanUndo] = useState(false);
  const annotationRef = useRef<AnnotationCanvasHandle>(null);
  const annotationReadyRef = useRef(false);
  const frameRef = useRef<ScreenshotFrame | null>(frame);
  useEffect(() => {
    frameRef.current = frame;
  }, [frame]);
  // Same-origin data URL (NOT convertFileSrc): the asset protocol origin is
  // cross-origin on Windows, which taints the annotation canvas and makes
  // toDataURL (export) throw SecurityError — editing confirm always failed.
  const frameSrc = frame ? frame.dataUrl : null;

  const rootRef = useRef<HTMLDivElement>(null);

  // Refs mirror the state the async paths (Enter / Esc / pointerup) read,
  // so their callbacks stay stable and never close over stale state.
  const selectionRef = useRef<Rect | null>(null);
  const phaseRef = useRef<Phase>('idle');
  const busyRef = useRef(false);
  const dragStartRef = useRef<Point | null>(null);
  const dragPointerRef = useRef<number | null>(null);
  // Selection that existed when the current drag started — a tap (no real
  // drag) inside an existing selection must not destroy it.
  const dragBaseRef = useRef<Rect | null>(null);

  const applySelection = useCallback((rect: Rect | null, nextPhase: Phase): void => {
    selectionRef.current = rect;
    phaseRef.current = nextPhase;
    setSelection(rect);
    setPhase(nextPhase);
  }, []);

  // ── Full-screen frame ────────────────────────────────────────────────
  // Never leave the user staring at a pure black window: time out and show
  // the existing `screenshot.failed` copy if the frame never arrives.
  useEffect(() => {
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      if (cancelled) return;
      warn('frame capture timed out', FRAME_TIMEOUT_MS);
      setFrameError(true);
    }, FRAME_TIMEOUT_MS);
    void invoke<ScreenshotFrame>('cmd_screenshot_frame')
      .then((result) => {
        if (cancelled) return;
        window.clearTimeout(timeout);
        setFrame(result);
        setFrameError(false);
      })
      .catch((error: unknown) => {
        warn('frame capture failed', error);
        if (cancelled) return;
        window.clearTimeout(timeout);
        setFrameError(true);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, []);

  // ── Keyboard focus ───────────────────────────────────────────────────
  // Rust calls set_focus() on show, but a frameless always-on-top window can
  // still lose focus (DevTools, another app). Ask the window to focus again
  // from the renderer, and make the root focusable so a click re-focuses it.
  useEffect(() => {
    const focusRoot = (): void => {
      if (document.visibilityState === 'visible') rootRef.current?.focus({ preventScroll: true });
    };
    focusRoot();
    try {
      void getCurrentWindow()
        .setFocus()
        .catch((error: unknown) => warn('window focus request failed', error));
    } catch (error: unknown) {
      warn('window focus unavailable', error);
    }
    document.addEventListener('visibilitychange', focusRoot);
    return () => document.removeEventListener('visibilitychange', focusRoot);
  }, []);

  // Overlay covers the whole virtual screen, but the final size is decided by
  // Rust — keep the readout in sync if the window is resized underneath us.
  useEffect(() => {
    const onResize = (): void => setViewport(readViewport());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const closeSelf = useCallback(async (): Promise<void> => {
    try {
      await getCurrentWindow().close();
    } catch (error: unknown) {
      warn('window close failed', error);
    }
  }, []);

  const cancel = useCallback((): void => {
    // Esc MUST always work — even mid-confirm (busy). A stuck busyRef used to
    // swallow Esc and left a fullscreen overlay no input could dismiss.
    busyRef.current = true;
    void (async () => {
      try {
        await invoke('cmd_screenshot_cancel');
      } catch (error: unknown) {
        // Rust may already have removed the temp file; closing matters more.
        warn('cancel command failed', error);
      } finally {
        await closeSelf();
      }
    })();
  }, [closeSelf]);

  /** Enter the WorkBuddy-style annotation editor for the current selection. */
  const enterEditing = useCallback((): void => {
    if (busyRef.current || frameError) return;
    const rect = selectionRef.current;
    if (!isUsableSelection(rect)) {
      setNotice('tooSmall');
      return;
    }
    setNotice(null);
    setTool(null);
    setColor(DEFAULT_ANNOTATION_COLOR);
    applySelection(rect, 'editing');
  }, [applySelection, frameError]);

  /** Update undo/redo availability from the annotation engine. */
  const syncHistory = useCallback((): void => {
    const handle = annotationRef.current;
    if (!handle) return;
    setCanUndo(handle.hasAnnotations());
  }, []);

  // Load the full-screen frame into the annotation canvas when editing opens.
  useEffect(() => {
    if (phase !== 'editing' || !frame || !frameSrc) return;
    let cancelled = false;
    annotationReadyRef.current = false;
    void annotationRef.current
      ?.loadBackground(frameSrc, frame.width, frame.height)
      .then(() => {
        if (!cancelled) {
          annotationReadyRef.current = true;
          slog(`annotation background loaded ${frame.width}x${frame.height}`);
          syncHistory();
        }
      })
      .catch((error: unknown) => {
        slog(
          `annotation background FAILED: ${error instanceof Error ? error.message : String(error)}`,
        );
        warn('annotation background failed to load', error);
      });
    return () => {
      cancelled = true;
    };
  }, [phase, frame, frameSrc, syncHistory]);

  const confirm = useCallback((): void => {
    if (busyRef.current) return;
    slog(
      `confirm phase=${phaseRef.current} ready=${annotationReadyRef.current} hasCanvas=${Boolean(annotationRef.current)}`,
    );
    const rect = selectionRef.current;
    if (!isUsableSelection(rect)) {
      setNotice('tooSmall');
      return;
    }
    const target = roundRectForCrop(rect);
    const viewportNow = readViewport();
    busyRef.current = true;
    setNotice(null);
    void (async () => {
      try {
        let dataUrl: string;
        let outWidth: number;
        let outHeight: number;
        if (phaseRef.current === 'editing' && annotationReadyRef.current && annotationRef.current) {
          // Annotations are already baked into the canvas pixels — export the
          // composited selection directly, bypassing Rust's plain crop.
          const composed = annotationRef.current.exportSelection(target);
          if (!composed || composed.length < 100) {
            // A silent empty export produced "captured nothing" before.
            throw new Error('annotation export returned empty image data');
          }
          const exportScale = frameRef.current
            ? frameScale(frameRef.current, readViewport())
            : { x: 1, y: 1 };
          dataUrl = composed;
          outWidth = Math.round(target.width * exportScale.x);
          outHeight = Math.round(target.height * exportScale.y);
        } else {
          const cropped = await invoke<{ dataUrl: string; width: number; height: number }>(
            'cmd_screenshot_crop',
            {
              x: target.x,
              y: target.y,
              width: target.width,
              height: target.height,
              viewportWidth: viewportNow.width,
              viewportHeight: viewportNow.height,
            },
          );
          dataUrl = cropped.dataUrl;
          outWidth = cropped.width;
          outHeight = cropped.height;
        }
        // Emit FIRST. Cleanup happens only after the payload is safely on its
        // way — the previous order (cleanup invoke → emitTo) let the cleanup
        // destroy this webview mid-flight, killing the emit entirely.
        await emitTo(TARGET_WINDOW, CAPTURED_EVENT, {
          dataUrl,
          width: outWidth,
          height: outHeight,
        });
        // Frontend exported the PNG itself: drop Rust's temp file, keep the
        // window alive until closeSelf below.
        await invoke('cmd_screenshot_cancel', { closeWindow: false }).catch(() => undefined);
        await closeSelf();
      } catch (error: unknown) {
        // Log the REAL error — silent frontend failures used to be invisible
        // because the overlay console never reached the unified log.
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        slog(
          phaseRef.current === 'editing'
            ? `annotation export FAILED: ${detail}`
            : `crop FAILED: ${detail}`,
        );
        warn('confirm failed', error);
        busyRef.current = false;
        setNotice('failed');
      }
    })();
  }, [closeSelf]);

  // ── Keyboard (capture phase = wins over any composer shortcut). ──────
  // selected: Enter → open the annotation editor. editing: Enter → confirm,
  // Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z / Ctrl+Y redo, Delete → undo last mark.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        return;
      }
      if (phaseRef.current === 'dragging') return;
      const mod = event.ctrlKey || event.metaKey;
      if (phaseRef.current === 'editing') {
        if (mod && event.key.toLowerCase() === 'z' && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          if (annotationRef.current?.undo()) syncHistory();
          return;
        }
        if ((mod && event.key.toLowerCase() === 'z' && event.shiftKey) ||
            (mod && event.key.toLowerCase() === 'y')) {
          event.preventDefault();
          event.stopPropagation();
          if (annotationRef.current?.redo()) syncHistory();
          return;
        }
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault();
          event.stopPropagation();
          if (annotationRef.current?.undo()) syncHistory();
          return;
        }
        if (event.key === 'Enter' && !mod) {
          event.preventDefault();
          event.stopPropagation();
          confirm();
          return;
        }
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        enterEditing();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [cancel, confirm, enterEditing, syncHistory]);

  // ── Pointer drag ─────────────────────────────────────────────────────
  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (busyRef.current || frameError || phaseRef.current === 'editing' || event.button !== 0) return;
      event.preventDefault();
      // A click is also a focus request: the next keydown lands on this
      // window even if something else stole focus a moment ago.
      rootRef.current?.focus({ preventScroll: true });
      try {
        void getCurrentWindow()
          .setFocus()
          .catch((error: unknown) => warn('window focus request failed', error));
      } catch (error: unknown) {
        warn('window focus unavailable', error);
      }
      try {
        // Capture keeps move/up events flowing even when the pointer leaves
        // the window bounds mid-drag.
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Non-fatal: without capture the drag still works inside the window.
      }
      const point: Point = { x: event.clientX, y: event.clientY };
      dragStartRef.current = point;
      dragPointerRef.current = event.pointerId;
      dragBaseRef.current = selectionRef.current;
      setNotice(null);
      applySelection({ x: point.x, y: point.y, width: 0, height: 0 }, 'dragging');
    },
    [applySelection, frameError],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const start = dragStartRef.current;
      if (!start || dragPointerRef.current !== event.pointerId) return;
      applySelection(
        normalizeSelection(start, { x: event.clientX, y: event.clientY }, readViewport()),
        'dragging',
      );
    },
    [applySelection],
  );

  const finishDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, commit: boolean): void => {
      const start = dragStartRef.current;
      if (!start || dragPointerRef.current !== event.pointerId) return;
      const base = dragBaseRef.current;
      dragStartRef.current = null;
      dragPointerRef.current = null;
      dragBaseRef.current = null;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Already released by the browser (e.g. pointercancel).
      }
      if (!commit) {
        // pointercancel: keep whatever was last valid, otherwise go idle.
        if (!isUsableSelection(selectionRef.current)) applySelection(base, base ? 'selected' : 'idle');
        else applySelection(selectionRef.current, 'selected');
        return;
      }
      const rect = normalizeSelection(start, { x: event.clientX, y: event.clientY }, readViewport());
      if (!isUsableSelection(rect)) {
        // A tap (or near-zero drag) is not a new selection. If one was
        // already committed, restore it silently; only nag when the user
        // genuinely tried to draw a tiny box from scratch.
        if (base) {
          applySelection(base, 'selected');
          return;
        }
        applySelection(null, 'idle');
        setNotice('tooSmall');
        return;
      }
      applySelection(rect, 'selected');
    },
    [applySelection],
  );

  const handleContextMenu = useCallback(
    (event: SyntheticEvent<HTMLDivElement>): void => {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    },
    [cancel],
  );

  // Double-click is the keyboard-free shortcut for the same confirm action.
  const handleDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      if (phaseRef.current !== 'selected') return;
      event.preventDefault();
      confirm();
    },
    [confirm],
  );

  // Buttons live inside .so-root: without this their press would start a new
  // drag (and pointer capture would eat the click).
  const stopActionPointer = useCallback((event: ReactPointerEvent<HTMLElement>): void => {
    // No preventDefault(): that would suppress the button's click event.
    event.stopPropagation();
  }, []);

  const scale = frame ? frameScale(frame, viewport) : { x: 1, y: 1 };
  const showSelection = selection !== null && !frameError;
  const imageSize = selection ? toImageSize(selection, scale) : null;
  const labelAbove = showSelection && selection.y >= 26;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="so-root"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishDrag(event, true)}
      onPointerCancel={(event) => finishDrag(event, false)}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      data-phase={phase}
    >
      {frameSrc ? (
        <img
          className="so-frame"
          src={frameSrc}
          alt=""
          draggable={false}
          style={phase === 'editing' ? { visibility: 'hidden' } : undefined}
          onLoad={() => setFrameError(false)}
          onError={() => {
            warn(`frame image failed to load: ${frameSrc}`, frameSrc);
            setFrameError(true);
          }}
        />
      ) : null}

      {!frame && !frameError ? <div className="so-loading" aria-hidden="true" /> : null}

      {frameError ? (
        <div className="so-error" role="alert">
          <span className="so-error__title">{t('screenshot.failed')}</span>
          <span className="so-error__sub">Esc</span>
        </div>
      ) : null}

      {phase === 'editing' && frame && selection ? (
        <div className="so-annotation-layer">
          <AnnotationCanvas
            ref={annotationRef}
            tool={tool}
            color={color}
            width={viewport.width}
            height={viewport.height}
            sourceWidth={frame.width}
            sourceHeight={frame.height}
            clipRect={selection}
            disabled={busyRef.current}
          />
        </div>
      ) : null}

      {showSelection && selection ? (
        <div
          className="so-selection"
          style={{
            left: `${selection.x}px`,
            top: `${selection.y}px`,
            width: `${selection.width}px`,
            height: `${selection.height}px`,
          }}
        >
          {phase === 'selected' ? (
            <>
              <span className="so-handle so-handle--nw" />
              <span className="so-handle so-handle--ne" />
              <span className="so-handle so-handle--sw" />
              <span className="so-handle so-handle--se" />
            </>
          ) : null}
          {imageSize && imageSize.width > 0 && imageSize.height > 0 ? (
            <span
              className={`so-size-label ${labelAbove ? 'so-size-label--above' : 'so-size-label--inside'}`}
            >
              {`${imageSize.width} × ${imageSize.height}`}
            </span>
          ) : null}
        </div>
      ) : (
        <div className="so-mask" />
      )}

      {showSelection && phase === 'selected' ? (
        <div className="so-actions" role="group" aria-label="screenshot actions">
          <button
            type="button"
            className="so-action so-action--cancel"
            aria-label="Cancel selection (Esc)"
            title="Esc"
            onPointerDown={stopActionPointer}
            onPointerUp={stopActionPointer}
            onPointerCancel={stopActionPointer}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={cancel}
          >
            ✕
          </button>
          <button
            type="button"
            className="so-action so-action--neutral"
            aria-label="编辑标注"
            onPointerDown={stopActionPointer}
            onPointerUp={stopActionPointer}
            onPointerCancel={stopActionPointer}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={enterEditing}
          >
            ✎
          </button>
          <button
            type="button"
            className="so-action so-action--confirm"
            aria-label="直接确定 (Enter)"
            title="Enter"
            onPointerDown={stopActionPointer}
            onPointerUp={stopActionPointer}
            onPointerCancel={stopActionPointer}
            onDoubleClick={(event) => event.stopPropagation()}
            onClick={confirm}
          >
            ✓
          </button>
        </div>
      ) : null}

      {phase === 'editing' && selection ? (
        <div
          className="an-toolbar-host"
          style={{
            left: `${Math.max(8, Math.min(selection.x, viewport.width - 420))}px`,
            top: `${selection.y + selection.height + 12 < viewport.height - 56
              ? selection.y + selection.height + 12
              : Math.max(8, selection.y - 56)}px`,
          }}
          onPointerDown={stopActionPointer}
        >
          <AnnotationToolbar
            tool={tool}
            color={color}
            canUndo={canUndo}
            onToolChange={(next) => {
              setTool(next);
              syncHistory();
            }}
            onColorChange={setColor}
            onUndo={() => {
              if (annotationRef.current?.undo()) syncHistory();
            }}
            onCancel={cancel}
            onConfirm={confirm}
            disabled={busyRef.current}
          />
        </div>
      ) : null}

      <div className="so-hint-bar">
        {phase === 'editing' ? t('screenshot.editHint') : t('screenshot.overlayHint')}
      </div>

      {notice ? (
        <div className="so-notice">
          {notice === 'failed' ? t('screenshot.failed') : t('screenshot.tooSmall')}
        </div>
      ) : null}
    </div>
  );
}
