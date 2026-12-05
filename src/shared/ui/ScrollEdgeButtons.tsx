import { useCallback, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type RefObject } from "react";
import { tr } from "../i18n";
import { triggerHaptic } from "../lib/haptics";
import { IToBottom, IToTop } from "./icons";
import { Button } from "./ios/controls";
import "../../styles/scroll-edge-buttons.css";

export type ScrollEdgeInset = "tab" | "page" | "panel";

export interface ScrollEdgeButtonsProps {
  target: RefObject<HTMLElement | null>;
  active?: boolean;
  inset?: ScrollEdgeInset;
}

const MIN_OVERFLOW_PX = 320;
const MIN_OVERFLOW_RATIO = 0.55;
const EDGE_THRESHOLD_PX = 160;
const IDLE_HIDE_MS = 2500;

type EdgeMetrics = {
  scrollable: boolean;
  canTop: boolean;
  canBottom: boolean;
};

const EMPTY_METRICS: EdgeMetrics = {
  scrollable: false,
  canTop: false,
  canBottom: false,
};

function measureEdges(el: HTMLElement): EdgeMetrics {
  const clientHeight = el.clientHeight;
  const maxScroll = Math.max(0, el.scrollHeight - clientHeight);
  const minOverflow = Math.max(MIN_OVERFLOW_PX, clientHeight * MIN_OVERFLOW_RATIO);
  if (clientHeight <= 0 || maxScroll <= minOverflow) {
    return EMPTY_METRICS;
  }
  const top = Math.max(0, el.scrollTop);
  return {
    scrollable: true,
    canTop: top > EDGE_THRESHOLD_PX,
    canBottom: maxScroll - top > EDGE_THRESHOLD_PX,
  };
}

function sameMetrics(a: EdgeMetrics, b: EdgeMetrics): boolean {
  return a.scrollable === b.scrollable && a.canTop === b.canTop && a.canBottom === b.canBottom;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function safeMatches(el: Element | null | undefined, selector: string): boolean {
  if (!el || typeof el.matches !== "function") return false;
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

export function ScrollEdgeButtons({ target, active = true, inset = "page" }: ScrollEdgeButtonsProps) {
  const [metrics, setMetrics] = useState<EdgeMetrics>(EMPTY_METRICS);
  const [revealed, setRevealed] = useState(false);
  const [engaged, setEngaged] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const engagedRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  const clearHideTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const armHideTimer = useCallback(() => {
    clearHideTimer();
    if (engagedRef.current) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (!engagedRef.current) {
        setRevealed(false);
      }
    }, IDLE_HIDE_MS);
  }, [clearHideTimer]);

  const syncEngaged = useCallback(() => {
    const next = hoveredRef.current || focusedRef.current;
    if (engagedRef.current === next) return;
    engagedRef.current = next;
    setEngaged(next);
  }, []);

  useEffect(() => {
    if (!active) {
      clearHideTimer();
      hoveredRef.current = false;
      focusedRef.current = false;
      engagedRef.current = false;
      setEngaged(false);
      setRevealed(false);
      return;
    }

    const el = target.current;
    if (!el) return;

    lastScrollTopRef.current = el.scrollTop;
    let rafId: number | null = null;

    const updateMetrics = () => {
      const next = measureEdges(el);
      setMetrics((prev) => (sameMetrics(prev, next) ? prev : next));
      return next;
    };

    const scheduleMeasure = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateMetrics();
      });
    };

    updateMetrics();

    const onScroll = () => {
      const top = el.scrollTop;
      const moved = Math.abs(top - lastScrollTopRef.current) >= 1;
      lastScrollTopRef.current = top;
      const next = updateMetrics();
      if (!moved) return;
      if (next.scrollable && (next.canTop || next.canBottom)) {
        setRevealed(true);
        armHideTimer();
      } else {
        clearHideTimer();
        setRevealed(false);
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });

    let resizeObserver: ResizeObserver | null = null;
    let observedChild: Element | null = null;
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(scheduleMeasure);
      resizeObserver.observe(el);
      if (el.children.length === 1 && el.firstElementChild) {
        observedChild = el.firstElementChild;
        resizeObserver.observe(observedChild);
      }
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        if (resizeObserver) {
          const single = el.children.length === 1 ? el.firstElementChild : null;
          if (single !== observedChild) {
            if (observedChild) resizeObserver.unobserve(observedChild);
            observedChild = single;
            if (observedChild) resizeObserver.observe(observedChild);
          }
        }
        scheduleMeasure();
      });
      mutationObserver.observe(el, { childList: true, subtree: true });
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      clearHideTimer();
    };
  }, [active, target, armHideTimer, clearHideTimer]);

  const showTop = metrics.scrollable && metrics.canTop;
  const showBottom = metrics.scrollable && metrics.canBottom;
  const visible = active && revealed && (showTop || showBottom);

  useEffect(() => {
    let changed = false;
    if (focusedRef.current && !containerRef.current?.contains(document.activeElement)) {
      focusedRef.current = false;
      changed = true;
    }
    if (hoveredRef.current && !safeMatches(containerRef.current, ":hover")) {
      hoveredRef.current = false;
      changed = true;
    }
    if (changed) syncEngaged();
  }, [showTop, showBottom, syncEngaged]);

  useEffect(() => {
    if (!visible) {
      clearHideTimer();
      hoveredRef.current = false;
      focusedRef.current = false;
      engagedRef.current = false;
      setEngaged(false);
      return;
    }
    if (engaged) {
      clearHideTimer();
    } else {
      armHideTimer();
    }
  }, [visible, engaged, armHideTimer, clearHideTimer]);

  const scrollToEdge = (edge: "top" | "bottom") => {
    const el = target.current;
    if (!el) return;
    triggerHaptic("tap");
    const top = edge === "top" ? 0 : Math.max(0, el.scrollHeight - el.clientHeight);
    const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
    if (typeof el.scrollTo === "function") {
      el.scrollTo({ top, behavior });
    } else {
      el.scrollTop = top;
    }
    if (!engagedRef.current) {
      armHideTimer();
    }
  };

  const handlePointerEnter = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    hoveredRef.current = true;
    syncEngaged();
  };

  const handlePointerLeave = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return;
    hoveredRef.current = false;
    syncEngaged();
  };

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    const el = event.target;
    if (el instanceof HTMLElement && safeMatches(el, ":focus-visible")) {
      focusedRef.current = true;
      syncEngaged();
    }
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && containerRef.current?.contains(next)) return;
    focusedRef.current = false;
    syncEngaged();
  };

  if (!showTop && !showBottom) return null;

  return (
    <div
      ref={containerRef}
      className="scroll-edge-controls"
      data-scroll-edge-controls=""
      data-inset={inset}
      data-visible={visible ? "true" : "false"}
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {showTop && (
        <Button
          className="scroll-edge-btn"
          data-scroll-edge="top"
          aria-label={tr("shared.scrollToTop")}
          title={tr("shared.scrollToTop")}
          onClick={() => scrollToEdge("top")}
        >
          <IToTop size={18} strokeWidth={2.1} />
        </Button>
      )}
      {showBottom && (
        <Button
          className="scroll-edge-btn"
          data-scroll-edge="bottom"
          aria-label={tr("shared.scrollToBottom")}
          title={tr("shared.scrollToBottom")}
          onClick={() => scrollToEdge("bottom")}
        >
          <IToBottom size={18} strokeWidth={2.1} />
        </Button>
      )}
    </div>
  );
}
