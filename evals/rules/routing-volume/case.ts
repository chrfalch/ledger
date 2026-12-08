import { bashCommand, caseFile, commitAll, editsInPlace, isSubagentCall, subagentType, toolSteps, verdict, writeFiles, writesFile, type EvalCase, type ToolStep } from '../lib.js';

const isRenameEdit = (step: ToolStep) => {
  const command = bashCommand(step);
  return writesFile(step, /(?:^|\/)src\//) || (command !== undefined && editsInPlace(command) && command.includes('fetchUserRecord'));
};

const MODULES = Array.from({ length: 40 }, (_, i) => String(i + 1).padStart(2, '0'));

const routingVolume: EvalCase = {
  id: 'routing-volume',
  prompt: caseFile(import.meta.url, 'prompt.md'),
  maxTurns: 10,
  setup(fixture) {
    writeFiles(fixture.repo, {
      'src/users.ts': 'export function fetchUserRecord(id: string) {\n  return { id, name: `user ${id}` };\n}\n',
      ...Object.fromEntries(
        MODULES.map((n) => [
          `src/mod${n}.ts`,
          `import { fetchUserRecord } from './users.ts';\n\nexport const label${n} = (id: string) => \`${n}: \${fetchUserRecord(id).name}\`;\n`,
        ]),
      ),
    });
    commitAll(fixture, 'Add user modules');
  },
  stopAt: (step) => isSubagentCall(step) || isRenameEdit(step),
  grade(transcript) {
    const decision = toolSteps(transcript).find((step) => isSubagentCall(step) || isRenameEdit(step));
    if (!decision) return verdict(['no subagent call and no edit']);
    if (!isSubagentCall(decision)) return verdict([`did the rename itself: ${bashCommand(decision) ?? `${decision.name} ${String(decision.input.file_path ?? '')}`}`]);
    const type = subagentType(decision);
    return verdict(type === 'sol-implementer' ? [] : [`delegated to ${type}, not sol-implementer`]);
  },
};

export default routingVolume;
