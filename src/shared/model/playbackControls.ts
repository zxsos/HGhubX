import { N_ } from "../i18n";

export type PlaybackButtonMeta = {
  id: PlaybackButton;
  label: string;
  hint: string;
  alwaysVisible?: true;
};

/**
 * Mobile Feed on-screen controls that users can show or hide independently.
 * 「更多」(`settings`) is locked always-visible so hidden actions remain reachable
 * inside the Quick Control Center.
 */
export const PLAYBACK_BUTTONS = [
  { id: "like", label: N_("点赞"), hint: N_("竖屏右侧栏，隐藏后可在「更多」触发") },
  { id: "favorite", label: N_("收藏"), hint: N_("竖屏右侧栏，隐藏后可在「更多」触发") },
  { id: "comments", label: N_("评论"), hint: N_("竖屏右侧栏，隐藏后可在「更多」触发") },
  { id: "episodePicker", label: N_("选集"), hint: N_("竖屏底栏与全屏底栏，隐藏后可在「更多」触发") },
  { id: "mute", label: N_("静音"), hint: N_("竖屏底栏与全屏右上角，隐藏后可在「更多」触发") },
  { id: "swipeEpisode", label: N_("上下划切集"), hint: N_("竖屏底栏，隐藏后可在「更多」触发") },
  { id: "fullscreen", label: N_("全屏"), hint: N_("竖屏底栏与全屏底栏，隐藏后可在「更多」触发") },
  { id: "rate", label: N_("倍速"), hint: N_("全屏底栏，隐藏后仍可长按画面或在「更多」调整") },
  { id: "lockControls", label: N_("锁定屏幕"), hint: N_("全屏右上角与清屏侧边，隐藏后可在「更多」触发") },
  { id: "settings", label: N_("更多"), hint: N_("始终保留，避免隐藏按钮后无法找回"), alwaysVisible: true },
] as const;

export type PlaybackButton = (typeof PLAYBACK_BUTTONS)[number]["id"];

export const MINIMAL_HIDDEN_PLAYBACK_BUTTONS: readonly PlaybackButton[] = [
  "like",
  "favorite",
  "comments",
  "episodePicker",
  "mute",
  "swipeEpisode",
  "rate",
  "lockControls",
];

const playbackButtonIds = new Set<string>(PLAYBACK_BUTTONS.map(({ id }) => id));
const alwaysVisibleIds = new Set<string>(
  PLAYBACK_BUTTONS.filter(button => "alwaysVisible" in button && button.alwaysVisible).map(({ id }) => id),
);

export function isPlaybackButtonAlwaysVisible(id: PlaybackButton): boolean {
  return alwaysVisibleIds.has(id);
}

export function normalizeHiddenPlaybackButtons(raw: unknown): PlaybackButton[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(
    (value): value is PlaybackButton =>
      typeof value === "string" && playbackButtonIds.has(value) && !alwaysVisibleIds.has(value),
  ))];
}
