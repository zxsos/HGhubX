import { useEffect, useId, useState } from "react";
import { api, isMobile, type SourceCookieStatus } from "../../shared/api/api";
import { formatUserError } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";
import { pasteText } from "../../shared/lib/clipboard";
import { useToast } from "../../shared/model/store";
import { Button, Surface, TextArea } from "../../shared/ui/ios/controls";

const BUTTON = isMobile ? "min-h-11 text-[13px] font-medium" : "min-h-[38px] text-[13px] font-medium";

export function SourceSiteAccessPanel({ sourceId }: { sourceId: string }) {
  const inputId = useId();
  const toast = useToast();
  const [status, setStatus] = useState<SourceCookieStatus | null>(null);
  const [draft, setDraft] = useState("");
  const [busyAction, setBusyAction] = useState<"" | "verify" | "import" | "clear">("");
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setError("");
    setStatus(null);
    void api
      .sourceCookieStatus(sourceId)
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((err) => {
        if (!cancelled) setError(formatUserError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [sourceId]);

  const busy = busyAction !== "";

  const handleVerify = async () => {
    if (busy) return;
    setBusyAction("verify");
    setError("");
    try {
      const res = await api.sourceVerifySite(sourceId);
      setStatus(res.status);
      toast(
        res.nativeVerified
          ? tr("source.siteAccessVerifyPassed")
          : tr("source.siteAccessVerifyPassedBrowser"),
        "ok",
      );
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handlePaste = async () => {
    try {
      const text = await pasteText();
      if (text) {
        setDraft(text);
        setError("");
      }
    } catch (err) {
      toast(formatUserError(err), "info");
    }
  };

  const handleImport = async () => {
    if (busy || !draft.trim()) return;
    setBusyAction("import");
    setError("");
    try {
      const next = await api.sourceImportCookies(sourceId, draft);
      setStatus(next);
      setDraft("");
      toast(tr("source.siteAccessImported", next.manualCount), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const handleClear = async () => {
    if (busy) return;
    setBusyAction("clear");
    setError("");
    try {
      const next = await api.sourceClearCookies(sourceId);
      setStatus(next);
      toast(tr("source.siteAccessCleared"), "ok");
    } catch (err) {
      setError(formatUserError(err));
    } finally {
      setBusyAction("");
    }
  };

  const cookieCount = status?.cookieCount ?? 0;

  return (
    <div className="space-y-4">
      <Surface className="rounded-(--r-md) bg-s2 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-[13px] font-medium text-on">
              {cookieCount > 0
                ? tr("source.siteAccessStatusCount", cookieCount)
                : tr("source.siteAccessStatusEmpty")}
            </span>
            {status?.hasClearance && (
              <span className="src-badge bg-mint/15 text-mint">
                {tr("source.siteAccessHasClearance")}
              </span>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={() => void handleVerify()}
            className={`${BUTTON} px-4`}
          >
            {busyAction === "verify"
              ? tr("source.siteAccessVerifying")
              : tr("source.siteAccessStartVerify")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy || cookieCount === 0}
            onClick={() => void handleClear()}
            className={BUTTON}
          >
            {tr("source.siteAccessClearCookies")}
          </Button>
        </div>
      </Surface>

      <Surface className="rounded-(--r-md) bg-s2 p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={inputId} className="text-[13px] font-semibold text-on">
            {tr("source.siteAccessImportLabel")}
          </label>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => void handlePaste()}
            className={BUTTON}
          >
            {tr("source.paste")}
          </Button>
        </div>
        <TextArea
          id={inputId}
          aria-label={tr("source.siteAccessImportLabel")}
          placeholder={tr("source.siteAccessImportPlaceholder")}
          value={draft}
          rows={4}
          onChange={(e) => {
            setDraft(e.target.value);
            if (error) setError("");
          }}
          className={`w-full p-2.5 rounded-(--r-sm) bg-s3 ${isMobile ? "text-[16px]" : "text-[12px]"} text-on font-mono resize-y`}
        />
        <div className="flex justify-end">
          <Button
            type="button"
            variant="primary"
            disabled={busy || !draft.trim()}
            onClick={() => void handleImport()}
            className={`${BUTTON} px-5`}
          >
            {busyAction === "import"
              ? tr("source.siteAccessImporting")
              : tr("source.siteAccessImportAction")}
          </Button>
        </div>
      </Surface>

      {error && (
        <p role="alert" className="text-[13px] text-danger break-words">
          {error}
        </p>
      )}
    </div>
  );
}
