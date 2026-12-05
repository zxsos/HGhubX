import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "./ios/controls";
import { IBack, IChevR } from "./icons";
import { tr } from "../i18n";

export type HorizontalShelfProps = {
  /** Accessible group label for the horizontal scrolling shelf. */
  label: string;
  /** Re-measure overflow when the host tab/page becomes active. */
  active?: boolean;
  /** Change token (e.g. item count) that triggers overflow re-measurement. */
  itemCount?: number | string;
  /** Page-level mobile edge-to-edge bleed (set false inside Surface or VideoDetailsPanel). */
  bleed?: boolean;
  /** Extra classes on the outer `.ios-shelf-wrap` element. */
  className?: string;
  /** Extra classes on the inner `.ios-shelf-rail` scrolling container. */
  railClassName?: string;
  children: ReactNode;
};

/**
 * Shared horizontal scroll shelf with desktop hover/focus prev/next arrows,
 * dynamic edge fade masks, and non-passive Shift+Wheel horizontal scrolling.
 */
export function HorizontalShelf({
  label,
  active = true,
  itemCount,
  bleed = true,
  className = "",
  railClassName = "",
  children,
}: HorizontalShelfProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState({ left: false, right: false });

  const sync = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  useEffect(() => {
    if (!active) return;
    sync();
    const el = railRef.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mo?.observe(el, { childList: true });
    return () => {
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [sync, active]);

  useEffect(() => {
    if (active) sync();
  }, [sync, active, itemCount]);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.shiftKey) return;
      if (el.scrollWidth <= el.clientWidth + 1) return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const step = (dir: -1 | 1) => {
    const el = railRef.current;
    if (!el) return;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({
      left: dir * Math.max(240, Math.round(el.clientWidth * 0.78)),
      behavior: reduced ? "auto" : "smooth",
    });
  };

  return (
    <div className={`ios-shelf-wrap ${bleed ? "" : "is-contained"} ${className}`.trim()}>
      <div
        ref={railRef}
        className={`scroll-x ios-shelf-rail snap-x ${railClassName}`.trim()}
        role="group"
        aria-label={label}
        data-fade-left={fade.left ? "true" : undefined}
        data-fade-right={fade.right ? "true" : undefined}
        onScroll={sync}
      >
        {children}
      </div>
      <Button
        type="button"
        aria-label={tr("category.scrollLeft")}
        aria-hidden={!fade.left || undefined}
        onClick={() => step(-1)}
        tabIndex={fade.left ? 0 : -1}
        className={`ios-icon-button ios-shelf-arrow is-prev ${fade.left ? "is-visible" : ""}`}
      >
        <IBack size={16} />
      </Button>
      <Button
        type="button"
        aria-label={tr("category.scrollRight")}
        aria-hidden={!fade.right || undefined}
        onClick={() => step(1)}
        tabIndex={fade.right ? 0 : -1}
        className={`ios-icon-button ios-shelf-arrow is-next ${fade.right ? "is-visible" : ""}`}
      >
        <IChevR size={16} />
      </Button>
    </div>
  );
}
