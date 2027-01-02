import { useCallback, useEffect, useRef, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { IClock } from "../../shared/ui/icons";
import { Button, Input, SegmentedControl } from "../../shared/ui/ios/controls";
import { usePreferences } from "../../shared/model/store";
import { tr } from "../../shared/i18n";

const PRESETS = [0, 30, 60, 90, 120] as const;
const HOLD_DELAY_MS = 350;
const HOLD_REPEAT_MS = 95;

function clamp(raw: number): number {
  return Number.isFinite(raw) && raw > 0 ? Math.min(600, Math.round(raw)) : 0;
}

function SkipSecondsRow({
  title,
  subtitle,
  value,
  decreaseLabel,
  increaseLabel,
  onChange,
}: {
  title: string;
  subtitle: string;
  value: number;
  decreaseLabel: string;
  increaseLabel: string;
  onChange: (secs: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const valueRef = useRef(value);
  valueRef.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const holdTimerRef = useRef<number | null>(null);
  const repeatTimerRef = useRef<number | null>(null);
  const holdFiredRef = useRef(false);

  useEffect(() => { setDraft(String(value)); }, [value]);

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

  const stepBy = useCallback((delta: number) => {
    const next = clamp(valueRef.current + delta);
    if (next === valueRef.current) {
      stopHold();
      return;
    }
    valueRef.current = next;
    onChangeRef.current(next);
  }, [stopHold]);

  const beginHold = (delta: number) => (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return;
    if ((delta < 0 && valueRef.current <= 0) || (delta > 0 && valueRef.current >= 600)) return;
    holdFiredRef.current = false;
    stopHold();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      holdFiredRef.current = true;
      stepBy(delta);
      repeatTimerRef.current = window.setInterval(() => {
        if ((delta < 0 && valueRef.current <= 0) || (delta > 0 && valueRef.current >= 600)) {
          stopHold();
          return;
        }
        stepBy(delta);
      }, HOLD_REPEAT_MS);
    }, HOLD_DELAY_MS);
  };

  const clickStep = (delta: number) => () => {
    if (holdFiredRef.current) {
      holdFiredRef.current = false;
      return;
    }
    stepBy(delta);
  };

  const commit = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      onChange(0);
      setDraft("0");
      return;
    }
    const parsed = clamp(Number(trimmed));
    onChange(parsed);
    setDraft(String(parsed));
  };

  const inputCh = Math.max(1.25, (draft.length || 1) + 0.35);

  return (
    <div className="ios-settings-row ios-skip-seconds-row">
      <span className="ios-setting-icon" aria-hidden="true"><IClock size={16} /></span>
      <div className="min-w-0">
        <div className="text-[14px] text-on">{title}</div>
        <div className="text-[12px] text-mut">{subtitle}</div>
      </div>
      <div className="ios-skip-seconds-editor">
        <Button
          type="button"
          aria-label={decreaseLabel}
          disabled={value <= 0}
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
            aria-label={title}
            value={draft}
            data-zero={value === 0 ? "true" : undefined}
            style={{ width: `${inputCh}ch` }}
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => {
              const digits = e.target.value.replace(/[^\d]/g, "").slice(0, 3);
              setDraft(digits);
              if (digits) onChange(clamp(Number(digits)));
            }}
            onBlur={() => commit(draft)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commit(draft);
              } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                e.preventDefault();
                const delta = (e.shiftKey ? 1 : 5) * (e.key === "ArrowUp" ? 1 : -1);
                stepBy(delta);
                requestAnimationFrame(() => e.currentTarget.select());
              }
            }}
            className="skip-secs-input"
          />
          <span className="ios-skip-seconds-unit" aria-hidden="true">{tr("settings.s2")}</span>
        </label>
        <Button
          type="button"
          aria-label={increaseLabel}
          disabled={value >= 600}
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
      <SegmentedControl
        className={`ios-skip-seconds-presets${isMobile ? "" : " is-compact"}`}
        aria-label={tr("settings.presets", title)}
        activeIndex={PRESETS.indexOf(value as typeof PRESETS[number])}
      >
        {PRESETS.map((secs) => (
          <Button
            key={secs}
            type="button"
            aria-pressed={value === secs}
            onClick={() => onChange(secs)}
          >
            {secs === 0 ? tr("common.off") : tr("settings.s", secs)}
          </Button>
        ))}
      </SegmentedControl>
    </div>
  );
}

/** Settings-only custom intro/outro skip controls. */
export default function SkipIntroOutroSetting() {
  const { autoplayMode, skipIntroSecs, setSkipIntroSecs, skipOutroSecs, setSkipOutroSecs } = usePreferences();
  return (
    <>
      <SkipSecondsRow
        title={tr("settings.skipIntro")}
        subtitle={skipIntroSecs > 0
          ? tr("settings.autoSkipTheFirstSNot", skipIntroSecs)
          : tr("settings.autoSkipIntroOnStart0s")}
        value={skipIntroSecs}
        decreaseLabel={tr("settings.decreaseIntroSkipBy5Seconds")}
        increaseLabel={tr("settings.increaseIntroSkipBy5Seconds")}
        onChange={setSkipIntroSecs}
      />
      <SkipSecondsRow
        title={tr("settings.skipOutro")}
        subtitle={autoplayMode === "off" ? tr("feed.autoplay.outroDisabled") : skipOutroSecs > 0
          ? tr("settings.advanceToNextEpisodeSBefore", skipOutroSecs)
          : tr("settings.autoAdvanceNearEpisodeEnd0s")}
        value={skipOutroSecs}
        decreaseLabel={tr("settings.decreaseOutroSkipBy5Seconds")}
        increaseLabel={tr("settings.increaseOutroSkipBy5Seconds")}
        onChange={setSkipOutroSecs}
      />
    </>
  );
}
