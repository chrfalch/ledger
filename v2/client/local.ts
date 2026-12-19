import { runLocal } from './workspace.js';

try {
  const result = runLocal(process.argv.slice(2), process.env);
  if ('help' in result) console.log(result.help);
  else console.log(JSON.stringify(result.data, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}
