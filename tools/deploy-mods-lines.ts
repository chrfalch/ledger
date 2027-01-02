/**
 * The lines tools/deploy.ts prints about what it did to the Claude Code plugins, and the reading of them by `ledger
 * deploy --latest`. One module, so a change to the wording reaches both. It imports nothing: deploy runs on Node 20.12,
 * and must not load the ledger. Deploy installs no plugin while the v1 task list is off, but an older `ledger deploy
 * --latest` loads this file after its fast-forward and expects every field of ModsChanges.
 */

const PREFIX = 'mods     ';

export const modsLines = {
  noClaude: (): string => `${PREFIX}skipped (no claude CLI on PATH)`,
};

const WARNINGS = [/^marketplace \S+ points at .+, not this repo; /, /^skipped install of .+ until /, /^skipped \(no claude CLI on PATH\)$/];

export type ModsChanges = { reinstalled: string[]; installed: string[]; warnings: string[] };

/** The mods that deploy's `stdout` says it installed or reinstalled, and its lines that warn of mods it could not deploy. */
export function readModsLines(stdout: string): ModsChanges {
  const texts = stdout.split('\n').flatMap((line) => (line.startsWith(PREFIX) ? [line.slice(PREFIX.length)] : []));
  const mods = (verb: string): string[] => texts.flatMap((text) => new RegExp(`^${verb} (\\S+) \\(`).exec(text)?.slice(1) ?? []);
  return {
    reinstalled: mods('reinstalled'),
    installed: mods('installed'),
    warnings: texts.filter((text) => WARNINGS.some((warning) => warning.test(text))),
  };
}
