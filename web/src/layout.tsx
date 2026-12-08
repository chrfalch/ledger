import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { TaskTab } from './urlstate.ts';

export type Layout = 'wide' | 'split' | 'sheet' | 'side';
/**
 * Only the wide and the split layout close the panel to a bar, and both show 'peek' and 'half' at the same normal size.
 * Under the graph, the split layout folds 'peek' to that bar.
 */
export type PanelSize = 'closed' | 'peek' | 'half' | 'full';

// A phone held sideways is under 500px tall: view and panel must sit side by side.
const SIDE_BELOW_HEIGHT = 500;
// Under 700px two panes are too narrow to read, so the panel becomes a bottom sheet.
const SHEET_BELOW_WIDTH = 700;
// A view beside a 340–460px panel, with its filters inline, needs a desktop-sized window.
const WIDE_MIN_WIDTH = 1100;
const WIDE_MIN_HEIGHT = 600;

export function layoutFor(width: number, height: number): Layout {
  if (height < SIDE_BELOW_HEIGHT) return 'side';
  if (width < SHEET_BELOW_WIDTH) return 'sheet';
  if (width < WIDE_MIN_WIDTH || height > width) return 'split';
  return height < WIDE_MIN_HEIGHT ? 'side' : 'wide';
}

/** The layout for the element's current size. */
export function useLayout(ref: RefObject<HTMLElement | null>): Layout {
  const [layout, setLayout] = useState(() => layoutFor(window.innerWidth, window.innerHeight));
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      setLayout(layoutFor(entry.contentRect.width, entry.contentRect.height));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return layout;
}

/** Every layout but the wide one is too narrow or too short for a view's controls in a row above it. */
export const isCompact = (layout: Layout) => layout !== 'wide';

/**
 * The size the panel shows in this layout, under this view. The sheet and the side drawer fold to their peek, never closed.
 * The split view folds a panel nobody has opened to its bar under the graph, which needs the height more than Next up does.
 */
export function panelSizeIn(layout: Layout, size: PanelSize, view: TaskTab): PanelSize {
  if (layout === 'split') return size === 'peek' && view === 'graph' ? 'closed' : size;
  return size === 'closed' && layout !== 'wide' ? 'peek' : size;
}

/** Whether the panel shows the details at the size `panelSizeIn` gave, and not only its bar, its edge or its peek. */
export function panelOpenIn(layout: Layout, shown: PanelSize): boolean {
  const foldsToPeek = layout === 'sheet' || layout === 'side';
  return shown !== 'closed' && !(foldsToPeek && shown === 'peek');
}

/** The size after something is selected: a closed or peeking panel opens to show it. */
export function openedSize(size: PanelSize): PanelSize {
  return size === 'closed' || size === 'peek' ? 'half' : size;
}

const SHEET_SIZES: PanelSize[] = ['peek', 'half', 'full'];
const SWIPE_DISTANCE = 30;

function nextSheetSize(size: PanelSize): PanelSize {
  return SHEET_SIZES[(SHEET_SIZES.indexOf(size) + 1) % SHEET_SIZES.length];
}

function Chevron({ direction }: { direction: 'up' | 'down' | 'left' | 'right' }) {
  const points = { up: '4,10 8,6 12,10', down: '4,6 8,10 12,6', left: '10,4 6,8 10,12', right: '6,4 10,8 6,12' }[direction];
  return (
    <svg className="chevron" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function FullSizeIcon({ restore }: { restore: boolean }) {
  const arrows = restore
    ? 'M13.5 2.5 9 7M9 3v4h4M2.5 13.5 7 9M7 13V9H3'
    : 'M9 7l4.5-4.5M9.5 2.5h4v4M7 9l-4.5 4.5M2.5 9.5v4h4';
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d={arrows} fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

interface PanelBarProps {
  layout: Layout;
  size: PanelSize;
  onResize: (size: PanelSize) => void;
  title: string;
  verdict?: string;
}

/**
 * The header of the detail panel when it can change size: the handle of the
 * bottom sheet, the edge of the side drawer or the wide column, or the divider
 * of the split view.
 */
export function PanelBar({ layout, size, onResize, title, verdict }: PanelBarProps) {
  const swipeStart = useRef<number>(undefined);
  const swiped = useRef(false);
  // Collapsing or restoring swaps the bar's buttons, so focus would otherwise drop to the page.
  const sizeControl = useRef<HTMLButtonElement>(null);
  const resizedHere = useRef(false);
  useEffect(() => {
    if (resizedHere.current) sizeControl.current?.focus();
    resizedHere.current = false;
  }, [size]);
  const resize = (next: PanelSize) => {
    resizedHere.current = true;
    onResize(next);
  };
  const heading = (
    <span className="panel-title">
      <span className="panel-name">{title}</span>
      {verdict && <span className="pill tone-neutral">{verdict}</span>}
    </span>
  );
  const showLabel = `Show details: ${title}${verdict ? `, ${verdict}` : ''}`;

  if ((layout === 'side' && size === 'peek') || (layout === 'wide' && size === 'closed')) {
    return (
      <button ref={sizeControl} className="panel-edge" onClick={() => resize('half')} aria-label={showLabel} aria-expanded={false}>
        <Chevron direction="left" />
        <span className="panel-edge-label">{title}</span>
        {layout === 'wide' && verdict && <span className="pill tone-neutral">{verdict}</span>}
      </button>
    );
  }

  if (layout === 'split' && size === 'closed') {
    return (
      <button ref={sizeControl} className="panel-bar panel-reopen" onClick={() => resize('half')} aria-label={showLabel} aria-expanded={false}>
        {heading}
        <Chevron direction="up" />
      </button>
    );
  }

  if (layout === 'wide' || layout === 'split') {
    const full = size === 'full';
    const fullSizeLabel = full ? 'Restore details size' : 'Show details full size';
    return (
      <div className="panel-bar">
        {heading}
        <button className="panel-action" onClick={() => onResize(full ? 'half' : 'full')} aria-label={fullSizeLabel} title={fullSizeLabel} aria-pressed={full}>
          <FullSizeIcon restore={full} />
        </button>
        <button ref={sizeControl} className="panel-action" onClick={() => resize('closed')} aria-label="Hide details" title="Hide details" aria-expanded>
          <Chevron direction={layout === 'wide' ? 'right' : 'down'} />
        </button>
      </div>
    );
  }

  if (layout === 'sheet') {
    const swipe = (towardFull: boolean) => {
      const index = SHEET_SIZES.indexOf(size) + (towardFull ? 1 : -1);
      onResize(SHEET_SIZES[Math.min(Math.max(index, 0), SHEET_SIZES.length - 1)]);
    };
    return (
      <div className="panel-bar">
        <button
          className="panel-handle"
          aria-label={`${title}. ${size === 'full' ? 'Collapse' : 'Expand'} details`}
          onPointerDown={(e) => {
            swipeStart.current = e.clientY;
            swiped.current = false;
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerUp={(e) => {
            const distance = swipeStart.current === undefined ? 0 : e.clientY - swipeStart.current;
            swipeStart.current = undefined;
            if (Math.abs(distance) < SWIPE_DISTANCE) return;
            swiped.current = true;
            swipe(distance < 0);
          }}
          onClick={() => {
            if (!swiped.current) onResize(nextSheetSize(size));
            swiped.current = false;
          }}
        >
          <span className="grabber" aria-hidden="true" />
          {heading}
          <Chevron direction={size === 'full' ? 'down' : 'up'} />
        </button>
        {size !== 'peek' && (
          <button className="panel-action" onClick={() => onResize('peek')} aria-label="Close details">
            ×
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="panel-bar">
      {heading}
      <button className="panel-action" onClick={() => onResize('peek')} aria-label="Hide details" title="Hide details">
        <Chevron direction="right" />
      </button>
    </div>
  );
}
