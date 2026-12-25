import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { python, worker, workspace } from './worker.js'
import { compactShellResult } from '../src/compact.js'

test('file journal checkpoints equal full encoding, including shared rules and late failures', async t => {
  const root = await workspace(t)
  const script = String.raw`
import json, pathlib, runpy, sys
worker, root = map(pathlib.Path, sys.argv[1:])
sys.path.insert(0, str(worker.parent))
api = runpy.run_path(str(worker))
for n in (1, 2, 3, 10, 100):
    path = root / "checkpoint.json"
    rows = [dict(index=i, operation={"kind":"replace_text", "source":"中文"+str(i)}, status="pending") for i in range(n)]
    record = dict(id="id", family="files", items=rows, sharedEdits=[dict(oldText='",]', newText="新", count=1)])
    save = api["record_writer"](path, record)
    save()
    assert path.read_bytes() == api["encode_record"](record)
    for i, row in enumerate(rows):
        for state in ("uncertain", "completed" if i % 2 else "failed"):
            row["status"] = state
            if state == "failed": row["error"] = "中文\n\\"
            save(row)
            assert path.read_bytes() == api["encode_record"](record)
    before = path.read_bytes()
    rows[-1]["error"] = "X" * (2 * 1024 * 1024)
    try:
        save(rows[-1])
    except ValueError as e:
        assert "2 MiB" in str(e)
    else:
        raise AssertionError("oversized checkpoint accepted")
    assert path.read_bytes() == before
`
  execFileSync(python, ['-B', '-c', script, worker, root])
})

test('mixed terminators keep their bytes and unpaired surrogates prevent folding', () => {
  const block = 'A 1 2 3 4 5 6 7 8 9\r\nB 1 2 3 4 5 6 7 8 9\rC 1 2 3 4 5 6 7 8 9\n'
  const text = 'head\r\n' + block.repeat(300) + 'tail'
  const decision = {kind:'accept'}
  const fold = input => compactShellResult('bash', {value:{exitCode:0},content:[{type:'text',text:input}]}, decision)
  assert.equal(fold(text).content[0].text, 'head\r\n' + block + '[previous 3 lines repeated 299 more times]\ntail')
  for (const s of [text+'\ud800', 'x'.repeat(8192), '\n'.repeat(512), 'word\u2028'.repeat(900)]) assert.equal(fold(s),decision)
})

test('repetition ending at CRLF keeps the last distinct line on very large input', () => {
  const head = 'begin\r\n', line = 'ok a b c d e f g\r'
  const raw = head + line.repeat(100001) + '\nend'
  const result = {value:{exitCode:0,stdout:{text:raw}},content:[{type:'text',text:raw}]}
  const out = compactShellResult('bash', result, {kind:'accept'})
  assert.equal(out.content[0].text,head + line + '[previous line repeated 99999 more times]\r' + line + '\nend')
  assert.equal(result.value.stdout.text,raw)
})

test('agent disposal cancels only its active batch, even while preparing dependencies', async () => {
  const {createWorkerRunner} = await import('../src/runtime.js')
  const events = new Map()
  const gates = [], signals = []
  let unload
  const run = createWorkerRunner({
    on: (event, fn) => events.set(event, fn),
    effect: release => { unload = release() },
    tools: {execute: ({signal}) => {
      signals.push(signal)
      const gate = Promise.withResolvers()
      gates.push(gate)
      return gate.promise
    }}
  })
  const ctx = {get: key => key === 'sandboxPolicy' ? {resolve: () => ({mode:'workspace-write'})} : undefined}
  const session = {}, a = {ctx,session}, b = {ctx,session}
  const call = agent => run({agent,callId:'test',signal:new AbortController().signal},'files',{action:'list'})
  const first = call(a), second = call(b)
  events.get('agent/disposed')({agent:a})
  assert.equal(signals[0].aborted,true)
  assert.equal(signals[1].aborted,false)
  await assert.rejects(call(a),/已关闭/)
  for (const gate of gates) gate.resolve({value:{python:worker}})
  const stopped = unload()
  await Promise.all([assert.rejects(first,{name:'AbortError'}),assert.rejects(second,{name:'AbortError'}),stopped])
  await assert.rejects(call(b),/已关闭/)
  assert.equal(gates.length,2)
})

test('launch errors require a code after the spawn marker on the same line', async () => {
  const {launchFailure} = await import('../src/probe.js')
  for (const v of ['SPAWN pwsh ENOENT','spawnSync bash EPERM', 'err\rspawn cmd EACCES\nmore'])
    assert.equal(launchFailure(v),true)
  for (const v of ['spawn\r\nENOENT','respawn ENOENT', 'EPERM spawn','spawn ENOENTx','spawn '.repeat(100000)])
    assert.equal(launchFailure(v),false)
})
