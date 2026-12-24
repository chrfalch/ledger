import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './icons';
import type { SubjectRef } from '../search/reference.js';
import { Workflows } from './Workflows';
import './learning.css';

export function Learning({ spaceId, repositories, close, source, subject, workflow }: {
  spaceId: string; repositories: string[]; close: (task?: string, changed?: boolean) => void;
  subject?: SubjectRef; workflow?: string; source?: { id: string; title: string };
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const changed = useRef(false);
  const destination = useRef<string>(undefined);
  const mayClose = () => !dialog.current?.querySelector('[data-workflow-dirty=true]') || window.confirm('Leave? This browser cannot keep your workflow edits.');
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return createPortal(
    <dialog ref={dialog} className="learning workflow-library" aria-label="Workflows" onCancel={event => { event.stopPropagation(); if (!mayClose()) event.preventDefault(); }} onClose={event => { event.stopPropagation(); close(destination.current, changed.current); }}>
      <header>
        <h2>Workflows</h2>
        <button aria-label="Close workflows" onClick={() => mayClose() && dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>
      <Workflows key={spaceId} spaceId={spaceId} repositories={repositories} source={source} subject={subject} workflow={workflow} changed={() => { changed.current = true; }} close={task => { destination.current = task; dialog.current?.close(); }} />
    </dialog>,
    document.body,
  );
}
