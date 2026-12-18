"use client";
import { useCallback, useEffect, useState, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';

/**
 * A hover box drawn over the page rather than inside the element it explains.
 *
 * The Library's card tooltips were placed inside their card and opened upward, so on the first
 * row of cards whatever rose above the list's top edge was cut off by the list's scrolling area: a
 * "Won't run on this deck" list lost its first lines. Opening downward had been tried before and
 * was cut off by the grid for cards low in it. Drawn in <body> at fixed coordinates nothing can
 * cut it off; it opens above, as before, unless only below has room for it.
 *
 * `useHoverTip` gives the element to explain its handlers; `HoverTip` draws the box beside it.
 */
export function useHoverTip() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  useEffect(() => {
    if (!anchor) return;
    // Fixed coordinates go stale when the page moves under them; hiding is simpler than following.
    const hide = () => setAnchor(null);
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
    };
  }, [anchor]);
  const show = useCallback((e: SyntheticEvent<HTMLElement>) => setAnchor(e.currentTarget.getBoundingClientRect()), []);
  const hide = useCallback(() => setAnchor(null), []);
  // Hidden on a press too: the click may open something (the Library's drawer) that the box,
  // drawn above everything, would otherwise sit on until the mouse moved.
  return { anchor, handlers: { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide, onPointerDown: hide } };
}

const GAP = 6;
const MARGIN = 8;

export function HoverTip({ anchor, maxWidth = 260, children }: {
  anchor: DOMRect | null;
  maxWidth?: number;
  children: ReactNode;
}) {
  // Placed once it is in the page and its size is known, and only then shown, so it never flashes
  // in the corner first.
  const place = useCallback((box: HTMLDivElement | null) => {
    if (!box || !anchor) return;
    const height = box.offsetHeight;
    const width = box.offsetWidth;
    const roomAbove = anchor.top - GAP - MARGIN;
    const roomBelow = window.innerHeight - anchor.bottom - GAP - MARGIN;
    const above = height <= roomAbove || roomAbove >= roomBelow;
    const top = above ? Math.max(MARGIN, anchor.top - GAP - height) : anchor.bottom + GAP;
    const left = Math.max(MARGIN, Math.min(anchor.left, window.innerWidth - width - MARGIN));
    box.style.top = `${top}px`;
    box.style.left = `${left}px`;
    box.style.visibility = 'visible';
  }, [anchor]);

  if (!anchor || typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={place}
      role="tooltip"
      style={{ position: 'fixed', top: 0, left: 0, maxWidth, visibility: 'hidden' }}
      className="z-[300] w-max p-2.5 rounded-lg bg-gray-900 text-white dark:bg-white dark:text-gray-900 text-[11px] font-normal text-left shadow-xl pointer-events-none"
    >
      {children}
    </div>,
    document.body,
  );
}
