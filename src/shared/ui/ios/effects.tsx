import type { CSSProperties } from "react";
import { tr } from "../../i18n";
import { useAndroidMd3Enabled } from "../../lib/dynamicColor";

/** CSS materials keep the native WebView lightweight; no canvas or render loop. */
export function LiquidIndicator() {
  return <span className="ios-liquid-fill" />;
}

export function Loader({
  className = "",
  label = tr("shared.loading"),
  style,
}: {
  className?: string;
  label?: string;
  style?: CSSProperties;
}) {
  if (useAndroidMd3Enabled()) {
    return (
      <span
        role="progressbar"
        aria-label={label}
        className={`ios-loader md3-circular-progress ${className}`.trim()}
        style={style}
      >
        <svg
          viewBox="0 0 48 48"
          className="md3-circular-progress-svg"
          aria-hidden="true"
          focusable="false"
        >
          <circle
            cx="24"
            cy="24"
            r="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
            className="md3-circular-progress-arc"
          />
        </svg>
      </span>
    );
  }
  return <span role="status" aria-label={label} className={`ios-loader ${className}`} style={style} />;
}
