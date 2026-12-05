import { isIos, isLinux } from "../../shared/api/api";
import { formatErrorWithCode } from "../../shared/api/errorFormat";
import { tr } from "../../shared/i18n";

export function mediaErrorMessage(error: MediaError | null): string {
  switch (error?.code) {
    case 2:
      return formatErrorWithCode(tr("player.networkErrorVideoFailedToLoad"), "MEDIA_NET");
    case 3:
      return formatErrorWithCode(tr("player.videoDecodeErrorPleaseRetry"), "MEDIA_DECODE");
    case 4:
      return formatErrorWithCode(
        isLinux
          ? tr("player.missingH264AacDecodersInstall")
          : isIos
            ? tr("player.videoResourceFailedToLoadOr")
            : tr("player.currentVideoFormatIsNotSupported"),
        "MEDIA_UNSUPPORTED",
      );
    default:
      return formatErrorWithCode(tr("player.videoFailedToLoadPleaseRetry"), "MEDIA_ERR");
  }
}

export function hlsErrorMessage(type: string, code?: number, details?: string): string {
  if (type === "networkError") {
    if (code === 403 || code === 451) {
      return formatErrorWithCode(tr("player.mediaSourceDeniedAccessPossibleRegion"), `HTTP_${code}`);
    }
    if (code === 404 || code === 410) {
      return formatErrorWithCode(tr("player.videoResourceMissingOrExpiredSwitch"), `HTTP_${code}`);
    }
    if (code === 504 || details === "manifestLoadTimeOut") {
      return formatErrorWithCode(tr("player.mediaSourceTimedOutPossibleRegion"), code === 504 ? "HTTP_504" : "MEDIA_TIMEOUT");
    }
    return formatErrorWithCode(tr("player.videoNetworkErrorCheckLineOr"), "MEDIA_NET");
  }
  if (type === "mediaError") return formatErrorWithCode(tr("player.videoDecodingErrorPleaseRetry"), "MEDIA_DECODE");
  return formatErrorWithCode(tr("player.videoCannotBePlayedRightNow"), "MEDIA_ERR");
}
