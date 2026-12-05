import { useEffect, useState } from "react";
import {
  downloadAndApplyLocale,
  getLocaleMeta,
  refreshLocaleRegistry,
  removeLocalePack,
  setLocale,
  tr,
  useLocaleCatalog,
  type DownloadTaskState,
} from "../../shared/i18n";
import { formatPackSize } from "../../shared/i18n/packs";
import { useStore } from "../../shared/model/store";
import { ICheck, IGlobe, IRefresh } from "../../shared/ui/icons";
import { Button } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import "./language-settings.css";

function isDownloadingTask(task?: DownloadTaskState): boolean {
  return Boolean(task && task.phase !== "error" && task.phase !== "ready");
}

function formatDownloadPhase(task: DownloadTaskState): string {
  if (task.phase === "connecting") return tr("连接中…");
  if (task.phase === "verifying") return tr("校验中…");
  if (task.phase === "saving") return tr("保存中…");
  if (task.percent !== null) return `${task.percent}%`;
  return tr("下载中…");
}

export default function LanguageSettings({ open }: { open: boolean }) {
  const catalog = useLocaleCatalog();
  const { toast } = useStore();
  const [busyLocale, setBusyLocale] = useState<string | null>(null);

  // Lazy-fetch official language pack catalog only when the General section expands.
  useEffect(() => {
    if (open) void refreshLocaleRegistry();
  }, [open]);

  const installedCodes = new Set(catalog.installed.map((item) => item.code));
  const registryByLocale = new Map(
    (catalog.registry?.packs ?? []).map((pack) => [pack.locale, pack]),
  );
  const downloadable = (catalog.registry?.packs ?? []).filter(
    (pack) => !installedCodes.has(pack.locale),
  );

  const handleSwitch = async (code: string) => {
    if (busyLocale !== null) return;
    if (code === catalog.locale && !catalog.missingSavedLocale) return;
    setBusyLocale(code);
    try {
      await setLocale(code);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : tr("语言包加载失败"), "info");
    } finally {
      setBusyLocale(null);
    }
  };

  const handleDownload = async (code: string) => {
    const ok = await downloadAndApplyLocale(code);
    if (!ok) {
      toast(tr("语言包下载失败"), "info");
    }
  };

  const handleRemove = async (code: string) => {
    if (busyLocale !== null) return;
    setBusyLocale(code);
    try {
      await removeLocalePack(code);
      toast(tr("已移除"), "ok");
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : tr("移除失败"), "info");
    } finally {
      setBusyLocale(null);
    }
  };

  const missingMeta = catalog.missingSavedLocale
    ? getLocaleMeta(catalog.missingSavedLocale)
    : null;

  return (
    <div className="hg-lang-section" aria-label={tr("界面语言")}>
      <div className="hg-lang-head">
        <span className="ios-setting-icon"><IGlobe size={16} /></span>
        <div className="hg-lang-title">{tr("语言")}</div>
        <Button
          type="button"
          className="hg-lang-refresh"
          aria-label={tr("刷新语言列表")}
          disabled={catalog.registryStatus === "loading"}
          onClick={() => void refreshLocaleRegistry(true)}
        >
          <IRefresh size={15} className={catalog.registryStatus === "loading" ? "hg-lang-spin" : ""} />
        </Button>
      </div>

      {missingMeta && catalog.missingSavedLocale && (
        <div className="hg-lang-recovery" role="status">
          <span>
            {catalog.autoRecovering
              ? tr("正在恢复语言（{0}）…", missingMeta.label)
              : tr("上次使用的语言（{0}）尚未安装", missingMeta.label)}
          </span>
          {!catalog.autoRecovering && (
            <Button
              type="button"
              className="hg-lang-act"
              onClick={() => void handleDownload(catalog.missingSavedLocale!)}
            >
              {tr("恢复语言")}
            </Button>
          )}
        </div>
      )}

      <div className="hg-lang-list" role="list" aria-label={tr("已安装")}>
        {catalog.installed.map((item) => {
          const active = catalog.locale === item.code;
          const regPack = registryByLocale.get(item.code);
          const task = catalog.downloads[item.code];
          const downloading = isDownloadingTask(task);
          const hasUpdate = Boolean(
            !item.builtin &&
            regPack &&
            item.packVersion &&
            regPack.packVersion !== item.packVersion,
          );
          const subParts = [
            item.englishName && item.englishName !== item.label ? item.englishName : "",
            !item.builtin ? formatPackSize(item.sizeBytes) : "",
          ].filter(Boolean);

          return (
            <div key={item.code} role="listitem" className={`hg-lang-item${active ? " is-active" : ""}`}>
              <div className="hg-lang-row">
                <Button
                  type="button"
                  className="hg-lang-main"
                  data-locale={item.code}
                  data-locale-state="installed"
                  aria-pressed={active}
                  disabled={busyLocale !== null || downloading}
                  onClick={() => void handleSwitch(item.code)}
                >
                  <span className="hg-lang-info">
                    <span className="hg-lang-name-row">
                      <span className="hg-lang-native">{item.label}</span>
                      {item.builtin && <span className="hg-lang-badge">{tr("内置")}</span>}
                      {typeof item.coverage === "number" && item.coverage < 100 && (
                        <span className="hg-lang-badge">{tr("覆盖率 {0}%", item.coverage)}</span>
                      )}
                    </span>
                    {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                  </span>
                  <span className="hg-lang-status">
                    {active && (
                      <span className="hg-lang-active-mark">
                        <ICheck size={15} />
                        <span>{tr("使用中")}</span>
                      </span>
                    )}
                  </span>
                </Button>
                {hasUpdate && (
                  <Button
                    type="button"
                    className="hg-lang-act"
                    data-locale-update={item.code}
                    aria-label={tr("更新 {0}", item.label)}
                    disabled={busyLocale !== null || downloading}
                    onClick={() => void handleDownload(item.code)}
                  >
                    {downloading && task ? formatDownloadPhase(task) : tr("更新")}
                  </Button>
                )}
                {!item.builtin && (
                  <Button
                    type="button"
                    className="hg-lang-remove"
                    data-locale-remove={item.code}
                    aria-label={tr("移除 {0}", item.label)}
                    disabled={busyLocale !== null || downloading}
                    onClick={() => void handleRemove(item.code)}
                  >
                    {tr("移除")}
                  </Button>
                )}
              </div>
              {downloading && task && (
                <div
                  className="hg-lang-bar"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={task.percent ?? undefined}
                >
                  <div
                    className={`hg-lang-bar-fill${task.percent === null ? " is-indet" : ""}`}
                    style={task.percent !== null ? { width: `${Math.max(4, task.percent)}%` } : undefined}
                  />
                </div>
              )}
              {task?.phase === "error" && (
                <div className="hg-lang-item-err" role="alert">
                  {task.error || tr("语言包下载失败")}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {(catalog.registryStatus === "loading" ||
        catalog.registryStatus === "error" ||
        downloadable.length > 0) && (
        <div className="hg-lang-group-label">{tr("可下载语言")}</div>
      )}

      {catalog.registryStatus === "loading" && !catalog.registry && (
        <div className="hg-lang-state" role="status">
          <Loader label={tr("正在获取语言列表…")} className="size-4" />
          <span>{tr("正在获取语言列表…")}</span>
        </div>
      )}

      {catalog.registryStatus === "error" && (
        <div className="hg-lang-error-box" role="alert">
          <span>{catalog.registryError || tr("获取语言列表失败")}</span>
          <Button
            type="button"
            className="hg-lang-act"
            data-locale-retry=""
            onClick={() => void refreshLocaleRegistry(true)}
          >
            {tr("重试")}
          </Button>
        </div>
      )}

      {downloadable.length > 0 && (
        <div className="hg-lang-list" role="list" aria-label={tr("可下载语言")}>
          {downloadable.map((pack) => {
            const task = catalog.downloads[pack.locale];
            const downloading = isDownloadingTask(task);
            const recommended = catalog.recommendedLocale === pack.locale;
            const subParts = [
              pack.name && pack.name !== pack.nativeName ? pack.name : "",
              formatPackSize(pack.sizeBytes),
            ].filter(Boolean);

            return (
              <div key={pack.locale} role="listitem" className="hg-lang-item">
                <div className="hg-lang-row">
                  <Button
                    type="button"
                    className="hg-lang-main"
                    data-locale={pack.locale}
                    data-locale-state="downloadable"
                    aria-label={tr("下载 {0}", pack.nativeName)}
                    disabled={downloading}
                    onClick={() => void handleDownload(pack.locale)}
                  >
                    <span className="hg-lang-info">
                      <span className="hg-lang-name-row">
                        <span className="hg-lang-native">{pack.nativeName}</span>
                        {recommended && <span className="hg-lang-badge is-rec">{tr("推荐")}</span>}
                        {pack.coverage < 100 && (
                          <span className="hg-lang-badge">{tr("覆盖率 {0}%", pack.coverage)}</span>
                        )}
                      </span>
                      {subParts.length > 0 && <span className="hg-lang-sub">{subParts.join(" · ")}</span>}
                    </span>
                    <span className="hg-lang-status">
                      {downloading && task ? (
                        <span className="hg-lang-progress-text">{formatDownloadPhase(task)}</span>
                      ) : task?.phase === "error" ? (
                        <span className="hg-lang-pill is-retry">{tr("重试")}</span>
                      ) : (
                        <span className="hg-lang-pill">{tr("下载")}</span>
                      )}
                    </span>
                  </Button>
                </div>
                {downloading && task && (
                  <div
                    className="hg-lang-bar"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={task.percent ?? undefined}
                  >
                    <div
                      className={`hg-lang-bar-fill${task.percent === null ? " is-indet" : ""}`}
                      style={task.percent !== null ? { width: `${Math.max(4, task.percent)}%` } : undefined}
                    />
                  </div>
                )}
                {task?.phase === "error" && (
                  <div className="hg-lang-item-err" role="alert">
                    {task.error || tr("语言包下载失败")}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
