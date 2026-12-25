import assert from 'node:assert/strict'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execute, openBatchFixture } from './batch-fixture.js'
import { python, workspace } from './worker.js'

const supported = ['win32', 'darwin'].includes(process.platform)
const pluginEntry = process.env.DSH_GUARD_TEST_ENTRY ? await import(pathToFileURL(process.env.DSH_GUARD_TEST_ENTRY).href) : await import('../src/index.js')
async function host(t, root, mode, config = {}) {
  const h = await openBatchFixture(root, { mode, config, pluginEntry })
  t.after(h.close)
  return h
}

test('registered batch tool executes through actual DSH workspace-write confinement and returns receipts', { skip: !supported }, async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a.txt'), 'hello')
  const h = await host(t, root, 'workspace-write')
  const result = await h.call('guard_file_batch', { action: 'run', operations: [{ kind: 'copy', source: 'a.txt', destination: 'b.txt' }] })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(result.value.status, 'completed', JSON.stringify(result.value))
  assert.equal(await readFile(path.join(root, 'b.txt'), 'utf8'), 'hello')
  const status = await h.call('guard_file_batch', { action: 'status', id: result.value.id })
  assert.equal(status.value.counts.completed, 1)
  const outside = await h.call('guard_file_batch', { action: 'run', operations: [{ kind: 'copy', source: 'a.txt', destination: '../escape.txt' }] })
  assert.equal(outside.value.status, 'failed')
})

test('the registered shared replacement accepts explicit files and keeps the DSH write boundary', { skip: !supported }, async t => {
  const root = await workspace(t)
  const files = ['甲.txt', '乙.txt']
  for (const file of files) await writeFile(path.join(root, file), '\ufeffpending\r\n')
  const request = { action: 'run', files, edits: [{ oldText: 'pending', newText: 'complete', count: 1 }] }
  const blocked = await host(t, root, 'read-only')
  assert.equal((await blocked.call('guard_file_batch', request)).isError, true)
  assert.equal(await readFile(path.join(root, files[0]), 'utf8'), '\ufeffpending\r\n')
  const h = await host(t, root, 'workspace-write')
  const result = await h.call('guard_file_batch', request)
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(result.value.status, 'completed', JSON.stringify(result.value))
  for (const file of files) assert.equal(await readFile(path.join(root, file), 'utf8'), '\ufeffcomplete\r\n')
  assert.equal((await h.call('guard_file_batch', { action: 'resume', id: result.value.id })).value.counts.completed, 2)
})

test('Office tool resolves the host skill runtime and resumes conversion through the DSH pipeline', { skip: process.platform !== 'darwin' }, async t => {
  const root = await workspace(t)
  await execute(python, ['-B', fileURLToPath(new URL('./office-fixtures.py', import.meta.url)), root])
  const h = await host(t, root, 'workspace-write')
  const kit = { node: process.execPath, cli: process.env.DSH_TEST_OFFICE_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/cli.js' }
  h.ctx.tools.register({ name: 'skill', description: 'Configured Office skill runtime',
    parameters: { type: 'object', properties: { name: { type: 'string' } } },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async () => ({ content: 'Installed engine\n' + JSON.stringify({ libreofficeKit: kit }) }),
  })
  const result = await h.call('guard_office_batch', { action: 'export_pdf', files: [{ path: 'letter.docx' }] })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(result.value.status, 'completed', JSON.stringify(result.value))
  // A pending conversion after a previous interruption must reacquire its engine.
  const recordPath = path.join(root, '.dsh-guard', result.value.id + '.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  record.items[0].status = 'pending'
  await writeFile(recordPath, JSON.stringify(record))
  const { rm } = await import('node:fs/promises')
  await rm(path.join(root, 'guard-output/letter.pdf'))
  const resumed = await h.call('guard_office_batch', { action: 'resume', id: result.value.id })
  assert.equal(resumed.isError, false, JSON.stringify(resumed.content))
  assert.equal(resumed.value.status, 'completed', JSON.stringify(resumed.value))
})

test('read-only policy and denied runtime tool stop writes before user files change', { skip: !supported }, async t => {
  for (const [mode, config] of [['read-only', {}], ['workspace-write', { denyTools: ['load_workspace_dependencies'] }]]) await t.test(mode + JSON.stringify(config), async t => {
    const root = await workspace(t)
    await writeFile(path.join(root, 'a.txt'), 'hello')
    const h = await host(t, root, mode, config)
    const result = await h.call('guard_file_batch', { action: 'run', operations: [{ kind: 'copy', source: 'a.txt', destination: 'b.txt' }] })
    assert.equal(result.isError, true)
    assert.deepEqual(await readdir(root), ['a.txt'])
  })
})

test('successful batch receipts retain ordered targets and canonical items with full details on demand', { skip: !supported }, async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'source.txt'), 'unchanged')
  const h = await host(t, root, 'workspace-write')
  const operations = Array.from({ length: 20 }, (_, i) => ({ kind: 'copy', source: 'source.txt', destination: `out/item-${i}.txt` }))
  const result = await h.call('guard_file_batch', { action: 'run', operations })
  assert.equal(result.isError, false, JSON.stringify(result.content))
  assert.equal(result.value.status, 'completed')
  assert.equal(result.value.items.length, 20)
  const rendered = JSON.parse(result.content[0].text)
  assert.equal(rendered.items, undefined)
  assert.deepEqual(rendered.targets, result.value.items.map(item => item.target))
  assert.deepEqual(rendered.details, { action: 'status', id: result.value.id })
  assert.ok(result.content[0].text.length < JSON.stringify(result.value).length * 0.75)
  const details = await h.call('guard_file_batch', rendered.details)
  assert.deepEqual(JSON.parse(details.content[0].text).items, result.value.items)
  assert.equal(await readFile(path.join(root, 'out/item-19.txt'), 'utf8'), 'unchanged')
})

test('a model step cannot use a workspace dependency replaced after declaration', { skip: !supported }, async t => {
  const root = await workspace(t)
  const h = await host(t, root, 'workspace-write')
  if (typeof h.ctx.tools.setRoot !== 'function') return t.skip('requires the DSH 0.3 registry')
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')
  const { ctx, agent } = h
  const toolStep = ToolStep.capture(ctx.tools, agent)
  assert(toolStep.declares(ctx.tools.get('guard_file_batch', agent)))
  const original = ctx.tools.get('load_workspace_dependencies', agent)
  let invoked = false
  const release = agent.ctx.tools.register({ ...original, execute: async () => {
    invoked = true
    return { python }
  } })
  try {
    const result = await ctx.tools.execute({ agent, toolStep, signal: AbortSignal.timeout(10000),
      calls: [{ type: 'tool-call', name: 'guard_file_batch', id: 'stale', arguments: '{"action":"list"}' }] })
    assert.equal(result.results[0].result.isError, true)
    assert.equal(invoked, false)
  } finally { release() }
  assert.equal((await h.call('guard_file_batch', { action: 'list' })).isError, false)
})

test('runtime preparation remains cancellable before a batch writes anything', { skip: !supported }, async t => {
  const root = await workspace(t)
  const h = await host(t, root, 'workspace-write')
  const { ctx, agent } = h
  const controller = new AbortController()
  const original = ctx.tools.get('load_workspace_dependencies', agent)
  let aborted = false
  const release = agent.ctx.tools.register({ ...original, execute: async (_, exec) => {
    controller.abort()
    aborted = exec.signal.aborted
    return { python }
  } })
  try {
    const args = { action: 'run', files: ['a.txt'], edits: [{ oldText: 'a', newText: 'b', count: 1 }] }
    await writeFile(path.join(root, 'a.txt'), 'a')
    const input = { agent, signal: controller.signal }
    if (typeof ctx.tools.resolve === 'function')
      input.toolSet = await ctx.tools.resolve({ ...input, modelSelection: {} })
    try {
      const name = 'guard_file_batch'
      if (input.toolSet || typeof ctx.tools.setRoot === 'function') {
        const batch = await ctx.tools.execute({ ...input, calls: [
          { type: 'tool-call', id: 'cancel', name, arguments: JSON.stringify(args) },
        ] })
        assert.equal(batch.results[0].result.isError, true)
      } else {
        assert.equal((await ctx.tools.execute({ ...input, callId: 'cancel', name, arguments: args })).isError, true)
      }
    } finally { input.toolSet?.dispose() }
    assert.equal(aborted, true)
    assert.deepEqual(await readdir(root), ['a.txt'])
    assert.equal(await readFile(path.join(root, 'a.txt'), 'utf8'), 'a')
  } finally { release() }
})
