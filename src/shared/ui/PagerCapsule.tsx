import { useEffect, useRef, useState, type CSSProperties } from "react";
import { tr } from "../../shared/i18n";
import "./PagerCapsule.css";

type PagerCapsuleProps = {
  page: number;
  pages: number;
  onChange: (page: number) => void;
  disabled?: boolean;
  className?: string;
};

const clampPage = (value: number, pages: number) => Math.min(pages, Math.max(1, value));

/**
 * Compact page switcher: arrows stay on the capsule edges and the page group
 * is centered as one unit. Typing a page and pressing Enter jumps directly;
 * there is no popover or extra confirmation button.
 */
export function PagerCapsule({ page, pages, onChange, disabled = false, className = "" }: PagerCapsuleProps) {
  const totalPages = Math.max(1, Math.floor(pages) || 1);
  const currentPage = clampPage(Math.floor(page) || 1, totalPages);
  const [draft, setDraft] = useState(String(currentPage));
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const lastCommit = useRef<number | null>(null);

  useEffect(() => {
    if (!editing) setDraft(String(currentPage));
  }, [currentPage, editing]);

  useEffect(() => {
    lastCommit.current = null;
  }, [currentPage]);

  const commit = () => {
    const parsed = Number.parseInt(draft, 10);
    const next = Number.isFinite(parsed) ? clampPage(parsed, totalPages) : currentPage;
    setDraft(String(next));
    setEditing(false);
    if (next !== currentPage && lastCommit.current !== next) {
      lastCommit.current = next;
      onChange(next);
    }
  };

  // Keep the capsule wide enough for four-digit page counts without making the
  // common two-digit case look oversized.
  const width = 104 + Math.max(0, String(totalPages).length - 2) * 7;
  const style: CSSProperties = { width };

  return <div data-pager data-page={currentPage} data-pages={totalPages} data-editing={editing ? "true" : undefined}
    className={`pager-capsule ${className}`.trim()} style={style}>
    <button type="button" className="pager-capsule__arrow" aria-label={tr("common.previousPage")}
      disabled={disabled || currentPage <= 1} onClick={() => onChange(currentPage - 1)}>‹</button>
    <span className="pager-capsule__group">
      <input ref={inputRef} className="pager-capsule__input" type="text" inputMode="numeric" pattern="[0-9]*"
        value={draft} disabled={disabled} aria-label={tr("common.pageNumber")}
        style={{ width: `${Math.max(1, draft.length)}ch` }}
        onFocus={(event) => {
          lastCommit.current = null;
          setEditing(true);
          event.currentTarget.select();
        }}
        onChange={(event) => {
          lastCommit.current = null;
          setDraft(event.currentTarget.value.replace(/\D/g, "").slice(0, 6));
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            setDraft(String(currentPage));
            setEditing(false);
            event.currentTarget.blur();
          }
        }} />
      <span className="pager-capsule__total">/ {totalPages}</span>
    </span>
    <button type="button" className="pager-capsule__arrow" aria-label={tr("common.nextPage")}
      disabled={disabled || currentPage >= totalPages} onClick={() => onChange(currentPage + 1)}>›</button>
  </div>;
}
