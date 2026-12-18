import { displayStage } from '../core/parent-progress.js';
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { SpaceView } from '../core/planning.js';

type Entries = SpaceView['entries'];
type Focus = (id: string, reduced: boolean) => void;

function pulse(card: HTMLElement, count: number, reduced: boolean) {
  for (const animation of card.getAnimations()) if (animation.id === 'attention') animation.cancel();
  const ring = { outline: '3px solid var(--area)', outlineOffset: '3px' };
  const quiet = { outline: '0 solid transparent', boxShadow: '0 0 0 0 transparent' };
  card.animate(reduced ? [ring, ring] : [quiet, {
    ...ring, offset: 0.3, boxShadow: '0 0 14px 5px color-mix(in srgb, var(--area) 45%, transparent)',
  }, { ...quiet, boxShadow: '0 0 22px 12px transparent' }], {
    id: 'attention', duration: reduced ? 1500 : 750, iterations: reduced ? 1 : count, easing: 'ease-out',
  });
}

// Compare the underlying records, never the rendered subset or layout coordinates.
export function useAttention(entries: Entries, cue: string | null | undefined,
  board: RefObject<HTMLDivElement | null>, focus: RefObject<Focus | null>) {
  const previous = useRef(entries);
  // Opening a space establishes a baseline. Never replay an earlier camera move.
  const seen = useRef(cue);
  useEffect(() => {
    const old = new Map(previous.current.map(e => [e.item.id, e]));
    previous.current = entries;
    const changes = new Map<string, number>();
    for (const e of entries) {
      const before = old.get(e.item.id);
      if (!before) changes.set(e.item.id, 1);
      else if (displayStage(before) !== displayStage(e)) changes.set(e.item.id, 2);
      else if (JSON.stringify({ ...before, placement: null }) !== JSON.stringify({ ...e, placement: null }))
        changes.set(e.item.id, 1);
    }
    let target: string | undefined;
    if (cue && cue !== seen.current) {
      seen.current = cue;
      try {
        const { id, action } = JSON.parse(cue);
        if (entries.some(e => e.item.id === id)) {
          changes.set(id, 3);
          if (action === 'focus') target = id;
        }
      } catch { /* Ignore malformed hints. */ }
    }
    if (!changes.size || !board.current) return;
    const cards = new Map(Array.from(board.current.querySelectorAll<HTMLElement>('.react-flow__node[data-id]'),
      node => [node.dataset.id!, node.querySelector<HTMLElement>('.card')]));
    const parents = new Map(entries.map(e => [e.item.id, e.item.parentId]));
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const pulses = new Map<HTMLElement, number>();
    for (const [id, count] of changes) {
      let visible: string | undefined = id;
      while (visible && !cards.has(visible)) visible = parents.get(visible);
      const card = visible && cards.get(visible);
      if (!visible || !card) continue;
      if (target === id) focus.current?.(visible, reduced);
      pulses.set(card, Math.max(count, pulses.get(card) ?? 0));
    }
    for (const [card, count] of pulses) pulse(card, count, reduced);
  }, [entries, cue, board, focus]);
}


// React Flow positions the node at the saved destination. Animate the offset
// in graph coordinates so zoom never changes the distance or triggers layout.
export function usePlacementMotion(entries: Entries, board: RefObject<HTMLDivElement | null>, localMove: RefObject<boolean>, paused: boolean) {
  const previous = useRef(entries);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = entries;
    if (before === entries) return;
    const local = localMove.current;
    localMove.current = false;
    if (!board.current || local || paused || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const origins = new Map(before.map(e => [e.item.id, e.placement.position]));
    const nodes = new Map(Array.from(board.current.querySelectorAll<HTMLElement>('.react-flow__node[data-id]'),
      node => [node.dataset.id, node]));
    for (const { item, placement } of entries) {
      const from = origins.get(item.id), to = placement.position, node = nodes.get(item.id);
      if (!from || !to || !node || (from.x === to.x && from.y === to.y)) continue;
      node.animate([{ translate: `${from.x - to.x}px ${from.y - to.y}px` }, { translate: '0px 0px' }],
        { id: 'placement', duration: 360, easing: 'cubic-bezier(.2,.7,.25,1)' });
    }
  }, [entries, board, localMove, paused]);
}
