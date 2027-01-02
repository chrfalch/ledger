export function schema(args?: string[]): unknown;
export function githubArgs(args:string[]): {action:string; operation?:string} | undefined;
export function workflowArgs(args:string[]): import('../procedures/types.js').RepeatRequest
  | import('../procedures/types.js').StepRequest
  | import('../procedures/types.js').ApprovalRequest;
export function roundResult(result:unknown,space:string,base?:string):unknown;
export function workflowResult(input:ReturnType<typeof workflowArgs>,result:unknown,space:string,base?:string):unknown;
export function preferenceArgs(args:string[],explicitSpace:boolean): { input:Record<string,unknown>; publish?:string };
export function publishPreferences(result:unknown,digest:string,env:NodeJS.ProcessEnv,local?:boolean):unknown;
export function roundArgs(args:string[]):
  | { repo:string; since:number }
  | Extract<import('../procedures/types.js').RepeatRequest, { action: 'round-history' }>
  | { repo:string; action:'open'|'add'|'decline'|'link'|'offer'|'skip'|'workflow'|'done'|'finish'|'cancel'|'continue'|'refresh'|'park'|'resume'|'adopt'|'reoffer'|'rereview'|'repin'|'carry'|'reconcile'; offset?:number; token?:string };
export type ImageCommand = { taskId: string } & (
  | { action: 'list-images' }
  | { action: 'add-image'; files: string[]; caption?: string }
  | { action: 'get-image'; imageId: string; out: string }
  | { action: 'remove-image' | 'restore-image'; imageId: string }
  | { action: 'caption-image'; imageId: string; caption: string });
export function isImageCommand(name?: string): boolean;
export function imageArgs(args: string[]): ImageCommand | undefined;
export function findImage<T extends { id: string }>(list: { images: T[]; removed: T[] }, input: { action: string; imageId: string }): T;
export type SavedCommand = { taskId: string; history?: true | number; kind?: undefined }
  | { taskId: string; kind: 'draft' | 'posted' | 'dropped' | 'decision'; operation: string; agent: string; text?: string; head?: string; id?: string };
export function isSavedCommand(name?: string): boolean;
export function savedArgs(args: string[], readStdin?: () => string): SavedCommand | undefined;
export const GITHUB_WAIT_MS: number;
export function githubWait(args: string[], dryRun: boolean): { args: string[]; wait: boolean };
export function githubRetry(input: {action: string; operation?: string}, result: unknown): { action: 'link-status'; operation: string } | undefined;
export function dispatch(origin: string, defaultSpace: string, args: string[], root: string, profile: string, env?: NodeJS.ProcessEnv): Promise<unknown>;
