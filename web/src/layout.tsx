import { useLayoutEffect, useRef, useState, type Ref, type RefObject } from 'react';
import type { Address } from './urlstate.ts';

export type Layout = 'wide' | 'split' | 'sheet' | 'side';
/** 'closed' hides the panel fully, in every layout. The side drawer shows 'full' at its 'half' size. */
export type PanelSize = 'closed' | 'half' | 'full';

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

/** The size the panel opens with, shown or hidden as the address says. */
export const initialPanelSize = ({ panel }: Pick<Address, 'panel'>): PanelSize => (panel ? 'half' : 'closed');

/** The size after something is selected: a hidden panel opens to show it. */
export function openedSize(size: PanelSize): PanelSize {
  return size === 'closed' ? 'half' : size;
}

/** A tap on the sheet's handle, or a swipe up or down on it. */
export type SheetGesture = 'tap' | 'up' | 'down';

/** The sheet's size after a gesture on its handle: a swipe down from half size hides it. */
export function sheetSizeAfter(size: PanelSize, gesture: SheetGesture): PanelSize {
  switch (gesture) {
    case 'tap':
      return size === 'full' ? 'half' : 'full';
    case 'up':
      return 'full';
    case 'down':
      return size === 'full' ? 'half' : 'closed';
  }
}

const SWIPE_DISTANCE = 30;

function Chevron({ direction }: { direction: 'up' | 'down' | 'right' }) {
  const points = { up: '4,10 8,6 12,10', down: '4,6 8,10 12,6', right: '6,4 10,8 6,12' }[direction];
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

/** The header of the detail panel: the bottom sheet's handle, or a bar with the buttons that resize and hide the panel. */
export function PanelBar({ layout, size, onResize, title, verdict }: PanelBarProps) {
  const swipeStart = useRef<number>(undefined);
  const swiped = useRef(false);
  const heading = (
    <span className="panel-title">
      <span className="panel-name">{title}</span>
      {verdict && <span className="pill tone-neutral">{verdict}</span>}
    </span>
  );
  const hideButton = (
    <button className="panel-action" onClick={() => onResize('closed')} aria-label="Hide details" title="Hide details">
      {layout === 'sheet' ? '×' : <Chevron direction={layout === 'split' ? 'down' : 'right'} />}
    </button>
  );

  if (layout === 'sheet') {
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
            onResize(sheetSizeAfter(size, distance < 0 ? 'up' : 'down'));
          }}
          onClick={() => {
            if (!swiped.current) onResize(sheetSizeAfter(size, 'tap'));
            swiped.current = false;
          }}
        >
          <span className="grabber" aria-hidden="true" />
          {heading}
          <Chevron direction={size === 'full' ? 'down' : 'up'} />
        </button>
        {hideButton}
      </div>
    );
  }

  const full = size === 'full';
  const fullSizeLabel = full ? 'Restore details size' : 'Show details full size';
  return (
    <div className="panel-bar">
      {heading}
      {layout !== 'side' && (
        <button className="panel-action" onClick={() => onResize(full ? 'half' : 'full')} aria-label={fullSizeLabel} title={fullSizeLabel} aria-pressed={full}>
          <FullSizeIcon restore={full} />
        </button>
      )}
      {hideButton}
    </div>
  );
}

/** Shows and hides the detail panel, from the top bar of every view and layout. */
export function PanelToggle({ layout, panelId, open, onToggle, ref }: { layout: Layout; panelId: string; open: boolean; onToggle: () => void; ref: Ref<HTMLButtonElement> }) {
  const label = open ? 'Hide details' : 'Show details';
  const besideView = layout === 'wide' || layout === 'side';
  return (
    <button ref={ref} className="panel-toggle" aria-label={label} title={label} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={onToggle}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d={besideView ? 'M15 4v16' : 'M3 14h18'} />
      </svg>
    </button>
  );
}
