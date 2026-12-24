export type ChangedFile = { path: string; change?: string; lines: number };
/** Whether CI may start on the operator's yes to a review, and what speaks against it. */
export type CiSafety = { safe: true } | { safe: false; why: string; files: string[]; more?: number };

// Plain source, tests and documentation. Any other type needs the operator's look.
const known = /\.(ts|tsx|js|jsx|swift|kt|java|m|mm|h|hpp|c|cc|cpp|css|scss|html|md|mdx|txt|snap|map|svg)$/;
// Folders whose content runs during a build or decides what does.
const folders = new Set(['scripts', 'script', 'bin', 'tools', 'tool', 'ci', 'fastlane', 'gradle', 'buildsrc', 'build-logic', 'patches',
  'node_modules', 'vendor', 'pods', 'hooks.d', 'workflows']);
const names = [
  /^package\.swift$/, /^cmakelists\.txt$/, /^requirements[\w.-]*\.txt$/,
  /\.config\.[a-z]+$/, /\.gradle\.kts?$/, /rc\.[jt]s$/,
  /^(jest|babel|metro|webpack|rollup|vite|vitest|rspack|esbuild|eslint|prettier|turbo|nx|lerna|react-native|fingerprint|codegen)([.-].*)?\.[a-z]+$/,
  /^(gulpfile|gruntfile|jakefile|dangerfile|makefile)\./,
  /^(pre|post)?(install|build|pack|prepare|publish|test)\.[jt]s$/,
  /^setup-?(tests?|jest|env)?\.[jt]sx?$/,
];

function plain({ path, change, lines }: ChangedFile) {
  const parts = path.toLowerCase().split('/'), name = parts.pop()!;
  // A rename hides the old path. No changed lines means a binary, a link or a mode.
  if (!['ADDED', 'MODIFIED', 'CHANGED', 'DELETED'].includes(change ?? '') || !lines) return false;
  if (/[^\x20-\x7e]|\\/.test(path) || parts.some(part => !part || part === '..')) return false;
  if (parts[0] === '.changeset' && parts.length === 1) return name.endsWith('.md');
  return !name.startsWith('.') && known.test(name) && !names.some(pattern => pattern.test(name)) &&
    !parts.some(part => part.startsWith('.') || folders.has(part));
}

// Approving CI runs a stranger's code. One yes covers that only while the
// change cannot alter how CI, a build or an install works. Unknown means no.
// @ref LLP 0021#what-one-yes-allows
export function ciSafety(files: ChangedFile[] | undefined, total: number): CiSafety {
  if (!files || files.length !== total || !total)
    return { safe: false, why: `Ledger could only read ${files?.length ?? 0} of ${total} changed files`, files: [] };
  const found = files.filter(file => !plain(file)).map(file => file.path.replace(/[^\x20-\x7e]/g, '?').slice(0, 200));
  return !found.length ? { safe: true } :
    { safe: false, why: 'It changes files that can alter CI, a build or dependencies, or that Ledger cannot judge', files: found.slice(0, 10), ...(found.length > 10 && { more: found.length - 10 }) };
}
