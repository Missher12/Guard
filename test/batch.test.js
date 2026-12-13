import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { watch, readFileSync } from 'node:fs'
import { readFile, writeFile, readdir, rm, symlink, mkdir, chmod, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { python, worker, runWorker, workspace } from './worker.js'

test('batch copies, renames and replaces complete UTF-8 files, preserving BOM and CRLF', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a.txt'), '\ufeffhello\r\n')
  await writeFile(path.join(root, 'b.txt'), 'keep')
  await writeFile(path.join(root, 'c.txt'), 'old old')
  const result = await runWorker(root, { action: 'run', operations: [
    { kind: 'copy', source: 'a.txt', destination: 'out/复制.txt' },
    { kind: 'rename', source: 'b.txt', destination: 'renamed.txt' },
    { kind: 'replace_text', source: 'c.txt', edits: [{ oldText: 'old', newText: 'new', count: 2 }] },
  ] })
  assert.equal(result.status, 'completed', JSON.stringify(result))
  assert.equal(result.counts.completed, 3)
  assert.equal(await readFile(path.join(root, 'out/复制.txt'), 'utf8'), '\ufeffhello\r\n')
  assert.equal(await readFile(path.join(root, 'renamed.txt'), 'utf8'), 'keep')
  assert.equal(await readFile(path.join(root, 'c.txt'), 'utf8'), 'new new')
  assert.ok(!(await readdir(root)).includes('b.txt'))
  const again = await runWorker(root, { action: 'resume', id: result.id })
  assert.equal(again.status, 'completed')
  assert.equal(await readFile(path.join(root, 'c.txt'), 'utf8'), 'new new')
})

test('shared replacement checks every explicit path before writing and preserves text bytes', async t => {
  const root = await workspace(t)
  const files = ['一号 [1].txt', '二号.txt']
  const edits = [{ oldText: 'old', newText: 'new', count: 1 }]
  await writeFile(path.join(root, files[0]), '\ufeffold\r\n')
  await writeFile(path.join(root, files[1]), 'old old\n')
  const args = { action: 'run', files, edits }
  const rejected = await runWorker(root, args)
  assert.equal(rejected.status, 'failed')
  assert.equal(rejected.id, null)
  assert.equal(rejected.items[1].target, files[1])
  assert.match(rejected.items[1].error, /匹配数量不符/)
  assert.equal(await readFile(path.join(root, files[0]), 'utf8'), '\ufeffold\r\n')
  await writeFile(path.join(root, files[1]), 'old\n')
  for (const request of [
    { ...args, operations: [{ kind: 'replace_text', source: files[0], edits }] },
    { ...args, files: [files[0], files[0]] },
    { ...args, files: [files[0], '../out.txt'] },
    { action: 'list', files, edits },
  ]) {
    assert.equal((await runWorker(root, request)).status, 'failed')
    assert.equal(await readFile(path.join(root, files[0]), 'utf8'), '\ufeffold\r\n')
  }
  const success = await runWorker(root, args)
  assert.equal(success.status, 'completed', JSON.stringify(success))
  assert.deepEqual(success.items.map(row => row.target), files)
  assert.equal(await readFile(path.join(root, files[0]), 'utf8'), '\ufeffnew\r\n')
  assert.equal(await readFile(path.join(root, files[1]), 'utf8'), 'new\n')
})

test('an interrupted shared replacement resumes pending paths from the durable batch only', { timeout: 30000 }, async t => {
  const root = await workspace(t)
  const files = ['completed.txt', 'pending.txt']
  const tail = '中文\r\n'
  await Promise.all(files.map(file => writeFile(path.join(root, file), 'old ' + tail)))
  // Stop the real worker immediately after it persists its first completed
  // file. An fs.watch race could otherwise kill it in a different state.
  const stopAfterCommit = `import json, os, pathlib, runpy, sys
worker = pathlib.Path(sys.argv[1]); sys.path.insert(0, str(worker.parent))
engine = runpy.run_path(str(worker))
save = engine['atomic_json']
def interrupted_save(path, record):
    save(path, record)
    if record['items'][0]['status'] == 'completed': os._exit(91)
engine['run'].__globals__['atomic_json'] = interrupted_save
engine['run'](json.load(sys.stdin.buffer))`
  const child = spawn(python, ['-B', '-c', stopAfterCommit, worker], { stdio: ['pipe', 'ignore', 'pipe'] })
  child.stdin.end(JSON.stringify({ root, session: 'test-session', request: { action: 'run', files,
    edits: [{ oldText: 'old', newText: 'new', count: 1 }] } }))
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject) })
  assert.equal(code, 91, stderr)
  const first = await stat(path.join(root, files[0]), { bigint: true })
  const { id, status } = (await runWorker(root, { action: 'list' })).items[0]
  assert.equal(status, 'partial')
  assert.equal(await readFile(path.join(root, files[1]), 'utf8'), 'old ' + tail)
  const resumed = await runWorker(root, { action: 'resume', id })
  assert.equal(resumed.id, id)
  assert.equal(resumed.status, 'completed', JSON.stringify(resumed))
  assert.equal(resumed.counts.completed, files.length)
  const after = await stat(path.join(root, files[0]), { bigint: true })
  assert.equal(after.ino, first.ino)
  assert.equal(after.mtimeNs, first.mtimeNs)
  for (const file of files) assert.equal(await readFile(path.join(root, file), 'utf8'), 'new ' + tail)
})

test('collisions, dependent paths, binary text and match-count conflicts cannot partially alter a batch', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a'), 'A')
  await writeFile(path.join(root, 'b'), 'B')
  for (const operations of [
    [{ kind: 'copy', source: 'a', destination: 'fresh' }, { kind: 'move', source: 'b', destination: 'a' }],
    [{ kind: 'rename', source: 'a', destination: 'c' }, { kind: 'rename', source: 'b', destination: 'c' }],
    [{ kind: 'replace_text', source: 'a', edits: [{ oldText: 'A', newText: 'X', count: 2 }] }],
    [{ kind: 'copy', source: 'a', destination: '../outside' }],
    [{ kind: 'copy', source: 'a', destination: 'fresh', edits: [{ oldText: 'A', newText: 'X', count: 1 }] }],
  ]) {
    const result = await runWorker(root, { action: 'run', operations })
    assert.equal(result.status, 'failed', JSON.stringify(result))
    assert.equal(await readFile(path.join(root, 'a'), 'utf8'), 'A')
    assert.equal(await readFile(path.join(root, 'b'), 'utf8'), 'B')
    assert.ok(!(await readdir(root)).includes('fresh'))
  }
  await writeFile(path.join(root, 'binary'), Buffer.from([0, 255, 1]))
  assert.equal((await runWorker(root, { action: 'run', operations: [
    { kind: 'replace_text', source: 'binary', edits: [{ oldText: 'A', newText: 'B', count: 1 }] },
  ] })).status, 'failed')
})

test('read-only sources can be copied intact but cannot be changed by text replacement', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'source.txt'), 'keep')
  await chmod(path.join(root, 'source.txt'), 0o444)
  const copy = await runWorker(root, { action: 'run', operations: [{ kind: 'copy', source: 'source.txt', destination: 'copy.txt' }] })
  assert.equal(copy.status, 'completed', JSON.stringify(copy))
  assert.equal(await readFile(path.join(root, 'copy.txt'), 'utf8'), 'keep')
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.dsh-guard-')))
  const edit = await runWorker(root, { action: 'run', operations: [{ kind: 'replace_text', source: 'source.txt', edits: [{ oldText: 'keep', newText: 'changed', count: 1 }] }] })
  assert.equal(edit.status, 'failed')
  assert.equal(await readFile(path.join(root, 'source.txt'), 'utf8'), 'keep')
})

test('batch refuses symlink ancestors, cross-session resume and modified pending inputs', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a'), 'A')
  if (process.platform !== 'win32') {
    await symlink(os.tmpdir(), path.join(root, 'escape'))
    assert.equal((await runWorker(root, { action: 'run', operations: [
      { kind: 'copy', source: 'a', destination: 'escape/a' },
    ] })).status, 'failed')
  }
  const done = await runWorker(root, { action: 'run', operations: [{ kind: 'copy', source: 'a', destination: 'b' }] })
  assert.equal((await runWorker(root, { action: 'resume', id: done.id }, { session: 'someone-else' })).status, 'failed')
  const file = path.join(root, '.dsh-guard', done.id + '.json')
  const receipt = JSON.parse(await readFile(file, 'utf8'))
  receipt.items[0].status = 'pending'
  await rm(path.join(root, 'b'))
  await writeFile(file, JSON.stringify(receipt))
  await writeFile(path.join(root, 'a'), 'changed')
  const resumed = await runWorker(root, { action: 'resume', id: done.id })
  assert.equal(resumed.status, 'partial')
  assert.equal(resumed.items[0].status, 'failed')
  assert.ok(!(await readdir(root)).includes('b'))
})

test('recovery verifies already-published outputs and never replays an uncertain effect', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a'), 'A')
  const done = await runWorker(root, { action: 'run', operations: [{ kind: 'copy', source: 'a', destination: 'b' }] })
  const file = path.join(root, '.dsh-guard', done.id + '.json')
  const receipt = JSON.parse(await readFile(file, 'utf8'))
  receipt.items[0].status = 'uncertain'
  await writeFile(file, JSON.stringify(receipt))
  assert.equal((await runWorker(root, { action: 'resume', id: done.id })).status, 'completed')
  await writeFile(file, JSON.stringify(receipt))
  await writeFile(path.join(root, 'b'), 'external edit')
  const resumed = await runWorker(root, { action: 'resume', id: done.id })
  assert.equal(resumed.items[0].status, 'uncertain')
  assert.equal(await readFile(path.join(root, 'b'), 'utf8'), 'external edit')
})

test('list/status finds original receipts after lost responses and dependent source mutations are refused', async t => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'a'), 'A')
  const unsafe = await runWorker(root, { action: 'run', operations: [
    { kind: 'move', source: 'a', destination: 'b' }, { kind: 'copy', source: 'a', destination: 'c' },
  ] })
  assert.equal(unsafe.status, 'failed')
  assert.equal(await readFile(path.join(root, 'a'), 'utf8'), 'A')
  const done = await runWorker(root, { action: 'run', operations: [{ kind: 'copy', source: 'a', destination: 'b' }] })
  assert.equal((await runWorker(root, { action: 'list' })).items[0].id, done.id)
  assert.equal((await runWorker(root, { action: 'status', id: done.id })).counts.completed, 1)
  assert.equal((await runWorker(root, { action: 'list' }, { session: 'other' })).items.length, 0)
})

test('explicit continue policy processes independent items after a runtime failure', { skip: process.platform === 'win32' }, async t => {
  const root = await workspace(t)
  const locked = path.join(root, 'locked')
  await mkdir(locked)
  t.after(() => chmod(locked, 0o755).catch(() => {}))
  await chmod(locked, 0o555)
  await writeFile(path.join(root, 'a'), 'A')
  const result = await runWorker(root, { action: 'run', onError: 'continue', operations: [
    { kind: 'copy', source: 'a', destination: 'locked/a' }, { kind: 'copy', source: 'a', destination: 'b' },
  ] })
  assert.equal(result.status, 'partial')
  assert.equal(result.items[0].status, 'failed')
  assert.equal(result.items[1].status, 'completed')
  assert.equal(await readFile(path.join(root, 'b'), 'utf8'), 'A')
})

test('a terminated real worker leaves whole files and resume never replays completed copies', { timeout: 30000 }, async t => {
  const root = await workspace(t)
  const content = Buffer.alloc(1024 * 1024, 0x61)
  await writeFile(path.join(root, 'a'), content)
  const store = path.join(root, '.dsh-guard')
  await mkdir(store)
  let child, interrupted
  const watcher = watch(store, (_event, name) => {
    if (!name?.endsWith('.json') || interrupted) return
    try {
      const receipt = JSON.parse(readFileSync(path.join(store, name), 'utf8'))
      if (receipt.items.some(row => row.status === 'completed') && receipt.items.some(row => row.status === 'pending')) {
        interrupted = receipt
        child.kill()
      }
    } catch { /* Atomic journal replacement can invalidate an earlier watch event. */ }
  })
  t.after(() => { watcher.close(); child?.kill() })
  child = spawn(python, ['-B', worker], { stdio: ['pipe', 'ignore', 'pipe'] })
  child.stdin.end(JSON.stringify({ root, session: 'test-session', family: 'files', request: { action: 'run',
    operations: Array.from({ length: 100 }, (_, i) => ({ kind: 'copy', source: 'a', destination: `out/${i}` })) } }))
  const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject) })
  watcher.close()
  assert.ok(interrupted, 'the worker was interrupted after at least one durable completion')
  assert.notEqual(code, 0)
  const completed = interrupted.items.find(row => row.status === 'completed').target
  const before = await stat(path.join(root, completed), { bigint: true })
  const resumed = await runWorker(root, { action: 'resume', id: interrupted.id })
  assert.ok(['completed', 'partial'].includes(resumed.status), JSON.stringify(resumed))
  const after = await stat(path.join(root, completed), { bigint: true })
  assert.equal(after.ino, before.ino)
  assert.equal(after.mtimeNs, before.mtimeNs)
  for (const name of await readdir(path.join(root, 'out'))) {
    if (/^\d+$/.test(name)) assert.deepEqual(await readFile(path.join(root, 'out', name)), content)
  }
  assert.deepEqual(await readFile(path.join(root, 'a')), content)
})

test('copy checkpoints serialize only their changed row and preserve both durable boundaries', async t => {
  const root = await workspace(t)
  const script = String.raw`
import json
import os
from pathlib import Path
import runpy
import sys

worker, root = map(Path, sys.argv[1:])
sys.path.insert(0, str(worker.parent))
run = runpy.run_path(str(worker))["run"]
root = root.resolve()
(root / "原件").write_bytes(b"guard-copy")
count = 8
encoded_rows, checkpoints = [], []
dumps = json.dumps
def watch_encoding(value, *args, **kwargs):
    if isinstance(value, dict):
        encoded_rows.append(len(value["items"]) if "items" in value else int("operation" in value))
    return dumps(value, *args, **kwargs)
json.dumps = watch_encoding
replace = os.replace
def watch_checkpoint(source, target):
    replace(source, target)
    target = Path(target)
    if target.parent.name == ".dsh-guard" and target.suffix == ".json":
        snapshot = json.loads(target.read_bytes())
        checkpoints.append(snapshot["items"])
os.replace = watch_checkpoint
request = {"action": "run", "operations": [
    {"kind": "copy", "source": "原件", "destination": f"copies/{i}"} for i in range(count)
]}
result = run({"root": str(root), "session": "copy-checkpoints", "family": "files", "request": request})
assert result["counts"]["completed"] == count, result
assert len(checkpoints) == 2 * count + 1
assert all(row["status"] == "pending" for row in checkpoints[0])
for i in range(count):
    preparing, completed = checkpoints[2 * i + 1:2 * i + 3]
    assert [row["status"] for row in preparing] == ["completed"] * i + ["uncertain"] + ["pending"] * (count - i - 1)
    assert [row["status"] for row in completed] == ["completed"] * (i + 1) + ["pending"] * (count - i - 1)
    assert preparing[i]["published"] == completed[i]["published"]
    assert preparing[i]["expected"] == completed[i]["expected"]
assert sum(encoded_rows) <= 3 * count, f"encoded {sum(encoded_rows)} rows for {count} copies"
`
  execFileSync(python, ['-B', '-c', script, worker, root], { timeout: 30000 })
})
