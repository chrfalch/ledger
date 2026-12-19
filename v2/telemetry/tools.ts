import { validXcodeVersion } from '../core/requirements.js';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

async function read(command: string, args: string[], cwd?: string) {
  const { stdout } = await promisify(execFile)(command, args, { cwd, timeout: 2500, maxBuffer: 4096 });
  return stdout.trimEnd();
}

// Only explicitly configured GitHub checkouts are probed. Never send paths,
// Git URLs, command output or error messages to the hub.
export async function tools(config: string, probe = read): Promise<string[]> {
  const paths = JSON.parse(config);
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) throw Error('Expected a checkout map');
  const repos = Object.entries(paths);
  if (repos.length > 12) throw Error('Too many repositories');
  const checks = repos.map(async ([name, path]) => {
    const label = 'repo.' + name.replace('/', '.');
    if (!/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(name) || label.length > 48 ||
        typeof path !== 'string' || !isAbsolute(path)) return;
    const git = (...args: string[]) => probe('git', args, path);
    if (await git('rev-parse', '--is-inside-work-tree', '--show-prefix') !== 'true') return;
    const origin = (await git('remote', 'get-url', 'origin')).toLowerCase().replace(/\.git$/, '');
    if (![ 'https://github.com/', 'git@github.com:', 'ssh://git@github.com/' ].some(prefix => origin === prefix + name)) return;
    await git('rev-parse', '--verify', 'HEAD^{commit}');
    return label;
  });
  checks.push(probe('xcodebuild', ['-version']).then(output => {
    const version = output.split(/\r?\n/, 1)[0].match(/^Xcode ([0-9.]+)$/)?.[1];
    return version && validXcodeVersion(version) ? 'tool.xcode.' + version : undefined;
  }));
  const labels = await Promise.allSettled(checks);
  return ['runtime.node' + process.versions.node.split('.')[0],
    ...labels.flatMap(r => r.status === 'fulfilled' && r.value ? [r.value] : [])];
}
