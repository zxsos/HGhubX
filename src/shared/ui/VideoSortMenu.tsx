import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "./ios/controls";
import { ICheck, IFilter, ISortAsc, ISortDesc } from "./icons";
import { tr } from "../i18n";
import { registerOverlayBack } from "../lib/back";
import { videoSortLabel, VIDEO_SORT_METRICS, type VideoSortDirection, type VideoSortMetric } from "../model/videoSort";

const DEFAULT_SORT: VideoSortMetric = "default";

/** Compact sort entry that expands from an icon into a labeled capsule. */
export function VideoSortMenu({ value, direction, onChange, className = "" }: {
  value: VideoSortMetric;
  direction: VideoSortDirection;
  onChange: (value: VideoSortMetric, direction: VideoSortDirection) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<{ upward: boolean; alignLeft: boolean }>({ upward: false, alignLeft: false });
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const active = value !== DEFAULT_SORT;
  const label = videoSortLabel(value, tr);
  const DirectionIcon = direction === "asc" ? ISortAsc : ISortDesc;

  const close = useCallback((focusTrigger = false) => {
    setOpen(false);
    if (focusTrigger) buttonRef.current?.focus();
  }, []);

  const apply = useCallback((next: VideoSortMetric) => {
    onChange(next, "desc");
    close(true);
  }, [close, onChange]);

  const selectMetric = (metric: VideoSortMetric) => {
    if (metric === value) {
      onChange(metric, direction === "desc" ? "asc" : "desc");
      return;
    }
    onChange(metric, "desc");
    close(true);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const isCovered = () => !wrapRef.current || Boolean(wrapRef.current.closest("[inert]"));
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || isCovered()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    };
    const removeBack = registerOverlayBack(() => {
      if (isCovered()) return false;
      close(true);
      return true;
    });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      removeBack();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open, close]);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement({ upward: false, alignLeft: false });
      return;
    }
    const updatePlacement = () => {
      const trigger = buttonRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;
      const triggerRect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const nav = wrapRef.current?.closest(".ios-tab-active")
        ? document.querySelector<HTMLElement>(".ios-mobile-nav:not([inert])")
        : null;
      const navTop = nav && nav.getClientRects().length ? nav.getBoundingClientRect().top : window.innerHeight;
      const bottomLimit = Math.min(window.innerHeight, navTop) - 12;
      const spaceBelow = bottomLimit - triggerRect.bottom - 8;
      const spaceAbove = triggerRect.top - 20;
      const upward = menuRect.height > spaceBelow && spaceAbove > spaceBelow;
      const alignLeft = triggerRect.right - menuRect.width < 8 && triggerRect.left + menuRect.width <= window.innerWidth - 8;
      setPlacement(prev => (prev.upward === upward && prev.alignLeft === alignLeft ? prev : { upward, alignLeft }));
    };
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]');
    if (!items?.length) return;
    const index = value === DEFAULT_SORT ? 0 : VIDEO_SORT_METRICS.findIndex(metric => metric === value) + 1;
    items[Math.min(Math.max(index, 0), items.length - 1)]?.focus();
  }, [open, value]);

  const onTriggerClick = () => {
    setOpen(current => !current);
  };

  const onTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
    }
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]') ?? []);
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const last = items.length - 1;
      const nextIndex = event.key === "Home" ? 0
        : event.key === "End" ? last
          : event.key === "ArrowDown" ? Math.min(last, currentIndex + 1)
            : Math.max(0, currentIndex - 1);
      items[nextIndex]?.focus();
    }
  };

  return (
    <div ref={wrapRef} className={`ios-sort-control ${className}`.trim()}>
      <Button ref={buttonRef}
        aria-label={active ? tr("shared.sortWithValue", label) : tr("shared.sort")}
        aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
        data-video-sort-trigger
        data-sort-icon={active ? "direction" : "filter"}
        data-sort-direction={active ? direction : undefined}
        onClick={onTriggerClick} onKeyDown={onTriggerKeyDown}
        className={`ios-filter-pill ios-sort-pill ${active ? "is-labeled is-active" : "is-icon"}`}>
        {active && <span className="ios-filter-active-label">{label}</span>}
        {active
          ? <DirectionIcon size={15} strokeWidth={1.9} />
          : <IFilter size={19} strokeWidth={1.8} />}
      </Button>
      {open && (
        <div ref={menuRef} id={menuId} role="menu" aria-label={tr("shared.sortBy")}
          className={`ios-sort-menu${placement.upward ? " is-upward" : ""}${placement.alignLeft ? " is-align-left" : ""}`}
          data-placement={placement.upward ? "top" : "bottom"}
          onKeyDown={onMenuKeyDown}>
          <span className="ios-sort-menu-title">{tr("shared.sortBy")}</span>
          <button type="button" role="menuitemradio" aria-checked={value === DEFAULT_SORT}
            onClick={() => apply(DEFAULT_SORT)}>
            <span>{tr("shared.default")}</span>
            {value === DEFAULT_SORT && <span className="ios-sort-dir" aria-hidden="true"><ICheck size={14} strokeWidth={2.2} /></span>}
          </button>
          {VIDEO_SORT_METRICS.map(metric => {
            const itemDirection = value === metric ? direction : "desc";
            return (
              <button key={metric} type="button" role="menuitemradio" aria-checked={value === metric}
                data-sort-direction={itemDirection}
                onClick={() => selectMetric(metric)}>
                <span>{videoSortLabel(metric, tr)}</span>
                <span className="ios-sort-dir" aria-hidden="true">
                  {itemDirection === "asc" ? <ISortAsc size={14} strokeWidth={1.9} /> : <ISortDesc size={14} strokeWidth={1.9} />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
