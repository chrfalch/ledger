import { ownership } from './tree.js';

try {
  const [file, root, ...command] = process.argv.slice(2);
  if (!file || !root || !command.length) throw Error('Expected DATABASE TREE COMMAND');
  console.log(JSON.stringify(ownership(file, root, ...command), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ownership trial failed');
  process.exitCode = 1;
}
