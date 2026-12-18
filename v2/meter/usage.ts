import { pathToFileURL } from 'node:url';
import { readUsage } from './usage-report.js';

export { readUsage };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, taskId, ...extra] = process.argv.slice(2);
  if (!file || !taskId || extra.length) {
    console.error('Usage: node --import tsx v2/meter/usage.ts HUB.sqlite TASK_ID');
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(readUsage(file, taskId), null, 2));
    } catch {
      console.error('Cannot read usage. Check the existing hub meter file and task ID.');
      process.exitCode = 1;
    }
  }
}
