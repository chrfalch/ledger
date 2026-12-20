export function schema(args?: string[]): unknown;
export function githubArgs(args:string[]): {action:string; operation?:string} | undefined;
export function workflowArgs(args:string[]): Record<string, unknown>;
export function preferenceArgs(args:string[],explicitSpace:boolean): { input:Record<string,unknown>; publish?:string };
export function publishPreferences(result:unknown,digest:string,env:NodeJS.ProcessEnv,local?:boolean):unknown;
export function roundArgs(args:string[]): { repo:string; since:number } | {repo:string;action:string;token?:string};
export const GITHUB_WAIT_MS: number;
export function githubWait(args: string[], dryRun: boolean): { args: string[]; wait: boolean };
export function githubRetry(input: {action: string; operation?: string}, result: unknown): { action: 'link-status'; operation: string } | undefined;
