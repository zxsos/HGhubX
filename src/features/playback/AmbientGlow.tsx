import { useEffect, useRef, type CSSProperties, type RefObject } from "react";
import { isLinuxWebKit, isMobile } from "../../shared/api/api";
import { isNativePipActive, subscribeNativePip } from "./nativePip";
import "../../styles/ambient-glow.css";

// Mobile WebViews (Android, iOS, non-PC HarmonyOS) skip the full-screen 44px CSS blur pass
// and rely on GPU bilinear upscaling of an 8x5 sample grid at 4 Hz to save compositor
// fill-rate and avoid Skia/WebKit tile corruption over <video> (#240, Invariant 14).
const MOBILE_GLOW = isMobile;
const SAMPLE_WIDTH = MOBILE_GLOW ? 8 : 32;
const SAMPLE_HEIGHT = MOBILE_GLOW ? 5 : 18;
const FALLBACK_BLURLESS_WIDTH = 12;
const FALLBACK_BLURLESS_HEIGHT = 7;
const SAMPLE_INTERVAL_MS = MOBILE_GLOW ? 250 : 140;

// Pre-blur inside the tiny 32x18 2D canvas on desktop so the compositor never runs a
// viewport-scale 44px CSS blur at 7 Hz across 2K/4K/Retina displays.
const DESKTOP_CANVAS_STYLE: CSSProperties = {
  top: 0,
  left: 0,
  width: "100%",
  height: "100%",
  filter: "none",
  transform: "none",
  opacity: 0.45,
};

/**
 * Linux WebKitGTK + GStreamer hardware decode (DMABUF / External OES) fails to map
 * `<video>` textures back into a 2D canvas and can hang the WebProcess on first frame (#291).
 */
export function isAmbientGlowSupported(): boolean {
  return !isLinuxWebKit;
}

type VideoFrameCallback = (now: number, metadata: unknown) => void;
type FrameVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/** A low-resolution color wash sampled from the playing video. */
export default function AmbientGlow({ videoRef, active }: {
  videoRef: RefObject<HTMLVideoElement | null>;
  active: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const supported = isAmbientGlowSupported();

  useEffect(() => {
    if (!active || !supported) return;
    const video = videoRef.current as FrameVideo | null;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const context = canvas.getContext("2d", { alpha: false });
    if (!context) return;

    const useCanvasPreblur = !MOBILE_GLOW && "filter" in context;
    const drawWidth = MOBILE_GLOW ? SAMPLE_WIDTH : (useCanvasPreblur ? SAMPLE_WIDTH : FALLBACK_BLURLESS_WIDTH);
    const drawHeight = MOBILE_GLOW ? SAMPLE_HEIGHT : (useCanvasPreblur ? SAMPLE_HEIGHT : FALLBACK_BLURLESS_HEIGHT);
    if (canvas.width !== drawWidth) canvas.width = drawWidth;
    if (canvas.height !== drawHeight) canvas.height = drawHeight;
    if (useCanvasPreblur) {
      context.filter = "blur(2px) saturate(1.2) brightness(0.78)";
    }

    let disposed = false;
    let frameHandle = 0;
    let nextFrameTimer = 0;
    let fallbackTimer = 0;
    let lastDraw = 0;
    let rendered = 0;

    const cancelNextFrameTimer = () => {
      if (nextFrameTimer) {
        window.clearTimeout(nextFrameTimer);
        nextFrameTimer = 0;
      }
    };

    const stopRvfc = () => {
      cancelNextFrameTimer();
      if (frameHandle && video.cancelVideoFrameCallback) {
        video.cancelVideoFrameCallback(frameHandle);
        frameHandle = 0;
      }
    };

    const stopFallback = () => {
      if (fallbackTimer) {
        window.clearInterval(fallbackTimer);
        fallbackTimer = 0;
      }
    };

    const isPausedByHost = () => document.hidden || isNativePipActive();
    let pausedByHost = isPausedByHost();

    const draw = (force = false) => {
      if (disposed) return;
      const now = performance.now();
      if (!force && lastDraw > 0 && now - lastDraw < SAMPLE_INTERVAL_MS) return;
      if (pausedByHost || isPausedByHost() || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (!force && video.paused && rendered > 0) return;
      lastDraw = now;
      try {
        if (useCanvasPreblur) {
          // Overscan slightly so the 2px blur kernel never pulls dark edges into the 32x18 buffer.
          context.drawImage(video, -2, -2, drawWidth + 4, drawHeight + 4);
        } else {
          context.drawImage(video, 0, 0, drawWidth, drawHeight);
        }
        rendered += 1;
        if (rendered === 1) canvas.dataset.frames = "1";
      } catch {
        // A tainted source cannot be sampled; keep the player usable without the glow.
        disposed = true;
        stopRvfc();
        stopFallback();
      }
    };

    const hasRvfc = typeof video.requestVideoFrameCallback === "function";
    const syncFallback = () => {
      if (disposed || hasRvfc) return;
      if (pausedByHost || isPausedByHost() || video.paused || video.ended) {
        stopFallback();
      } else if (!fallbackTimer) {
        fallbackTimer = window.setInterval(() => draw(), SAMPLE_INTERVAL_MS);
      }
    };

    const armNextRvfc = () => {
      if (disposed || !hasRvfc || pausedByHost || isPausedByHost()) return;
      if (video.ended || (video.paused && rendered > 0)) {
        stopRvfc();
        return;
      }
      if (frameHandle || nextFrameTimer) return;
      const waitMs = lastDraw > 0
        ? Math.max(0, SAMPLE_INTERVAL_MS - (performance.now() - lastDraw))
        : 0;
      if (waitMs > 0) {
        nextFrameTimer = window.setTimeout(() => {
          nextFrameTimer = 0;
          if (disposed || pausedByHost || isPausedByHost() || video.ended || (video.paused && rendered > 0) || frameHandle) return;
          frameHandle = video.requestVideoFrameCallback!(onFrame);
        }, waitMs);
      } else {
        frameHandle = video.requestVideoFrameCallback!(onFrame);
      }
    };

    const onFrame: VideoFrameCallback = () => {
      frameHandle = 0;
      if (disposed || pausedByHost || isPausedByHost()) return;
      draw();
      armNextRvfc();
    };

    const schedule = () => {
      if (disposed || pausedByHost || isPausedByHost()) return;
      if (hasRvfc) {
        armNextRvfc();
        return;
      }
      syncFallback();
    };

    const onPlay = () => {
      schedule();
    };
    const onPauseOrEnded = () => {
      if (hasRvfc) stopRvfc();
      else stopFallback();
    };
    const drawNow = () => {
      cancelNextFrameTimer();
      draw(true);
      schedule();
    };
    const onVisibility = () => {
      pausedByHost = isPausedByHost();
      if (pausedByHost) {
        stopRvfc();
        stopFallback();
        return;
      }
      draw(true);
      schedule();
    };

    video.addEventListener("loadeddata", drawNow);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", drawNow);
    video.addEventListener("pause", onPauseOrEnded);
    video.addEventListener("ended", onPauseOrEnded);
    video.addEventListener("seeked", drawNow);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubPip = subscribeNativePip(onVisibility);
    draw(true);
    schedule();

    return () => {
      disposed = true;
      unsubPip();
      stopRvfc();
      stopFallback();
      video.removeEventListener("loadeddata", drawNow);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", drawNow);
      video.removeEventListener("pause", onPauseOrEnded);
      video.removeEventListener("ended", onPauseOrEnded);
      video.removeEventListener("seeked", drawNow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, supported, videoRef]);

  if (!supported) return null;

  return (
    <div className={`hg-ambient-glow${MOBILE_GLOW ? " is-mobile" : ""}`} data-ambient-glow="on" aria-hidden="true">
      <canvas
        ref={canvasRef}
        width={SAMPLE_WIDTH}
        height={SAMPLE_HEIGHT}
        className="hg-ambient-glow-canvas"
        style={MOBILE_GLOW ? undefined : DESKTOP_CANVAS_STYLE}
      />
    </div>
  );
}
