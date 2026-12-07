import { lazy, Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import App from "./App";
import { api, isMobile, platform, type SubscriptionPreview, type SubscriptionSiteInput } from "../shared/api/api";
import { formatSourceImportError, formatUserError } from "../shared/api/errorFormat";
import { exitApp } from "../shared/lib/appLifecycle";
import { runBack, subscribeNativeBack, syncOhosBackIntercept, useHasBackConsumer } from "../shared/lib/back";
import { useEdgeSwipeBack } from "../shared/ui/hooks/useEdgeSwipeBack";
import { usePendingDeepLink } from "../shared/lib/deepLink";
import { installAndroidBrowserFetchBridge } from "../shared/lib/sourceBrowserFetch";
import { usePendingSourceFile, type PendingSourceFile } from "../shared/lib/sourceFileImport";
import { LiveSourceTransferProgress, SourceTransferSpinner } from "../shared/ui/SourceTransferProgressCard";
import { AppProvider, usePreferences, useSourceState, useToast } from "../shared/model/store";
import { checkAppUpdateInBackground, useAppUpdateDialog } from "../shared/model/appUpdater";
import { watchUpdateChecks } from "../shared/lib/updateSchedule";
import { formatI18nList, formatNamedError, N_, tr, useLocale } from "../shared/i18n";
import { syncNativeVerifyTitle } from "../shared/lib/systemTheme";
import { Button } from "../shared/ui/ios/controls";
import BrowserVerifyOverlay from "../shared/ui/BrowserVerifyOverlay";
import { DialogHeader, Modal, ToastHost } from "../shared/ui/ui";
import ErrorBoundary from "../shared/ui/ErrorBoundary";
import { notifySourceChanged } from "../shared/lib/sourceEvents";
import { initAutoLine, setAutoLineSupported } from "../shared/network/autoLine";

const DesktopWindowBar = lazy(() => import("./shell/DesktopWindowBar").then((module) => ({ default: module.DesktopWindowBar })));
const ResizeHandles = lazy(() => import("./shell/ResizeHandles"));
const QuickLanguageBar = lazy(() => import("../shared/ui/QuickLanguageBar"));
const Settings = lazy(() => import("../features/settings/Settings"));
const SourceOnboarding = lazy(() => import("./startup/SourceOnboarding"));
const SubscriptionPicker = lazy(() => import("../features/settings/SubscriptionPicker"));
const UpdateDialogHost = lazy(() => import("../features/settings/UpdateDialog"));
const OledBurnInGuard = lazy(() => import("../shared/ui/OledBurnInGuard"));

const supportsCssMax = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("top", "max(1px, 2px)");
function preSourceShellStyle(): CSSProperties | undefined {
  if (!isMobile) return undefined;
  const minBottom = platform === "android" ? "24px" : "16px";
  return (supportsCssMax
    ? {
        "--sat": "max(var(--native-sat, 0px), env(safe-area-inset-top, 0px), 12px)",
        "--sab": `max(var(--native-sab, 0px), env(safe-area-inset-bottom, 0px), ${minBottom})`,
        "--sal": "max(var(--native-sal, 0px), env(safe-area-inset-left, 0px))",
        "--sar": "max(var(--native-sar, 0px), env(safe-area-inset-right, 0px))",
      }
    : {
        "--sat": "var(--native-sat, 12px)",
        "--sab": `var(--native-sab, ${minBottom})`,
        "--sal": "var(--native-sal, 0px)",
        "--sar": "var(--native-sar, 0px)",
      }) as CSSProperties;
}

type ImportRequest = { kind: "link"; input: string } | { kind: "file"; file: PendingSourceFile };

function DeepLinkImportPrompt({
  link,
  clearLink,
  file,
  clearFile,
  onImported,
}: {
  link: string | null;
  clearLink: () => void;
  file: PendingSourceFile | null;
  clearFile: (id: string) => void;
  onImported: () => void;
}) {
  const [request, setRequest] = useState<ImportRequest | null>(null);
  useEffect(() => {
    if (request) return;
    if (link) setRequest({ kind: "link", input: link });
    else if (file) setRequest({ kind: "file", file });
  }, [request, link, file]);
  if (!request) return null;
  const clear = () => {
    if (request.kind === "file") clearFile(request.file.id);
    else clearLink();
    setRequest(null);
  };
  return <SourceImportPrompt
    key={request.kind === "file" ? `file:${request.file.id}` : `link:${request.input}`}
    input={request.kind === "file" ? request.file.input : request.input}
    file={request.kind === "file" ? request.file : undefined}
    onClose={clear} onImported={onImported}
  />;
}

function SourceImportPrompt({ input, file, onClose, onImported }: {
  input: string;
  file?: PendingSourceFile;
  onClose: () => void;
  onImported: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [showImporting, setShowImporting] = useState(false);
  const [error, setError] = useState("");
  const [subscription, setSubscription] = useState<SubscriptionPreview | null>(null);
  const busyRef = useRef(false);
  const autoStartedRef = useRef(false);

  const readError = !file?.error ? "" : file.error === "too_large"
    ? tr("app.theSourceFileExceedsTheSize")
    : file.error === "empty" ? tr("app.theSourceFileIsEmpty")
    : file.error === "invalid_json" ? tr("app.theFileIsNotAValid")
    : tr("app.failedToReadFile");
  const canImportFile = Boolean(file && !readError && (file.hasPayload || input));
  const autoFile = canImportFile;
  const close = useCallback(() => {
    setSubscription(null);
    setError("");
    onClose();
  }, [onClose]);
  const confirmImport = useCallback(async () => {
    if (busyRef.current || readError || (!file?.hasPayload && !input)) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = file?.hasPayload
        ? await api.sourceResolveFileImport(file.id, true)
        : await api.sourceResolveImport(input, true);
      if (res.kind === "subscription") {
        setSubscription(res.preview);
        return;
      }
      if (res.kind === "bundleImported") {
        const failedNote = res.failed.length > 0
          ? tr(
              "app.sitesFailedToImport",
              res.failed.length,
              formatI18nList(res.failed.map((f) => formatNamedError(f.name, formatSourceImportError(f.error).message))),
            )
          : "";
        if (!res.imported.length) {
          setError(failedNote || tr("common.failed"));
          return;
        }
        close();
        notifySourceChanged();
        toast(
          res.failed.length > 0
            ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
            : tr("app.importedVideoSources", res.imported.length),
          res.failed.length > 0 ? "info" : "ok",
        );
        onImported();
        return;
      }
      close();
      notifySourceChanged();
      toast(tr("common.importedV", res.summary.name, res.summary.version), "ok");
      onImported();
    } catch (e) {
      setError(formatSourceImportError(e).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [readError, file, input, close, toast, onImported]);
  useEffect(() => {
    if (!autoFile || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void confirmImport();
  }, [autoFile, confirmImport]);
  useEffect(() => {
    if (!autoFile || !busy || subscription || error) {
      setShowImporting(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setShowImporting(true), 200);
    return () => window.clearTimeout(timer);
  }, [autoFile, busy, subscription, error]);
  const confirmSubscription = async (items: SubscriptionSiteInput[]) => {
    if (busyRef.current || !items.length) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await api.sourceImportSubscription(items, true);
      if (!res.imported.length) {
        // 全部失败：留在订阅清单并展示失败原因，便于调整勾选后重试。
        setError(res.failed.length > 0
          ? tr(
              "app.sitesFailedToImport",
              res.failed.length,
              formatI18nList(res.failed.map((f) => formatNamedError(f.name, formatSourceImportError(f.error).message))),
            )
          : tr("common.failed"));
        return;
      }
      close();
      notifySourceChanged();
      toast(
        res.failed.length > 0
          ? tr("app.importedVideoSourcesFailed", res.imported.length, res.failed.length)
          : tr("app.importedVideoSources", res.imported.length),
        res.failed.length > 0 ? "info" : "ok",
      );
      onImported();
    } catch (e) {
      setError(formatUserError(e, N_("common.failed")));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (autoFile && !subscription && !error && !showImporting) return null;

  return (
    <Modal open onClose={() => { if (!busy) close(); }} label={tr("common.importSource")} width={subscription ? 480 : 420} dismissible={!busy}>
      {subscription ? (
        <div className="p-4 space-y-3">
          {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
          <LiveSourceTransferProgress kind="import" active={busy} />
          <Suspense fallback={null}>
            <SubscriptionPicker
              preview={subscription}
              busy={busy}
              onCancel={() => {
                if (file) close();
                else {
                  setSubscription(null);
                  setError("");
                }
              }}
              onConfirm={confirmSubscription}
            />
          </Suspense>
        </div>
      ) : (
        <>
          <DialogHeader title={tr("common.importSource")} onClose={close} closeDisabled={busy} />
          <div className="p-5 pt-4 space-y-3">
            <div className="select-text p-2.5 rounded-(--r-sm) bg-s3 text-[12px] text-on font-mono break-all max-h-28 overflow-y-auto">
              {file ? file.name : input}
            </div>
            {readError && <p role="alert" className="text-[12px] text-danger break-words">{readError}</p>}
            {error && <p role="alert" className="text-[12px] text-danger break-words">{error}</p>}
            <LiveSourceTransferProgress kind="import" active={busy} />
            <div className="flex gap-2 pt-1">
              <Button variant="secondary" disabled={busy} onClick={close} className="flex-1 h-9 rounded-(--r-ctl) text-[13px] pressable">{file ? tr("common.close") : tr("common.cancel")}</Button>
              {(!file || canImportFile) && (
                <Button variant="primary" disabled={busy || !!readError || (!canImportFile && !input)} onClick={() => void confirmImport()} className="flex-1 h-9 rounded-(--r-ctl) brand-grad text-[13px] font-semibold text-on-primary pressable disabled:opacity-50">
                  {busy ? (
                    <span className="inline-flex items-center justify-center gap-1.5">
                      <SourceTransferSpinner size="sm" tone="on-primary" />
                      <span>{tr("common.importing")}</span>
                    </span>
                  ) : file ? tr("common.retry") : tr("common.import")}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </Modal>
  );
}

function LazyUpdateDialogHost() {
  const open = useAppUpdateDialog() !== null;
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <UpdateDialogHost />
    </Suspense>
  );
}

function LazyOledBurnInGuard() {
  const { oledGuard } = usePreferences();
  if (!oledGuard) return null;
  return (
    <Suspense fallback={null}>
      <OledBurnInGuard enabled />
    </Suspense>
  );
}

function SourceGate() {
  const locale = useLocale();
  useEffect(() => {
    syncNativeVerifyTitle(tr("source.browserVerifyTitle"));
  }, [locale]);
  const { sourceState, activeSource, refreshSourceState } = useSourceState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [wide, setWide] = useState(() => window.innerWidth >= 600);
  const updateDialogOpen = useAppUpdateDialog() !== null;
  const [pendingDeepLink, clearPendingDeepLink] = usePendingDeepLink();
  const [pendingSourceFile, clearPendingSourceFile] = usePendingSourceFile();

  useEffect(() => watchUpdateChecks(checkAppUpdateInBackground), []);

  useEffect(() => installAndroidBrowserFetchBridge(), []);

  useEffect(() => {
    const onResize = () => setWide(window.innerWidth >= 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const readyForApp =
    sourceState === "unsupported" ||
    (sourceState !== null && Boolean(sourceState.activeSourceId));
  const showPreSource = sourceState !== null && sourceState !== "unsupported" && (!readyForApp || settingsOpen);

  const autoLineSupported =
    readyForApp && (sourceState === "unsupported" || Boolean(activeSource?.capabilities.lines));

  useEffect(() => {
    setAutoLineSupported(autoLineSupported);
    if (autoLineSupported) {
      initAutoLine();
    }
  }, [autoLineSupported]);

  const hasBackConsumer = useHasBackConsumer();
  const settingsLayerRef = useRef<HTMLDivElement>(null);
  const closePreSourceSettings = useCallback(() => {
    setSettingsOpen(false);
    refreshSourceState();
  }, [refreshSourceState]);
  useEdgeSwipeBack(settingsLayerRef, isMobile && showPreSource && settingsOpen, closePreSourceSettings);

  const preSourceBackRef = useRef<() => void>(() => {});
  preSourceBackRef.current = () => {
    if (runBack()) return;
    if (settingsOpen) {
      closePreSourceSettings();
      return;
    }
    if (platform === "android") {
      exitApp().catch(() => {});
    }
  };

  useEffect(() => {
    if (sourceState === null || !showPreSource) return undefined;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) {
        if (e.key === "Escape") t.blur();
        return;
      }
      if (e.key === "Escape") preSourceBackRef.current();
    };
    window.addEventListener("keydown", onKey);
    const unsubNative = subscribeNativeBack(platform, () => preSourceBackRef.current());
    return () => {
      window.removeEventListener("keydown", onKey);
      unsubNative();
    };
  }, [sourceState, showPreSource]);

  useEffect(() => {
    if (sourceState === null || !showPreSource) return;
    syncOhosBackIntercept(platform, hasBackConsumer || settingsOpen);
  }, [sourceState, showPreSource, hasBackConsumer, settingsOpen]);

  if (sourceState === null) return null;
  return (
    <>
      {showPreSource ? (
        <div className={`fixed inset-0 ${isMobile ? "bg-bg" : "flex flex-col bg-canvas win-root"} plat-${platform}`} style={preSourceShellStyle()}>
          {!isMobile && (
            <Suspense fallback={<div className="win-titlebar shrink-0 w-full" aria-hidden />}>
              <DesktopWindowBar />
            </Suspense>
          )}
          <div className={isMobile ? "absolute inset-0" : "relative flex-1 min-h-0 overflow-hidden bg-bg"}>
            {!readyForApp && (
              <div
                className={`absolute inset-0 ${settingsOpen ? "ios-layer-hidden" : ""}`}
                aria-hidden={settingsOpen || undefined}
                inert={settingsOpen || undefined}
              >
                <Suspense fallback={null}>
                  <SourceOnboarding
                    state={sourceState}
                    onChanged={refreshSourceState}
                    onOpenSettings={() => setSettingsOpen(true)}
                  />
                </Suspense>
              </div>
            )}
            {settingsOpen && (
              <div ref={settingsLayerRef} className="absolute inset-0 bg-bg z-10">
                <Suspense fallback={null}>
                  <Settings wide={wide} onBack={closePreSourceSettings} />
                </Suspense>
              </div>
            )}
            <Suspense fallback={null}>
              <QuickLanguageBar
                surface="launch"
                suppressed={settingsOpen || updateDialogOpen || Boolean(pendingDeepLink || pendingSourceFile)}
              />
            </Suspense>
            <ToastHost />
          </div>
          {!isMobile && (platform === "windows" || platform === "linux") && (
            <Suspense fallback={null}>
              <ResizeHandles />
            </Suspense>
          )}
        </div>
      ) : (
        <ErrorBoundary name="app-shell" edition="standard">
          <App />
        </ErrorBoundary>
      )}
      <LazyUpdateDialogHost />
      <DeepLinkImportPrompt
        link={pendingDeepLink}
        clearLink={clearPendingDeepLink}
        file={pendingSourceFile}
        clearFile={clearPendingSourceFile}
        onImported={refreshSourceState}
      />
      <LazyOledBurnInGuard />
      {!isMobile && <BrowserVerifyOverlay />}
    </>
  );
}

/** Account restore, line probes and content requests begin only after agreement and source activation. */
export default function AcceptedApp() {
  return <AppProvider><SourceGate /></AppProvider>;
}
