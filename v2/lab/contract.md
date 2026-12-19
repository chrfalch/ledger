Lab CLI from repo root: node --import tsx v2/lab/cli.ts CONFIG ACTION [DATA_FILE]
Config private 0600 JSON {url,token,run,operation,revision}. POST /lab with bearer token and Command, JSON Result or {error:string}. For writes DATA_FILE contains {expected,request,data}. Read run/history/pending/review without file. Read run first for version. Writes use UUID request. No automatic retry. Fresh consume alone returns permit:true.
Data by action:
- operator preflight {plan,at} exact Plan with timestamp after checks, revoke {reason}
- parent admit {}, consume {}, record-dispatch {thread}, decide {choice:"accept"|"escalate",digest,reason,tests?:"passed"|"failed"|"not-run",openIssues?:number}
- worker claim {thread}, progress {thread,reason}, blocked {thread,reason}, deliver {thread,base,commit,paths,patch,test,summary,usage}
- patch is git diff --no-color --no-ext-diff --no-renames BASE HEAD, simple text paths only. test exact approved command, summary and usage strings. review returns delivery data plus digest (sha256 of UTF8 patch).

An explicit failed or unrun test or any reported unresolved issue requires escalation. Legacy decisions without these fields remain readable.
