import {test, afterEach} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {realpathSync,rmSync,mkdtempSync, writeFileSync, symlinkSync, readFileSync, mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {hostname, tmpdir} from 'node:os'
import {advancePin, interruptedWriter, locate, recoverWriter, withExistingWorktree, withWorktree, status} from './worker.js'

const env = {...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}
for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM'].includes(k)) Reflect.deleteProperty(env,k)
function git(cwd:string,...args:string[]) {
  return execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:'pipe'}).trim()
}
const roots = new Set<string>()
afterEach(() => {
  for (const root of roots) rmSync(root, {recursive:true, force:true})
  roots.clear()
})
function fixture(ignore=true) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(),'e5-test-')))
  roots.add(repo)
  git(repo,'init','-q','-b','main')
  git(repo,'config','user.email','test@example.invalid')
  git(repo,'config','user.name','test')
  writeFileSync(join(repo,'.gitignore'),ignore ? '/.ledger-worktrees/\n' : '')
  git(repo,'add','.')
  git(repo,'commit','-qm','base')
  const sha = git(repo,'rev-parse','HEAD')
  git(repo,'commit','--allow-empty','-qm','later')
  return {repo,id:'one',owner:'worker-a',sha}
}
const open = (task:ReturnType<typeof fixture>) => withWorktree(task,s=>s)
test('siblings pin independently and resume dirty files',async()=>{
  const t=fixture()
  const [a,b]=await Promise.all([open(t),open({...t,id:'two'})])
  assert.equal(a.machine,hostname())
  assert.equal(a.dirty,false)
  assert.equal(git(a.path,'rev-parse','HEAD'),t.sha)
  assert.equal(a.branch,'ledger/one')
  assert.equal(a.path,join(t.repo,'.ledger-worktrees','one'))
  for(const path of Object.values(a.paths)) assert.ok(path.startsWith(a.path+'/'))
  assert.equal(Object.values(b.paths).some(p=>p.startsWith(a.path+'/')),false)
  writeFileSync(join(a.path,'draft'),'keep')
  assert.deepEqual(await open(t),{...a,dirty:true})
  assert.equal(readFileSync(join(a.path,'draft'),'utf8'),'keep')
  assert.equal(git(t.repo,'status','--porcelain'),'')
})
test('exclusive callback, release after error and persistent ownership',async()=>{
  const t=fixture()
  await assert.rejects(withWorktree(t,async()=>{
    await assert.rejects(open(t),/writer lock/)
    throw Error('callback failed')
  }),/callback failed/)
  await open(t)
  await assert.rejects(open({...t,owner:'other'}),/drift/)
  await assert.rejects(open({...t,sha:git(t.repo,'rev-parse','HEAD')}),/drift/)
})
test('branch and commit drift are preserved',async()=>{
  const t=fixture(), a=await open(t)
  git(a.path,'switch','-qc','other')
  assert.throws(()=>status(t),/drift/)
  git(a.path,'switch','-q',a.branch)
  git(a.path,'commit','--allow-empty','-qm','local')
  await assert.rejects(open(t),/drift/)
  assert.equal(git(a.path,'log','-1','--format=%s'),'local')
})
test('reject unsafe inputs and existing paths',async()=>{
  await assert.rejects(open(fixture(false)))
  const t=fixture()
  await assert.rejects(open({...t,id:'../bad'}))
  await assert.rejects(open({...t,sha:'HEAD'}))
  mkdirSync(join(t.repo,'.ledger-worktrees','one'),{recursive:true})
  await assert.rejects(open(t),/unmanaged/)
  git(t.repo,'branch','ledger/two')
  await assert.rejects(open({...t,id:'two'}))
})
test('reject symlinks in workspace and build directories',async()=>{
  const t=fixture(), a=await open(t)
  symlinkSync(t.repo,join(a.path,'ios'))
  await assert.rejects(open(t),/unsafe/)
  const u=fixture()
  symlinkSync(t.repo,join(u.repo,'.ledger-worktrees'))
  await assert.rejects(open(u))
})
test('refuse a second checkout of the same branch',async()=>{
  const t=fixture(), a=await open(t)
  git(t.repo,'worktree','add','--force',join(t.repo,'.ledger-worktrees','duplicate'),a.branch)
  await assert.rejects(open(t),/competing checkout/)
})
test('refuse a foreign machine record',async()=>{
  const t=fixture()
  await open(t)
  const file=join(t.repo,'.ledger-worktrees','.state','one.json')
  const record=JSON.parse(readFileSync(file,'utf8'))
  record.identity.machine='foreign-'+hostname()
  writeFileSync(file,JSON.stringify(record))
  await assert.rejects(open(t),/drift/)
})

test('existing-only access and case variants never create a second writer', async () => {
  const task = {...fixture(), id:'91AD-AAAA'}
  await assert.rejects(withExistingWorktree(task, () => {}), /missing/)
  const a = await open(task)
  assert.equal(a.branch, 'ledger/91ad-aaaa')
  await assert.rejects(open({...task, id:task.id.toLowerCase()}), /drift/)
  assert.deepEqual(await withExistingWorktree(task, s => s), a)
  const {file} = locate(task,false)
  const record = JSON.parse(readFileSync(file,'utf8'))
  writeFileSync(file,JSON.stringify({...record, transferredTo:'next'}))
  await assert.rejects(open(task), /transferred/)
  assert.throws(() => advancePin(task,task.sha), /transferred/)
})

test('explicit pin advances only to the observed descendant', async () => {
  const task = fixture()
  const a = await open(task)
  git(a.path,'commit','--allow-empty','-qm','feature')
  const sha = git(a.path,'rev-parse','HEAD')
  assert.throws(() => advancePin(task,task.sha), /drift/)
  const updated = advancePin(task,sha)
  assert.equal((await open(updated)).sha,sha)
  await assert.rejects(open(task), /drift/)
  git(a.path,'reset','--soft',task.sha)
  assert.throws(() => advancePin(updated,task.sha))
})

test('resume the setup journal before and after Git add, refusing partial work', async () => {
  const t = fixture()
  const {file,identity} = locate(t,true)
  const pending = JSON.stringify({identity,preparing:true})
  writeFileSync(file,pending)
  const a = await open(t)
  writeFileSync(file,pending)
  await assert.rejects(withExistingWorktree(t, () => {}), /drift/)
  assert.deepEqual(await open(t),a)
  writeFileSync(file,pending)
  writeFileSync(join(a.path,'keep'),'draft')
  await assert.rejects(open(t), /dirty/)
  assert.equal(readFileSync(join(a.path,'keep'),'utf8'),'draft')
})

test('dead process requires fencing proof; live and stale nonce claims fail', async () => {
  const task = fixture()
  await withWorktree(task, () => {
    assert.throws(() => interruptedWriter(task), /still running/)
  })
  execFileSync(process.execPath, ['--import','tsx','--input-type=module','-e',`
    import {withExistingWorktree} from './v2/worktrees/worker.ts'
    await withExistingWorktree(${JSON.stringify(task)}, () => process.exit(0))
  `])
  const {token} = interruptedWriter(task)
  await assert.rejects(open(task), /writer lock/)
  assert.throws(() => recoverWriter(task,'wrong',() => true), /refused/)
  assert.throws(() => recoverWriter(task,token,() => false), /refused/)
  recoverWriter(task,token,() => true)
  await withExistingWorktree(task, () => {
    assert.throws(() => recoverWriter(task,token,() => true), /still running/)
  })
})
