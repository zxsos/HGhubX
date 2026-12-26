import { memo, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { VideoCard } from "../../shared/api/types";
import { cardIdentityKey } from "../../shared/api/cardKind";
import { cardEpisodeLabel } from "../../shared/lib/episodeDisplay";
import { tr } from "../../shared/i18n";
import { Button } from "../../shared/ui/ios/controls";
import { Img } from "../../shared/ui/ui";
import { IChevL, IChevR, IStarF } from "../../shared/ui/icons";

const MAX_HERO_ITEMS = 7;

export const CategoryHeroCarousel = memo(function CategoryHeroCarousel({
  items,
  loading,
  onOpenVideo,
}: {
  items: VideoCard[];
  loading: boolean;
  onOpenVideo: (v: VideoCard, list: VideoCard[]) => void;
}) {
  const slides = items.slice(0, MAX_HERO_ITEMS);
  const count = slides.length;
  const [index, setIndex] = useState(0);
  const dragRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const scopeKey = slides.map(cardIdentityKey).join("|");
  useEffect(() => {
    setIndex(0);
  }, [scopeKey]);

  const safeIndex = count > 0 ? Math.min(index, count - 1) : 0;
  const activeItem = slides[safeIndex];

  if (loading && count === 0) {
    return (
      <div className="category-hero is-loading" aria-hidden="true">
        <div className="category-hero-stage">
          <div className="category-hero-skeleton shimmer" />
        </div>
        <div className="category-hero-skeleton-title shimmer" />
      </div>
    );
  }

  if (count < 3 || !activeItem) return null;

  const step = (delta: -1 | 1) => {
    if (count < 2) return;
    setIndex((prev) => (prev + delta + count) % count);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (count < 2 || !event.isPrimary) return;
    suppressClickRef.current = false;
    dragRef.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start || start.id !== event.pointerId) return;
    dragRef.current = null;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 36 || Math.abs(dx) <= Math.abs(dy) * 1.3) return;
    suppressClickRef.current = true;
    step(dx < 0 ? 1 : -1);
  };

  const onPointerCancel = () => {
    dragRef.current = null;
  };

  const handleCardClick = (i: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (i === safeIndex) {
      onOpenVideo(slides[i], items);
    } else {
      setIndex(i);
    }
  };

  const epLabel = cardEpisodeLabel(activeItem);

  return (
    <div className="category-hero a-rise" data-category-hero="">
      {activeItem.cover && (
        <div className="category-hero-ambient" aria-hidden="true">
          <Img src={activeItem.cover} fallbacks={activeItem.cover_fallbacks} eager alt="" />
        </div>
      )}
      <div
        className="category-hero-stage"
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        {count > 1 && (
          <Button
            type="button"
            aria-label={tr("category.scrollLeft")}
            onClick={() => step(-1)}
            className="ios-icon-button category-hero-arrow is-prev"
          >
            <IChevL size={16} />
          </Button>
        )}
        {slides.map((item, i) => {
          let diff = i - safeIndex;
          if (count >= 3) {
            if (diff > count / 2) diff -= count;
            if (diff < -count / 2) diff += count;
          }
          const pos = Math.max(-2, Math.min(2, diff));
          const isCenter = pos === 0;
          const isHidden = Math.abs(pos) > 1;
          const hasScore = typeof item.score === "number" && Number.isFinite(item.score) && item.score > 0;
          return (
            <Button
              key={cardIdentityKey(item)}
              type="button"
              data-card=""
              data-hero-pos={pos}
              aria-current={isCenter ? "true" : undefined}
              aria-hidden={isHidden ? "true" : undefined}
              aria-label={isHidden ? undefined : item.title}
              tabIndex={isHidden ? -1 : 0}
              onClick={() => handleCardClick(i)}
              className={`category-hero-card${isCenter ? " is-center" : ""}`}
            >
              <Img
                src={item.cover}
                fallbacks={item.cover_fallbacks}
                alt=""
                eager={Math.abs(pos) <= 1}
                fetchPriority={isCenter ? "high" : "auto"}
                adaptive
              />
              {hasScore && (
                <span className="category-hero-score" aria-hidden="true">
                  <IStarF size={11} />
                  {item.score.toFixed(1)}
                </span>
              )}
            </Button>
          );
        })}
        {count > 1 && (
          <Button
            type="button"
            aria-label={tr("category.scrollRight")}
            onClick={() => step(1)}
            className="ios-icon-button category-hero-arrow is-next"
          >
            <IChevR size={16} />
          </Button>
        )}
      </div>

      <div className="category-hero-caption">
        <Button
          type="button"
          onClick={() => onOpenVideo(activeItem, items)}
          className="category-hero-title"
        >
          <span className="truncate">{activeItem.title}</span>
        </Button>
        {(epLabel || activeItem.tags?.length) && (
          <div className="category-hero-sub">
            {epLabel && <span>{epLabel}</span>}
            {epLabel && activeItem.tags?.length ? <span aria-hidden="true">·</span> : null}
            {activeItem.tags?.length ? <span className="truncate">{activeItem.tags.slice(0, 2).join(" · ")}</span> : null}
          </div>
        )}
        {count > 1 && (
          <div className="category-hero-dots" role="group" aria-label={tr("category.discover")}>
            {slides.map((item, i) => (
              <button
                key={cardIdentityKey(item)}
                type="button"
                aria-label={item.title}
                aria-current={i === safeIndex ? "true" : undefined}
                onClick={() => setIndex(i)}
                className={`category-hero-dot${i === safeIndex ? " is-active" : ""}`}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
});
