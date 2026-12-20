import { useEffect, useRef, useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { normalizePackage, exactVersion } from '../core/npm-release.js';
import { loadNpm, sendNpm, Rejected, uuid, type NpmEdit } from './api';
import { Icon } from './icons';

type Draft = { name: string; version: string; kind: 'tracking' | 'delivery'; revision?: number };

export function TaskNpm({ entry, space, addRequest, disabled, refresh }: {
  entry: SpaceView['entries'][number]; space: string; addRequest: number;
  disabled: boolean; refresh: () => Promise<void>;
}) {
  const taskId = entry.item.id;
  const links = entry.npmLinks ?? [];
  const [draft, edit] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<NpmEdit>();
  const [busy, setBusy] = useState(false);
  const consumed = useRef(0);
  function add() {
    edit({ name: '', version: '', kind: 'delivery' });
    setError('');
  }
  useEffect(() => {
    if (addRequest && consumed.current !== addRequest) {
      consumed.current = addRequest;
      if (!draft && !busy && !retry) add();
    }
  }, [addRequest, draft, busy, retry]);

  async function submit(input?: NpmEdit) {
    if (busy || disabled) return;
    setBusy(true);
    setNotice('');
    setError('');
    let command = input;
    try {
      if (!command && draft) {
        const name = normalizePackage(draft.name.trim());
        const version = exactVersion(draft.version.trim());
        let revision = draft.revision;
        if (revision === undefined) {
          const old = (await loadNpm(space, taskId)).find(l => l.name === name && l.version === version);
          if (old && !old.removed) throw new Rejected('Already linked. Edit the existing release.');
          revision = old?.revision ?? 0;
        }
        command = { action:'link-npm', taskId, name, version, kind:draft.kind, revision, operation:uuid() };
      }
      if (!command) return;
      await sendNpm(space, command);
      if (command.action === 'refresh-npm') setNotice('Refresh queued for ' + command.name + '. Registry limits apply.');
      command = undefined;
      setRetry(undefined);
      edit(undefined);
      await refresh();
    } catch (cause) {
      if (command && !(cause instanceof Rejected)) {
        setRetry(command);
        setError('Update unconfirmed. Retry the same change.');
      } else {
        setRetry(undefined);
        setError(cause instanceof Error ? cause.message : 'Could not update release');
        if (cause instanceof Rejected) await refresh();
      }
    } finally { setBusy(false); }
  }

  if (!links.length && !draft && !error) return null;
  return <fieldset id="task-npm" className="task-pulls" aria-label="npm releases"
    data-unsaved-npm={!!retry || busy || !!draft && !!(draft.name || draft.version)} disabled={disabled || busy}>
    <div className="pull-line"><h3>npm releases</h3>
      <button type="button" className="pull-add" disabled={!!draft || !!retry} onClick={add}><Icon name="add" />Add</button>
    </div>
    {links.map(({name,version,revision,kind,status,checkedAt}) => {
      const label = name + '@' + version;
      const base = {taskId,name,version,revision};
      return <div className="pull-row" key={label} data-outcome={['withdrawn','changed'].includes(status) ? 'blocked' : status}>
        <div className="pull-main">
          <a href={'https://www.npmjs.com/package/' + name + '/v/' + version} style={{overflowWrap:'anywhere'}}
            target="_blank" rel="noreferrer">{label}</a>
          <small>{kind === 'delivery' ? 'Requires publication' : 'Tracking only'} · {status === 'missing' ? 'Not published' : status}</small>
          <small>{checkedAt ? 'Checked ' + new Date(checkedAt).toLocaleString() : 'Awaiting registry check'}</small>
        </div>
        <button type="button" aria-label={'Refresh '+label} disabled={!!draft || !!retry}
          onClick={()=>void submit({...base,action:'refresh-npm',operation:uuid()})}><Icon name="refresh" /></button>
        <button type="button" aria-label={'Edit '+label} disabled={!!draft || !!retry}
          onClick={()=>{ setError(''); edit({...base,kind}); }}><Icon name="edit" /></button>
        <button type="button" aria-label={'Remove '+label} disabled={!!draft || !!retry}
          onClick={()=>{ if (window.confirm('Remove '+label+' from this task in every space?'))
            void submit({...base,action:'unlink-npm',operation:uuid()}); }}><Icon name="close" /></button>
      </div>;
    })}
    {draft && !retry && <form className="pull-edit" onSubmit={e=>{ e.preventDefault(); void submit(); }}
      onKeyDown={e=>{ if (e.key === 'Escape') { e.preventDefault(); edit(undefined); setError(''); } }}>
      <small>Public packages only. Ledger sends the package name to registry.npmjs.org.</small>
      <input autoFocus required aria-label="Package name" placeholder="@scope/package" value={draft.name}
        readOnly={draft.revision !== undefined} onChange={e=>edit({...draft,name:e.target.value})}/>
      <input required aria-label="Exact version" placeholder="1.2.3" value={draft.version}
        readOnly={draft.revision !== undefined} onChange={e=>edit({...draft,version:e.target.value})}/>
      <select aria-label="Release requirement" value={draft.kind} onChange={e=>edit({...draft,kind:e.target.value as Draft['kind']})}>
        <option value="delivery">Require publication</option><option value="tracking">Track only</option>
      </select>
      <div className="pull-buttons"><button type="button" onClick={()=>{ edit(undefined); setError(''); }}>Cancel</button>
        <button className="primary" type="submit">Save release</button></div>
    </form>}
    {notice && <small role="status">{notice}</small>}
    {error && <p role="alert">{error}</p>}
    {retry && <button type="button" onClick={()=>void submit(retry)}>Retry release update</button>}
  </fieldset>;
}
