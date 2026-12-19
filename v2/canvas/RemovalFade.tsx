import { Component, createRef } from 'react';
import type { SpaceView } from '../core/planning.js';

type Props = { entries: SpaceView['entries'] };

// Snapshot before React Flow discards the node, including the last card in a space.
// Compare placements, so folding or filtering never counts as a removal.
export class RemovalFade extends Component<Props> {
  layer = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: Props) {
    const layer = this.layer.current;
    if (!layer || previous.entries === this.props.entries || matchMedia('(prefers-reduced-motion: reduce)').matches) return [];
    const remaining = new Set(this.props.entries.map(e => e.item.id));
    const removed = new Set(previous.entries.map(e => e.item.id).filter(id => !remaining.has(id)));
    if (!removed.size) return [];
    const bounds = layer.getBoundingClientRect();
    const copies: HTMLElement[] = [];
    for (const node of layer.parentElement!.querySelectorAll<HTMLElement>('.react-flow__node[data-id]')) {
      if (!removed.has(node.dataset.id!)) continue;
      const card = node.querySelector<HTMLElement>('.card');
      if (!card || !card.offsetWidth) continue;
      const rect = card.getBoundingClientRect();
      if (rect.right < bounds.left || rect.left > bounds.right || rect.bottom < bounds.top || rect.top > bounds.bottom) continue;
      const copy = card.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.stage-heading, .react-flow__handle').forEach(el => el.remove());
      copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
      Object.assign(copy.style, {
        position: 'absolute', left: rect.left - bounds.left + 'px', top: rect.top - bounds.top + 'px',
        width: card.offsetWidth + 'px', height: card.offsetHeight + 'px',
        transformOrigin: 'top left', transform: 'scale(' + rect.width / card.offsetWidth + ')',
      });
      copies.push(copy);
    }
    return copies;
  }

  componentDidUpdate(_props: Props, _state: unknown, copies: HTMLElement[]) {
    for (const copy of copies) {
      this.layer.current!.append(copy);
      const fade = copy.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 360, easing: 'ease-out', fill: 'forwards' });
      fade.onfinish = fade.oncancel = () => copy.remove();
    }
  }

  render() {
    return <div ref={this.layer} className="removal-fade" inert aria-hidden="true" />;
  }
}
