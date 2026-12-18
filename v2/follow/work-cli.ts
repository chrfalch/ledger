import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { answerNotice, pending, postNotice, showNotice } from './work.js';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const [path, action, key, ...extra] = process.argv.slice(2);
  if (!path || extra.length) throw Error('Expected inbox path and command');
  const input = () => readFileSync(0,'utf8');
  function invoke() {
    if (action === 'post' && !key) return postNotice(path,JSON.parse(input()));
    if (action === 'answer' && key) return answerNotice(path,key,input().trim());
    if (action === 'show' && key) return showNotice(path, key);
    if (action === 'count' && !key) {
      const { unread, questions, total } = pending(path);
      return { unread, questions, total };
    }
    if (action === 'pending' && /^\d+$/.test(key ?? '0')) return pending(path,Number(key ?? 0));
    throw Error('Expected post, answer ID, show ID, count or pending [cursor]');
  }
  const result = invoke();
  if (!result) throw Error('Missing inbox or notice');
  console.log(JSON.stringify(result));
}
