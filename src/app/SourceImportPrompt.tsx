import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { api, type SubscriptionPreview, type SubscriptionSiteInput } from "../shared/api/api";
import { formatSourceImportError, formatUserError } from "../shared/api/errorFormat";
import type { PendingSourceFile } from "../shared/lib/sourceFileImport";
import { LiveSourceTransferProgress, SourceTransferSpinner } from "../shared/ui/SourceTransferProgressCard";
import { useToast } from "../shared/model/store";
import { formatI18nList, formatNamedError, N_, tr } from "../shared/i18n";
import { Button } from "../shared/ui/ios/controls";
import { DialogHeader, Modal } from "../shared/ui/ui";
import { notifySourceChanged } from "../shared/lib/sourceEvents";

const SubscriptionPicker = lazy(() => import("../features/settings/SubscriptionPicker"));

export default function SourceImportPrompt({ input, file, onClose, onImported }: {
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
