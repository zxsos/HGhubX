import { useCallback, useEffect, useRef, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { triggerHaptic } from "../../shared/lib/haptics";
import {
  clampSleepMinutes,
  clearSleepTimer,
  extendSleepTimer,
  formatSleepRemaining,
  setSleepTimerEndOfEpisode,
  setSleepTimerMinutes,
  SLEEP_TIMER_PRESETS,
  sleepTimerActionKind,
  useSleepTimer,
} from "../../shared/model/sleepTimer";
import { useToast } from "../../shared/model/store";
import { IMoon } from "../../shared/ui/icons";
import { Button, Input } from "../../shared/ui/ios/controls";

const HOLD_DELAY_MS = 350;
const HOLD_REPEAT_MS = 95;
const DEFAULT_CUSTOM_MINS = 25;

export function describeSleepTimerStatus(
  sleep: ReturnType<typeof useSleepTimer>,
): string {
  const action = sleepTimerActionKind();
  if (sleep.mode === "countdown") {
    const rem = formatSleepRemaining(sleep.remainingMs);
    return action === "exit"
      ? tr("sleepTimer.remainingExit", rem)
      : action === "background"
        ? tr("sleepTimer.remainingBackground", rem)
        : tr("sleepTimer.remainingPause", rem);
  }
  if (sleep.mode === "episode") {
    return action === "exit"
      ? tr("sleepTimer.afterEpisodeExit")
      : action === "background"
        ? tr("sleepTimer.afterEpisodeBackground")
        : tr("sleepTimer.afterEpisodePause");
  }
  return action === "exit"
    ? tr("sleepTimer.descExit")
    : action === "background"
      ? tr("sleepTimer.descBackground")
      : tr("sleepTimer.descPause");
}

export default function SleepTimerSetting() {
  const sleep = useSleepTimer();
  const toast = useToast();
  const activePreset = sleep.mode === "countdown" && (SLEEP_TIMER_PRESETS as readonly number[]).includes(sleep.durationMinutes)
    ? sleep.durationMinutes
    : null;
  const isCustomActive = sleep.mode === "countdown" && activePreset === null;
  const [customDraft, setCustomDraft] = useState(() => String(isCustomActive ? sleep.durationMinutes : DEFAULT_CUSTOM_MINS));
  const [showCustom, setShowCustom] = useState(false);

  const parsedCustom = clampSleepMinutes(Number(customDraft.trim()) || DEFAULT_CUSTOM_MINS);
  const customRef = useRef(parsedCustom);
  customRef.current = parsedCustom;
  const holdTimerRef = useRef<number | null>(null);
  const repeatTimerRef = useRef<number | null>(null);
  const holdFiredRef = useRef(false);

  const stopHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    if (repeatTimerRef.current !== null) {
      window.clearInterval(repeatTimerRef.current);
      repeatTimerRef.current = null;
    }
  }, []);

  useEffect(() => stopHold, [stopHold]);

  const stepCustom = useCallback((delta: number) => {
    const next = clampSleepMinutes(customRef.current + delta);
    if (next === customRef.current) {
      stopHold();
      return;
    }
    customRef.current = next;
    setCustomDraft(String(next));
  }, [stopHold]);

  const beginHold = (delta: number) => (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    if ((delta < 0 && customRef.current <= 1) || (delta > 0 && customRef.current >= 480)) return;
    holdFiredRef.current = false;
    stopHold();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      holdFiredRef.current = true;
      stepCustom(delta);
      repeatTimerRef.current = window.setInterval(() => {
        if ((delta < 0 && customRef.current <= 1) || (delta > 0 && customRef.current >= 480)) {
          stopHold();
          return;
        }
        stepCustom(delta);
      }, HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const clickStep = (delta: number) => () => {
    if (holdFiredRef.current) {
      holdFiredRef.current = false;
      return;
    }
    stepCustom(delta);
  };

  const pickOff = () => {
    triggerHaptic("tap");
    clearSleepTimer();
    setShowCustom(false);
    toast(tr("sleepTimer.cancelled"), "info", "sleep-timer");
  };

  const pickEpisode = () => {
    triggerHaptic("tap");
    setSleepTimerEndOfEpisode();
    setShowCustom(false);
    toast(tr("sleepTimer.setEpisode"), "ok", "sleep-timer");
  };

  const pickMinutes = (mins: number) => {
    triggerHaptic("tap");
    const clamped = clampSleepMinutes(mins);
    setSleepTimerMinutes(clamped);
    setShowCustom(false);
    toast(tr("sleepTimer.setMinutes", clamped), "ok", "sleep-timer");
  };

  const handleExtend = () => {
    triggerHaptic("tap");
    const next = extendSleepTimer(15);
    toast(tr("sleepTimer.extended", formatSleepRemaining(next.remainingMs)), "ok", "sleep-timer");
  };

  const commitCustom = () => {
    const parsed = Number(customDraft.trim());
    if (!Number.isFinite(parsed) || parsed < 1) return;
    pickMinutes(parsed);
  };

  const toggleCustom = () => {
    setShowCustom((prev) => {
      const next = !prev;
      if (next && !customDraft.trim()) {
        setCustomDraft(String(isCustomActive ? sleep.durationMinutes : DEFAULT_CUSTOM_MINS));
      }
      return next;
    });
  };

  const customCh = Math.max(1.25, (customDraft.length || 1) + 0.35);

  return (
    <div className="ios-settings-row flex-wrap sleep-timer-setting-row">
      <span className="ios-setting-icon" aria-hidden="true"><IMoon size={16} /></span>
      <div className="flex-1 min-w-[140px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
          <span className="text-[14px] text-on">{tr("sleepTimer.title")}</span>
          {sleep.mode === "episode" && (
            <span className="sleep-timer-live-pill">{tr("sleepTimer.afterEpisodeShort")}</span>
          )}
        </div>
        <div className="text-[12px] text-mut">{describeSleepTimerStatus(sleep)}</div>
      </div>
      {sleep.mode === "countdown" && (
        <div className="sleep-timer-live-group">
          <span className="sleep-timer-live-time">{formatSleepRemaining(sleep.remainingMs)}</span>
          <Button type="button" onClick={handleExtend} className="sleep-timer-extend-btn">
            {tr("sleepTimer.extend15")}
          </Button>
        </div>
      )}
      <div className="basis-full pt-1 min-w-0">
        <div className="sleep-timer-track scroll-x" data-tab-swipe-ignore="true" role="group" aria-label={tr("sleepTimer.title")}>
          <div className="sleep-timer-track-items">
            <Button type="button" aria-pressed={!showCustom && sleep.mode === "off"} onClick={pickOff} className="sleep-timer-track-btn">
              {tr("common.off")}
            </Button>
            <Button type="button" aria-pressed={!showCustom && sleep.mode === "episode"} onClick={pickEpisode} className="sleep-timer-track-btn">
              {tr("sleepTimer.afterEpisode")}
            </Button>
            {SLEEP_TIMER_PRESETS.map((mins) => (
              <Button key={mins} type="button" aria-pressed={!showCustom && activePreset === mins} onClick={() => pickMinutes(mins)} className="sleep-timer-track-btn">
                {tr("sleepTimer.minutesShort", mins)}
              </Button>
            ))}
            <Button type="button" aria-pressed={showCustom || isCustomActive} onClick={toggleCustom} className="sleep-timer-track-btn">
              {tr("sleepTimer.custom")}
            </Button>
          </div>
        </div>
      </div>
      {showCustom && (
        <div className="basis-full flex flex-wrap items-center gap-2 pt-1 sleep-timer-custom-row">
          <div className="ios-skip-seconds-editor sleep-timer-custom-stepper">
            <Button
              type="button"
              aria-label={tr("sleepTimer.decreaseBy5")}
              disabled={parsedCustom <= 1}
              onPointerDown={beginHold(-5)}
              onPointerUp={stopHold}
              onPointerLeave={stopHold}
              onPointerCancel={stopHold}
              onClick={clickStep(-5)}
              className="ios-skip-seconds-step"
            >
              {"\u22125"}
            </Button>
            <label className="ios-skip-seconds-entry">
              <Input
                type="text"
                inputMode="numeric"
                value={customDraft}
                aria-label={tr("sleepTimer.custom")}
                style={{ width: `${customCh}ch` }}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setCustomDraft(e.target.value.replace(/[^\d]/g, "").slice(0, 3))}
                onBlur={() => {
                  const trimmed = customDraft.trim();
                  setCustomDraft(String(trimmed ? clampSleepMinutes(Number(trimmed)) : DEFAULT_CUSTOM_MINS));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitCustom();
                  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    const delta = (e.shiftKey ? 1 : 5) * (e.key === "ArrowUp" ? 1 : -1);
                    stepCustom(delta);
                    requestAnimationFrame(() => e.currentTarget.select());
                  }
                }}
                className="skip-secs-input"
              />
              <span className="ios-skip-seconds-unit" aria-hidden="true">{tr("sleepTimer.unitMin")}</span>
            </label>
            <Button
              type="button"
              aria-label={tr("sleepTimer.increaseBy5")}
              disabled={parsedCustom >= 480}
              onPointerDown={beginHold(5)}
              onPointerUp={stopHold}
              onPointerLeave={stopHold}
              onPointerCancel={stopHold}
              onClick={clickStep(5)}
              className="ios-skip-seconds-step"
            >
              +5
            </Button>
          </div>
          <Button
            type="button"
            variant="primary"
            disabled={!customDraft.trim() || Number(customDraft.trim()) < 1}
            onClick={commitCustom}
            className={isMobile ? "min-h-[52px] px-5 text-[13.5px] font-semibold" : "min-h-[36px] h-[36px] px-4 text-[13px] font-semibold"}
          >
            {tr("sleepTimer.apply")}
          </Button>
        </div>
      )}
    </div>
  );
}
