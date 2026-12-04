import type { CSSProperties } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { GuideFrame } from "../../shared/ui/ios/overlays";
import { IChevR, IPauseF } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { SIDE_ZONE_FRACTION, TAP_JUMP_SECS } from "./mobileHold";
import "../../styles/mobile-hold-guide.css";

export default function MobileHoldGuide({ open, onClose, bottomInset, mode }: {
  open: boolean; onClose: () => void; bottomInset: number; mode: "wheel" | "classic" | "none";
}) {
  const title = tr("播放手势");
  return <GuideFrame open={open} onClose={onClose} label={title}>
    <div className="mobile-hold-guide" data-mobile-hold-guide
      style={{
        "--gesture-guide-side": `${SIDE_ZONE_FRACTION * 100}%`,
        "--hold-guide-bottom": `${Math.max(0, bottomInset)}px`,
      } as CSSProperties}
      onContextMenu={event => event.preventDefault()}>
      <h2>{title}</h2>
      <div className="mobile-hold-guide-regions">
        <div className="mobile-hold-guide-zone">
          <IChevR size={24} className="rotate-180" aria-hidden="true" />
          <strong>{tr("双击后退 {0} 秒", TAP_JUMP_SECS)}</strong>
        </div>
        <div className="mobile-hold-guide-zone">
          <IPauseF size={23} aria-hidden="true" />
          <strong>{tr("双击暂停／播放")}</strong>
        </div>
        <div className="mobile-hold-guide-zone">
          <IChevR size={24} aria-hidden="true" />
          <strong>{tr("双击前进 {0} 秒", TAP_JUMP_SECS)}</strong>
        </div>
        {mode !== "none" && <p className="mobile-hold-guide-speed">
          {mode === "wheel" ? tr("长按打开轮盘，拖动选择，松手确认") : tr("长按加速，左右滑调速，上滑锁定")}
        </p>}
      </div>
      <div className="mobile-hold-guide-footer">
        <Button className="mobile-hold-guide-done" onClick={onClose} data-autofocus>{tr("知道了")}</Button>
      </div>
    </div>
  </GuideFrame>;
}
