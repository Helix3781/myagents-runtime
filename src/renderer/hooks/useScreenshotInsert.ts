/**
 * useScreenshotInsert — drives the desktop screenshot flow from a composer.
 *
 * Contract with Rust / overlay (see `src/renderer/screenshot-overlay/OverlayWindow.tsx`):
 *  - `invoke('cmd_screenshot_start')` grabs the full screen and opens the
 *    selection overlay window (`screenshot-overlay`).
 *  - Once the user confirms, the overlay emits to the **main** window:
 *    `screenshot:captured` with `{ dataUrl, width, height }`.
 *
 * The main window's React tree keeps running while the window is hidden or
 * minimized, so the listener below still fires. We deliberately do NOT force
 * `show()` / `unminimize()` here — Rust raises the main window on its side.
 *
 * Lifecycle: the listener goes through `listenWithCleanup` so a composer
 * unmount mid-registration cannot leak a Tauri-side callback. The `enabled`
 * flag gates BOTH paths (button and hotkey-driven event) — inactive tab
 * workspaces stay mounted, so an ungated listener would deliver one capture
 * into every tab's draft.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

import { useToast } from '@/components/Toast';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';

/** Event emitted by the selection overlay into the `main` window. */
export const SCREENSHOT_CAPTURED_EVENT = 'screenshot:captured';

/** Rust command that grabs the screen and spawns the overlay window. */
export const SCREENSHOT_START_COMMAND = 'cmd_screenshot_start';

/** Bail-out so a cancelled / crashed overlay can never leave the button stuck. */
const CAPTURE_TIMEOUT_MS = 30_000;

export interface ScreenshotPayload {
  dataUrl: string;
  width: number;
  height: number;
}

export interface UseScreenshotInsertParams {
  /** False disables both the button path and the event path. */
  enabled: boolean;
  /** Fired for every delivered capture — button-driven or global hotkey. */
  onCaptured: (img: ScreenshotPayload) => void;
  /** Optional extra cleanup hook when a capture fails or times out. */
  onFailed?: () => void;
}

export interface UseScreenshotInsertResult {
  startScreenshot: () => Promise<void>;
  capturing: boolean;
}

export function useScreenshotInsert({
  enabled,
  onCaptured,
  onFailed,
}: UseScreenshotInsertParams): UseScreenshotInsertResult {
  const { t } = useTranslation('chat');
  const toast = useToast();
  const [capturing, setCapturing] = useState(false);

  const capturingRef = useRef(false);
  const timeoutRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  // Caller callbacks are mirrored through a ref (written in an effect, never
  // during render) so the listener/timeout never close over a stale closure
  // while staying out of the effect dependency list.
  const callbacksRef = useRef({ onCaptured, onFailed });
  useEffect(() => {
    callbacksRef.current = { onCaptured, onFailed };
  }, [onCaptured, onFailed]);

  const clearPendingTimeout = useCallback(() => {
    if (timeoutRef.current !== null) {
      window.clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  }, []);

  /** Single exit point: always clears the timer + `capturing`, reports failure. */
  const settle = useCallback(
    (failed: boolean) => {
      clearPendingTimeout();
      capturingRef.current = false;
      if (mountedRef.current) setCapturing(false);
      if (failed) {
        toast.error(t('screenshot.failed'));
        callbacksRef.current.onFailed?.();
      }
    },
    [clearPendingTimeout, t, toast],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPendingTimeout();
    };
  }, [clearPendingTimeout]);

  // ── Capture delivery ────────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled || !isTauriEnvironment()) return undefined;
    const controller = new AbortController();
    void listenWithCleanup<ScreenshotPayload>(
      SCREENSHOT_CAPTURED_EVENT,
      (event) => {
        const payload = event.payload;
        if (!payload || typeof payload.dataUrl !== 'string' || payload.dataUrl.length === 0) {
          console.error(
            `[useScreenshotInsert] captured event with EMPTY/invalid payload: ${JSON.stringify(payload).slice(0, 120)}`,
          );
          settle(true);
          return;
        }
        console.info(
          `[useScreenshotInsert] captured ${payload.width}x${payload.height} dataUrl ${Math.round(payload.dataUrl.length / 1024)}KB`,
        );
        settle(false);
        callbacksRef.current.onCaptured(payload);
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [enabled, settle]);

  // Composer went inactive (tab switch) mid-capture: drop the pending state so
  // the button never comes back stuck in a spinner. Deferred one frame past
  // the commit to satisfy `react-hooks/set-state-in-effect` (same rAF
  // workaround used elsewhere in this codebase).
  useEffect(() => {
    if (enabled || !capturingRef.current) return undefined;
    const frame = window.requestAnimationFrame(() => settle(false));
    return () => window.cancelAnimationFrame(frame);
  }, [enabled, settle]);

  const startScreenshot = useCallback(async () => {
    if (!enabled || capturingRef.current) return;
    if (!isTauriEnvironment()) return;

    capturingRef.current = true;
    setCapturing(true);
    clearPendingTimeout();
    timeoutRef.current = window.setTimeout(() => {
      timeoutRef.current = null;
      if (!capturingRef.current) return;
      settle(true);
    }, CAPTURE_TIMEOUT_MS);

    try {
      await invoke(SCREENSHOT_START_COMMAND);
    } catch (error) {
      console.error('[useScreenshotInsert] cmd_screenshot_start failed:', error);
      // A real success path can already have settled (fast capture) — only
      // report the failure if we are still the owner of this capture.
      if (capturingRef.current) settle(true);
    }
  }, [enabled, clearPendingTimeout, settle]);

  return { startScreenshot, capturing };
}

export default useScreenshotInsert;
