// E6 trusted local fixture. IDs refer to canonical tasks, independent of layout.
export type Section = { key: string; task: string; title: string; text: string }
export type Context = { tasks: string[]; sections: Section[]; gaps: string[]; revision: string }
export type Snapshot = Context & { token: string; used: number; limit: number }
export type Request = {
  action: 'index' | 'adaptive' | 'section' | 'full' | 'history' | 'edit' | 'preview' | 'compact'
  task: string
  key?: string
  token?: string
  input?: unknown
}
export type Response = Record<string, unknown>
export type Invoke = (request: Request) => Response
