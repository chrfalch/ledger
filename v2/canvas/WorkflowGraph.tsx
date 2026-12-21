import { ConditionalBranch } from './ConditionalBranch';
import { BranchSimulation } from './BranchSimulation';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Position } from '@xyflow/react';
import { dependencyCurve } from './dependencyCurve';
import type { Blueprint } from '../procedures/types.js';
import type { Geometry } from './displayGraph';
import { Icon } from './icons';
import { ruleLabel } from './Step';
import { workflowGraph } from './workflowLayout';
import './workflow-graph.css';

function Instructions({ node, titles, close }: {
  node: Blueprint;
  titles: Map<string, string>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const detail = node.description;
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog className="workflow-instructions" aria-labelledby={heading} ref={dialog}
    onCancel={e => e.stopPropagation()} onClose={e => { e.stopPropagation(); close(); }}>
    <header>
      <h2 id={heading}>{node.title}</h2>
      <button type="button" aria-label="Close instructions" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
    </header>
    <div>
      {node.step && <b>{ruleLabel(node.step)}</b>}
      {!!node.dependsOn?.length && <p>Waits for {node.dependsOn.map(key => titles.get(key) ?? key).join(', ')}</p>}
      {detail?.goal && <p>{detail.goal}</p>}
      {detail?.context && <p>{detail.context}</p>}
      {detail?.acceptanceCriteria && <p><b>Done when</b> · {detail.acceptanceCriteria}</p>}
      {!!node.requirements?.length && <p>Requires {node.requirements.join(', ')}</p>}
      {(detail?.repository || detail?.branch) && <p>{detail.repository} {detail.branch}</p>}
      {detail?.pullRequest && <p>{detail.pullRequest}</p>}
      {detail?.links.map((url, i) => <p key={i}>{url}</p>)}
      {!!node.rows?.length && <ul>{node.rows.map((r, i) => <li key={i}>{r.title} {r.link}</li>)}</ul>}
      {node.step && <BranchSimulation step={node.step} title={node.title} />}
    </div>
  </dialog>;
}

function path(from: Geometry, to: Geometry, join: number) {
  return dependencyCurve({
    sourceX: from.x + from.width / 2, sourceY: from.y + from.height, sourcePosition: Position.Bottom,
    targetX: to.x + to.width / 2, targetY: to.y - 2, targetPosition: Position.Top,
  }, join);
}

export function WorkflowGraph({ plan, edit }: { plan: Blueprint; edit?: (key:string) => void }) {
  const viewport = useRef<HTMLDivElement>(null);
  const arrow = useId();
  const [width, resize] = useState(320);
  const [selected, select] = useState<string>();
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) resize(Math.floor(entry.contentRect.width));
    });
    observer.observe(viewport.current!);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => {
    try { return workflowGraph(plan, width); }
    catch { return null; }
  }, [plan, width]);
  if (!layout) return <div ref={viewport} role="alert">Unable to draw this workflow. Check step IDs and prerequisites.</div>;
  const {graph, boxes, steps} = layout;
  const positions = new Map(boxes.map(b => [b.id, b]));
  const titles = new Map([...steps.values()].map(s => [s.key, s.title]));
  const joins = new Map<string, number>();
  for (const edge of graph.edges) {
    const from = positions.get(edge.source)!;
    joins.set(edge.target, Math.max(joins.get(edge.target) ?? 0, from.y + from.height));
  }
  const active = selected && steps.get(selected);
  return <div ref={viewport} className="workflow-graph" role="group" aria-label={plan.title}>
    {layout.width > width && <small>Scroll sideways to see all branches</small>}
    <div className="workflow-viewport">
      <div className="workflow-plane" style={{width:layout.width, height:layout.height}}>
        {boxes.map(box => steps.get(box.id)?.children?.length ?
          <div className="workflow-frame" key={box.id} style={{left:box.x, top:box.y, width:box.width, height:box.height}} /> : null)}
        <svg aria-hidden="true" width={layout.width} height={layout.height}>
          <defs><marker id={arrow} markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="9" refX="6" refY="9">
            <path d="M0 0H12L6 9Z" fill="currentColor" />
          </marker></defs>
          {graph.edges.map(edge => <path key={edge.id} className="workflow-edge"
            d={path(positions.get(edge.source)!, positions.get(edge.target)!, joins.get(edge.target)!)}
            fill="none" stroke="currentColor" strokeWidth="2" markerEnd={'url(#' + arrow + ')'} />)}
        </svg>
        {graph.nodes.map(({id, kind, headerHeight}) => {
          const step = steps.get(id)!;
          const box = positions.get(id)!;
          const inspect = () => edit ? edit(step.key) : select(id);
          const group = kind === 'group';
          if (step.step) return <div key={id} className="workflow-branch" data-node={id} data-kind={kind}
            style={{left:box.x, top:box.y, width:box.width, height:group ? headerHeight : box.height}}>
            <ConditionalBranch step={step.step} title={step.title} onInspect={inspect} />
            {group && <small>Skipping bypasses all steps below in this group</small>}
          </div>;
          const goal = step.description?.goal;
          return <button type="button" className="workflow-node" key={id} data-kind={kind} data-node={id}
            style={{left:box.x, top:box.y, width:box.width, height:group ? headerHeight! - 12 : box.height}}
            aria-label={step.title}
            aria-haspopup={edit ? undefined : "dialog"} onClick={inspect}>
            <span className="workflow-node-label">
              {group && <span>{step.children!.length === 1 ? '1 step' : step.children!.length + ' steps'}</span>}
              {!group && <span>Always</span>}
              <Icon name="unfold" />
            </span>
            <b>{step.title}</b>
            {!group && goal && <span className="workflow-goal">{goal}</span>}
          </button>;
        })}
      </div>
    </div>
    {active && <Instructions node={active} titles={titles} close={() => select(undefined)} />}
  </div>;
}
