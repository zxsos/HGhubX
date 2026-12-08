import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isMobile } from "../api/api";
import { tr, useLocale } from "../i18n";
import { Button } from "./ios/controls";
import { DialogHeader, Modal } from "./ui";

type VerifyUiEvent = {
  open?: boolean;
  title?: string;
};

/**
 * 桌面端安全验证联袂遮罩组件：
 * 当隔离验证小窗打开时，在主窗呈现与 HGhubX 一致的毛玻璃遮罩与状态卡片，
 * 避免系统切焦后验证窗被遮挡找不到；验证完成开始跳转时由 Rust 0ms 静默关闭。
 */
export default function BrowserVerifyOverlay() {
  useLocale();
  const [state, setState] = useState<{ open: boolean; title: string }>({ open: false, title: "" });

  useEffect(() => {
    if (isMobile || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return undefined;
    }
    let alive = true;
    let unlisten: UnlistenFn | null = null;
    void listen<VerifyUiEvent>("hg:browser-verify-state", (event) => {
      if (!alive) return;
      const payload = event.payload;
      if (!payload || typeof payload !== "object") return;
      if (payload.open === true) {
        setState({
          open: true,
          title: typeof payload.title === "string" ? payload.title.trim() : "",
        });
      } else {
        setState({ open: false, title: "" });
      }
    }).then((fn) => {
      if (alive) {
        unlisten = fn;
      } else {
        fn();
      }
    }).catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  if (isMobile || !state.open) return null;

  const focusWindow = () => {
    void invoke("browser_verify_focus").catch(() => {});
  };
  const cancelVerify = () => {
    setState({ open: false, title: "" });
    void invoke("browser_verify_cancel").catch(() => {});
  };

  return (
    <Modal open onClose={cancelVerify} dismissible={false} label={tr("source.browserVerifyTitle")} width={360}>
      <DialogHeader
        title={tr("source.browserVerifyTitle")}
        subtitle={state.title ? tr("source.browserVerifyInProgress", state.title) : undefined}
        onClose={cancelVerify}
      />
      <div className="p-4 flex flex-col gap-3">
        <div className="flex items-center justify-center py-2" aria-hidden>
          <span className="inline-flex h-11 w-11 items-center justify-center rounded-full bg-s2 text-on">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 3l7 3v5c0 4.5-2.9 8.4-7 10-4.1-1.6-7-5.5-7-10V6l7-3z" />
              <path d="M9.5 12.2l1.8 1.8 3.6-3.8" />
            </svg>
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <Button variant="secondary" className="flex-1" onClick={cancelVerify}>
            {tr("source.browserVerifyCancel")}
          </Button>
          <Button variant="primary" className="flex-1" onClick={focusWindow}>
            {tr("source.browserVerifyFocusWindow")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
