import { useEffect } from "react";
import { Button } from "../../shared/ui/ios/controls";
import { Modal } from "../../shared/ui/ui";
import { IClose } from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";

type ShortcutRow = {
  keys: readonly string[];
  label: string;
};

type ShortcutGroup = {
  title: string;
  rows: ShortcutRow[];
};

type Props = {
  open: boolean;
  onClose: () => void;
  isDesktop: boolean;
  mode: "home" | "context";
  kind: "video" | "post";
  hasVideoUrl: boolean;
  canPlay: boolean;
  canSearch: boolean;
  canComments: boolean;
  canEpisodes: boolean;
};

export default function KeyboardShortcutsModal({
  open, onClose, isDesktop, mode, kind, hasVideoUrl,
  canPlay, canSearch, canComments, canEpisodes,
}: Props) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, onClose]);

  const playbackRows: ShortcutRow[] = [];
  if (canPlay) {
    playbackRows.push(
      { keys: ["Space", "K"], label: tr("播放 / 暂停") },
      { keys: ["←", "→"], label: tr("快退 / 快进 5 秒") },
      { keys: ["[", "]"], label: tr("减速 / 加速") },
      { keys: ["R"], label: tr("重播本集") },
      { keys: ["M"], label: tr("静音 / 取消静音") },
    );
    if (isDesktop) {
      playbackRows.push({ keys: ["Shift+↑", "Shift+↓"], label: tr("调高 / 调低音量") });
    }
  }
  playbackRows.push({ keys: ["F"], label: tr("全屏 / 退出全屏") });
  if (isDesktop) {
    playbackRows.push({ keys: ["T"], label: tr("影院模式") });
  }

  const browseRows: ShortcutRow[] = [
    { keys: ["↑", "↓"], label: tr("上一个 / 下一个") },
    { keys: ["D"], label: kind === "post" && !hasVideoUrl ? tr("图文详情") : tr("详情面板") },
  ];
  if (kind === "video" && canEpisodes) {
    browseRows.push({ keys: ["E"], label: tr("选集面板") });
  }
  if (canComments) {
    browseRows.push({ keys: ["C"], label: tr("评论面板") });
  }
  browseRows.push(
    { keys: ["L"], label: tr("点赞") },
    { keys: ["S"], label: tr("收藏") },
  );
  if (canSearch) {
    browseRows.push({ keys: ["/"], label: mode === "context" ? tr("页内搜索") : tr("搜索") });
  }
  browseRows.push(
    { keys: ["Esc"], label: tr("关闭面板 / 返回") },
    { keys: ["?"], label: tr("键盘快捷键") },
  );

  const groups: ShortcutGroup[] = [
    { title: tr("播放控制"), rows: playbackRows },
    { title: tr("浏览与面板"), rows: browseRows },
  ];

  return (
    <Modal open={open} onClose={onClose} width={460} label={tr("键盘快捷键")}>
      <div className="shortcuts-modal">
        <header className="shortcuts-modal-header">
          <h2>{tr("键盘快捷键")}</h2>
          <Button type="button" onClick={onClose} aria-label={tr("关闭")} className="ios-icon-button">
            <IClose size={16} />
          </Button>
        </header>
        <div className="shortcuts-modal-body scroll-y">
          {groups.map((group) => (
            <section key={group.title} className="shortcuts-group">
              <h3>{group.title}</h3>
              <ul className="shortcuts-list">
                {group.rows.map((row) => (
                  <li key={row.label} className="shortcuts-row">
                    <span className="shortcuts-label">{row.label}</span>
                    <span className="shortcuts-keys">
                      {row.keys.map((keyCap) => (
                        <kbd key={keyCap} className="shortcuts-kbd">{keyCap}</kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </Modal>
  );
}
