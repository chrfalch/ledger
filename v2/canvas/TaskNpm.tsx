import { useState } from 'react';
import type { SpaceView } from '../core/planning.js';
import { Ago } from './Ago';
import { sendNpm, Rejected, uuid, type NpmEdit } from './api';
import { Icon } from './icons';

type Draft = { name: string; version: string; kind: 'tracking' | 'delivery'; revision: number };

export function TaskNpm({ entry, space, disabled, refresh }: {
  entry: SpaceView['entries'][number]; space: string;
  disabled: boolean; refresh: () => Promise<void>;
}) {
  const taskId = entry.item.id;
  const links = entry.npmLinks ?? [];
  const [draft, edit] = useState<Draft>();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<NpmEdit>();
  const [busy, setBusy] = useState(false);
  async function submit(input?: NpmEdit) {
    if (busy || disabled) return;
    setBusy(true);
    setNotice('');
    setError('');
    let command = input;
    try {
      if (!command && draft) {
        command = { ...draft, action:'link-npm', taskId, operation:uuid() };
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
    data-unsaved-npm={!!retry || busy || !!draft && links.some(link => link.name === draft.name && link.version === draft.version && link.kind !== draft.kind)} disabled={disabled || busy}>
    <div className="pull-line"><h3>npm releases</h3></div>
    {links.map(({name,version,revision,kind,status,checkedAt}) => {
      const label = name + '@' + version;
      const base = {taskId,name,version,revision};
      return <div className="pull-row" key={label} data-outcome={['withdrawn','changed'].includes(status) ? 'blocked' : status}>
        <div className="pull-main">
          <a href={'https://www.npmjs.com/package/' + name + '/v/' + version} style={{overflowWrap:'anywhere'}}
            target="_blank" rel="noreferrer">{label}</a>
          <small>{kind === 'delivery' ? 'Requires publication' : 'Tracking only'} · {status === 'missing' ? 'Not published' : status}</small>
          <small>{checkedAt ? <>Checked <Ago at={checkedAt} /></> : 'Awaiting registry check'}</small>
        </div>
        <button type="button" aria-label={'Refresh '+label} disabled={!!draft || !!retry}
          onClick={()=>void submit({...base,action:'refresh-npm',operation:uuid()})}><Icon name="refresh" /></button>
        <button type="button" aria-label={'Edit '+label} disabled={!!draft || !!retry}
          onClick={()=>{ setError(''); edit({name,version,revision,kind}); }}><Icon name="edit" /></button>
        <button type="button" aria-label={'Remove '+label} disabled={!!draft || !!retry}
          onClick={()=>{ if (window.confirm('Remove '+label+' from this task in every space?'))
            void submit({...base,action:'unlink-npm',operation:uuid()}); }}><Icon name="close" /></button>
      </div>;
    })}
    {draft && !retry && <form className="pull-edit" onSubmit={e=>{ e.preventDefault(); void submit(); }}
      onKeyDown={e=>{ if (e.key === 'Escape') { e.preventDefault(); edit(undefined); setError(''); } }}>
      <strong>{draft.name}@{draft.version}</strong>
      <small>Ledger sends the package name to registry.npmjs.org.</small>
      <select autoFocus aria-label="Release requirement" value={draft.kind} onChange={e=>edit({...draft,kind:e.target.value as Draft['kind']})}>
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
