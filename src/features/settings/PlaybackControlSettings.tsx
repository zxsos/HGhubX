import type { ReactNode } from "react";
import { isMobile } from "../../shared/api/api";
import { tr } from "../../shared/i18n";
import { PLAYBACK_BUTTONS, type PlaybackButton } from "../../shared/model/playbackWheel";
import { useStore } from "../../shared/model/store";
import { IBoltF, IComment, IExpand, IHeart, IList, ILockF, IMore, IStar, IVertSwap, IVolMute } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Toggle } from "../../shared/ui/ui";
import PlaybackWheelSettings from "./PlaybackWheelSettings";

const ICONS: Record<PlaybackButton, ReactNode> = {
  like: <IHeart size={16} />,
  favorite: <IStar size={16} />,
  comments: <IComment size={16} />,
  settings: <IMore size={16} />,
  mute: <IVolMute size={16} />,
  episodePicker: <IList size={16} />,
  swipeEpisode: <IVertSwap size={16} />,
  fullscreen: <IExpand size={16} />,
  rate: <IBoltF size={16} />,
  lockControls: <ILockF size={16} />,
};

function wheelCount(slots: ReadonlyArray<{ action: string | null }>, id: PlaybackButton) {
  return slots.reduce((count, slot) => count + (slot.action === id ? 1 : 0), 0);
}

/**
 * Screen controls and wheel actions are intentionally independent. A control
 * may stay on the screen, move to the wheel, or be available in both places.
 */
export default function PlaybackControlSettings() {
  const {
    hiddenPlaybackButtons, setHiddenPlaybackButtons,
    playbackWheelEnabled, setPlaybackWheelEnabled,
    playbackWheel, playbackWheelLandscape, playbackWheelSplit,
  } = useStore();
  const customizableChrome = isMobile;
  const hidden = new Set(hiddenPlaybackButtons);
  const setScreenVisible = (id: PlaybackButton, visible: boolean) => {
    const next = new Set(hiddenPlaybackButtons);
    if (visible) next.delete(id); else next.add(id);
    setHiddenPlaybackButtons([...next]);
  };

  return <div className="playback-control-settings">
    <div className="ios-settings-row">
      <span className="ios-setting-icon" aria-hidden="true"><IBoltF size={16} /></span>
      <div className="flex-1 min-w-0">
        <div className="text-[14px] text-on">{tr("播放轮盘")}</div>
        <div className="text-[12px] text-mut">{tr("长按唤出轮盘；关闭后恢复长按调速并显示全部画面按钮")}</div>
      </div>
      <Toggle desktop on={playbackWheelEnabled} onChange={setPlaybackWheelEnabled} label={tr("播放轮盘")} />
    </div>
    {playbackWheelEnabled && <>
      <PlaybackWheelSettings />
      {customizableChrome && <>
        <div className="playback-control-heading text-[13px] text-mut">{tr("画面按钮")}</div>
        {PLAYBACK_BUTTONS.map(button => {
          const count = wheelCount(playbackWheel, button.id);
          const landscapeCount = wheelCount(playbackWheelLandscape, button.id);
          const placement = !count && !landscapeCount
            ? tr("轮盘未配置")
            : playbackWheelSplit
              ? tr("竖屏 {0} 处 · 横屏 {1} 处", count, landscapeCount)
              : tr("轮盘已配置 {0} 处", count);
          return <div className="ios-settings-row playback-control-setting" key={button.id}>
            <span className="ios-setting-icon" aria-hidden="true">{ICONS[button.id]}</span>
            <div className="flex-1 min-w-0">
              <div className="text-[14px] text-on">{tr(button.label)}</div>
              <div className="playback-control-placement text-[12px] text-mut">{placement}</div>
            </div>
            <Toggle desktop on={!hidden.has(button.id)} onChange={value => setScreenVisible(button.id, value)} label={tr("在画面显示：{0}", tr(button.label))} />
          </div>;
        })}
        <div className="playback-control-actions">
          <Button variant="secondary" className="min-h-[44px] flex-1" disabled={hidden.size === 0} onClick={() => setHiddenPlaybackButtons([])}>
            {tr("恢复画面按钮")}
          </Button>
        </div>
      </>}
    </>}
  </div>;
}
