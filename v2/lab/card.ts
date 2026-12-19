import type { Plan } from './types.js';

export function card({ run, operation, revision }: Pick<Plan, 'run' | 'operation' | 'revision'>, nonce: string) {
  const command = JSON.stringify({ run, operation, revision, action: 'history' }).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ledger lab · Run history</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; --bg:#eef1f5; --card:white; --ink:#172436; --accent:#075c59; --rule:#bac7d2 }
@media (prefers-color-scheme:dark) {
  :root { --bg:#10161e; --card:#192431; --ink:#edf4ff; --accent:#8ce4d6; --rule:#546679 }
}
body { margin:0; background:var(--bg); color:var(--ink); font:1rem/1.55 system-ui,sans-serif }
main { max-width:42rem; margin:5vh auto; padding:clamp(1rem,4vw,2rem); background:var(--card);
  border:1px solid var(--rule); border-radius:1rem; overflow-wrap:anywhere }
h1 { font-size:1.45rem; margin:.4rem 0 }
h2 { font-size:1.1rem }
strong,dt { font-weight:700; color:var(--accent) }
dd { margin:0 0 .7rem }
form:not([hidden]) { display:flex; gap:.6rem; flex-wrap:wrap; align-items:center }
input,button { font:inherit; min-width:0; padding:.55rem .8rem; border:1px solid; border-radius:.4rem }
button { background:var(--accent); color:var(--card); cursor:pointer }
:focus-visible { outline:3px solid var(--accent); outline-offset:3px }
ol { padding-left:1.6rem }
li { border-top:1px solid var(--rule); padding:.8rem 0; white-space:pre-wrap }
</style>
<main>
<strong>Ledger lab · Read only</strong>
<h1 id="title">Run history</h1>
<form autocomplete="off">
<label for="token">Reader token</label>
<input id="token" type="password" required autocomplete="off">
<button>View run</button>
</form>
<p role="status" id="status">The token clears when you reload or disconnect.</p>
<section hidden>
<button id="refresh">Refresh</button> <button id="disconnect">Disconnect</button>
<p id="identity"></p>
<dl><dt>Current state</dt><dd id="state"></dd><dt>Next step</dt><dd id="next"></dd></dl>
<h2>History</h2><ol></ol>
</section>
</main>
<script nonce="${nonce}">
const command = ${command};
const get = id => document.getElementById(id);
const form = document.querySelector('form');
const panel = document.querySelector('section');
let token = '';
async function refresh() {
  get('status').textContent = 'Loading history…';
  get('refresh').disabled = form.querySelector('button').disabled = true;
  try {
    const response = await fetch('/lab', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json', 'X-Lab-Card':'1' },
      body:JSON.stringify(command)
    });
    if (!response.ok) throw Error();
    const result = await response.json();
    get('title').textContent = result.plan.task;
    get('identity').textContent = [command.run, command.operation, 'Revision ' + command.revision].join(' · ');
    get('state').textContent = result.state;
    get('next').textContent = result.next;
    document.querySelector('ol').replaceChildren(...(result.events || []).map(event => {
      const item = document.createElement('li');
      item.value = event.sequence;
      const heading = document.createElement('strong');
      heading.textContent = [event.source, event.action, event.state].join(' · ');
      item.append(heading, '\\n' + new Date(event.at).toLocaleString(), '\\n' + event.reason, '\\nNext step — ' + event.next);
      return item;
    }));
    form.hidden = true;
    panel.hidden = false;
    get('status').textContent = 'Version ' + result.version + ' · Updated ' + new Date().toLocaleTimeString();
    get('token').value = '';
  } catch {
    if (panel.hidden) token = '';
    get('status').textContent = panel.hidden ? 'Unable to load history. Check your reader token.' : 'Refresh failed. Showing earlier data.';
  } finally {
    get('refresh').disabled = form.querySelector('button').disabled = false;
  }
}
form.onsubmit = event => {
  event.preventDefault();
  token = get('token').value.trim();
  get('token').value = '';
  refresh();
};
get('refresh').onclick = refresh;
get('disconnect').onclick = () => location.reload();
</script></html>`;
}
