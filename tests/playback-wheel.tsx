import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createRoot } from "react-dom/client";
import { AppProvider } from "../src/shared/model/store";
import {
  DEFAULT_WHEEL_SLOTS,
  MAX_WHEEL_SECTOR_ANGLE,
  MIN_WHEEL_SECTOR_ANGLE,
  resizeWheelBoundary,
  setWheelSlotAction,
  wheelBoundaryBounds,
  wheelSectors,
  type WheelSlot,
} from "../src/shared/model/playbackWheel";
import { computeAdaptiveWheelLayout, hitTestWheelLayout } from "../src/shared/model/playbackWheelLayout";
import { DEFAULT_WHEEL_EDGE_MODE, DEFAULT_WHEEL_SIZE, type PlaybackWheelEdgeMode } from "../src/shared/model/playbackWheelPreferences";
import { createPlaybackClock, type VideoHandle } from "../src/features/playback";
import { usePlaybackWheelGesture } from "../src/features/feed/usePlaybackWheelGesture";
import PlaybackWheelOverlay from "../src/features/feed/PlaybackWheelOverlay";
import PlaybackWheelSettings from "../src/features/settings/PlaybackWheelSettings";
import type { HoldPoint } from "../src/features/feed/mobileHold";
import "../src/index.css";

type StageConfig = {
  width: number;
  height: number;
  rotated: boolean;
  bottomInset: number;
  safe: { top: number; right: number; bottom: number; left: number };
  slots: WheelSlot[];
  wheelSize: number;
  edgeMode: PlaybackWheelEdgeMode;
  transparency: number;
};

type VideoState = {
  duration: number;
  currentTime: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
};

function WheelHarness() {
  const [stage, setStage] = useState<StageConfig>({
    width: 390,
    height: 844,
    rotated: false,
    bottomInset: 78,
    safe: { top: 44, right: 0, bottom: 24, left: 0 },
    slots: DEFAULT_WHEEL_SLOTS,
    wheelSize: DEFAULT_WHEEL_SIZE,
    edgeMode: DEFAULT_WHEEL_EDGE_MODE,
    transparency: 70,
  });
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [effectiveRate, setEffectiveRate] = useState(1);
  const [tempRate, setTempRate] = useState<number | null>(null);
  const [lockedRate, setLockedRate] = useState<number | null>(null);
  const [lastVolume, setLastVolume] = useState<number | null>(null);
  const [lastSeek, setLastSeek] = useState<number | null>(null);

  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const videoStateRef = useRef<VideoState>({
    duration: 120,
    currentTime: 30,
    volume: 0.72,
    muted: true,
    playbackRate: 1,
  });
  const clock = useMemo(() => createPlaybackClock(), []);

  useEffect(() => {
    const el = videoElRef.current;
    if (!el) return;
    Object.defineProperties(el, {
      duration: { configurable: true, get: () => videoStateRef.current.duration },
      currentTime: {
        configurable: true,
        get: () => videoStateRef.current.currentTime,
        set: (v: number) => {
          videoStateRef.current.currentTime = v;
        },
      },
      volume: {
        configurable: true,
        get: () => videoStateRef.current.volume,
        set: (v: number) => {
          videoStateRef.current.volume = v;
        },
      },
      muted: {
        configurable: true,
        get: () => videoStateRef.current.muted,
        set: (v: boolean) => {
          videoStateRef.current.muted = v;
        },
      },
      playbackRate: {
        configurable: true,
        get: () => videoStateRef.current.playbackRate,
        set: (v: number) => {
          videoStateRef.current.playbackRate = v;
        },
      },
    });
  }, []);

  const videoHandle = useMemo<VideoHandle>(
    () => ({
      el: () => videoElRef.current,
      play: () => {},
      retry: () => {},
      pause: () => {},
      toggle: () => {},
      seek: (t: number) => {
        videoStateRef.current.currentTime = t;
        setLastSeek(t);
      },
      trace: () => {},
      rate: (r: number) => {
        videoStateRef.current.playbackRate = r;
        setEffectiveRate(r);
      },
      mute: (m: boolean) => {
        videoStateRef.current.muted = m;
      },
      volume: (v: number) => {
        videoStateRef.current.volume = v;
        setLastVolume(v);
      },
      isActive: () => true,
      isPlayWanted: () => true,
    }),
    [],
  );
  const videoRef = useRef<VideoHandle | null>(videoHandle);
  videoRef.current = videoHandle;

  const wheel = usePlaybackWheelGesture(
    {
      slots: stage.slots,
      haptics: "off",
      wheelSize: stage.wheelSize,
      edgeMode: stage.edgeMode,
      rotated: stage.rotated,
      bottomInset: stage.bottomInset,
      setVolume: (v: number) => {
        videoStateRef.current.volume = v;
        videoStateRef.current.muted = v === 0;
        setLastVolume(v);
      },
      setRate: (r: number) => {
        videoStateRef.current.playbackRate = r;
        setEffectiveRate(r);
      },
      shortcuts: {},
    },
    videoRef,
    clock,
    effectiveRate,
    (r: number) => {
      videoStateRef.current.playbackRate = r;
      setTempRate(r);
    },
    (r: number) => {
      videoStateRef.current.playbackRate = r;
      setLockedRate(r);
      setEffectiveRate(r);
    },
  );

  const probeRef = useRef({
    wheel,
    stage,
    tempRate,
    lockedRate,
    effectiveRate,
    lastVolume,
    lastSeek,
  });
  probeRef.current = {
    wheel,
    stage,
    tempRate,
    lockedRate,
    effectiveRate,
    lastVolume,
    lastSeek,
  };

  useEffect(() => {
    Object.assign(window, {
      wheelProbe: {
        model: {
          DEFAULT_WHEEL_SLOTS,
          MIN_WHEEL_SECTOR_ANGLE,
          MAX_WHEEL_SECTOR_ANGLE,
          wheelSectors,
          resizeWheelBoundary,
          wheelBoundaryBounds,
          setWheelSlotAction,
          computeAdaptiveWheelLayout,
          hitTestWheelLayout,
        },
        setConfig: (patch: Partial<StageConfig>) => {
          setStage((prev) => ({
            ...prev,
            ...patch,
            safe: patch.safe ? { ...prev.safe, ...patch.safe } : prev.safe,
          }));
        },
        setVideo: (patch: Partial<VideoState>) => {
          Object.assign(videoStateRef.current, patch);
          if (typeof patch.playbackRate === "number") setEffectiveRate(patch.playbackRate);
          setTempRate(null);
          setLockedRate(null);
          setLastVolume(null);
          setLastSeek(null);
        },
        start: (x: number, y: number) => {
          const { width, height } = probeRef.current.stage;
          const pt: HoldPoint = { x, y, width, height };
          return probeRef.current.wheel.start(pt);
        },
        move: (x: number, y: number) => {
          const { width, height } = probeRef.current.stage;
          const pt: HoldPoint = { x, y, width, height };
          probeRef.current.wheel.move(pt);
        },
        finish: (commit: boolean, x?: number, y?: number) => {
          const { width, height } = probeRef.current.stage;
          const pt: HoldPoint | undefined =
            typeof x === "number" && typeof y === "number" ? { x, y, width, height } : undefined;
          probeRef.current.wheel.finish(!commit, pt);
        },
        mountSettings: (mounted: boolean) => setSettingsMounted(mounted),
        getState: () => ({
          display: probeRef.current.wheel.display,
          video: { ...videoStateRef.current },
          tempRate: probeRef.current.tempRate,
          lockedRate: probeRef.current.lockedRate,
          effectiveRate: probeRef.current.effectiveRate,
          lastVolume: probeRef.current.lastVolume,
          lastSeek: probeRef.current.lastSeek,
        }),
      },
    });
  }, []);

  const stageStyle = {
    position: "relative",
    width: `${stage.width}px`,
    height: `${stage.height}px`,
    overflow: "hidden",
    background: "#000",
    "--sat": `${stage.safe.top}px`,
    "--sar": `${stage.safe.right}px`,
    "--sab": `${stage.safe.bottom}px`,
    "--sal": `${stage.safe.left}px`,
  } as CSSProperties;

  return (
    <div className="plat-android">
      <div
        data-playback-surface
        className={`player-root${stage.rotated ? " fs-landscape" : ""}`}
        style={stageStyle}
      >
        <video ref={videoElRef} playsInline muted style={{ width: "100%", height: "100%" }} />
        {wheel.display && <PlaybackWheelOverlay {...wheel.display} transparency={stage.transparency} />}
      </div>
      {settingsMounted && (
        <div className="ios-page" style={{ padding: 12 }}>
          <PlaybackWheelSettings />
        </div>
      )}
    </div>
  );
}

createRoot(document.querySelector("#root")!).render(
  <AppProvider>
    <WheelHarness />
  </AppProvider>,
);
