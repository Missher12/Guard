import assert from 'node:assert/strict'
import test from 'node:test'
import { createHost } from './host.js'
import { openBatchFixture } from './batch-fixture.js'
import { workspace } from './worker.js'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

test('workspace-root/change prevents a prepared batch writing into the next workspace', async t => {
  if (!['darwin', 'win32'].includes(process.platform)) return t.skip()
  const cwd = await workspace(t)
  const h = await openBatchFixture(cwd)
  t.after(h.close)
  const { agent, ctx } = h
  const dependency = ctx.tools.get('load_workspace_dependencies', agent)
  let aborted
  const release = agent.ctx.tools.register({ ...dependency, async execute(args, exec) {
    const result = await dependency.execute(args, exec)
    ctx.emit('session/event', agent.session, { type: 'workspace-root/change', data: { cwd: join(cwd, 'other') } })
    aborted = exec.signal.aborted
    return result
  } })
  try {
    await writeFile(join(cwd, 'demo.txt'), 'old')
    const result = await h.call('guard_file_batch', { action: 'run', files: ['demo.txt'],
      edits: [{oldText: 'old', newText: 'new', count: 1}] })
    assert.equal(aborted, true)
    assert.equal(result.isError, true)
    assert.equal(await readFile(join(cwd, 'demo.txt'), 'utf8'), 'old')
    assert.deepEqual(await readdir(cwd), ['demo.txt'])
  } finally { release() }
})

test('a registry step immediately reflects restrictions and restoration of batch prerequisites', async t => {
  if (!['darwin', 'win32'].includes(process.platform)) return t.skip()
  const h = await openBatchFixture(await workspace(t))
  t.after(h.close)
  const { agent, ctx } = h
  if (typeof ctx.tools.setRoot !== 'function') return t.skip('requires registry')
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')
  const get = () => ToolStep.capture(ctx.tools, agent)
  const keys = ['guard_file_batch', 'guard_office_batch']
  const relevant = step => step.declarations.map(d => d.name).filter(name => keys.includes(name)).sort()
  const first = get()
  assert.deepEqual(relevant(first), keys)
  const lift = agent.ctx.tools.restrict({ deny: ['load_workspace_dependencies'] })
  try { assert.deepEqual(relevant(get()), []) } finally { lift() }
  assert.deepEqual(relevant(get()), keys)
  assert.deepEqual(relevant(first), keys)
})

test('agent-specific deny rules unload without disabling allowed calls', async t => {
  const h = await createHost({ nativeEntry: true, config: { denyTools: ['read'] } })
  t.after(h.close)
  assert.equal((await h.call('read')).isError, true)
  assert.equal(h.counts.reads, 0)
  await h.disable()
  assert.equal((await h.call('read')).isError, false)
  assert.equal(h.counts.reads, 1)
})
