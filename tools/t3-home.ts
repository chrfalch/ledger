import { homedir } from 'node:os';
import path from 'node:path';

/**
 * The folder T3 Code keeps its data in: $T3CODE_HOME, else ~/.t3, which T3 Code uses when that is not set. `home` stands
 * for the home folder, such as `~` for a path to show. Its own module: deploy runs on Node 20.12 and must not load the ledger.
 */
export function t3Home(env: { T3CODE_HOME?: string; HOME?: string }, home = env.HOME || homedir()): string {
  return env.T3CODE_HOME || path.join(home, '.t3');
}
