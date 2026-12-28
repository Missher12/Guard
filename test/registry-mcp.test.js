import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFile, rename } from 'node:fs/promises'
import { createHost } from './host.js'
import { workspace } from './worker.js'
import { mcpName, waitUntil, fallbackDefinition } from './mcp-fixture.js'
import { disconnectedMcp } from '../src/availability.js'

test('MCP transport diagnostics take priority over matching business text', () => {
  const matches = (code, message, name='McpToolError', tool=mcpName) =>
    disconnectedMcp(tool, { isError: true, error: { message, info: { name, code } } })
  for (const code of ['MCP_CONNECTION_CLOSED', 'MCP_SERVER_UNAVAILABLE'])
    assert.equal(matches(code, 'transport diagnostic'), true)
  for (const code of ['MCP_TOOL_ERROR', 'MCP_TIMEOUT', 'MCP_REQUEST_FAILED'])
    assert.equal(matches(code, 'Not connected'), false)
  assert.equal(matches('MCP_SERVER_UNAVAILABLE', 'Not connected', 'ApprovalError'), false)
  assert.equal(matches('MCP_SERVER_UNAVAILABLE', 'Not connected', 'McpToolError', 'unrelated'), false)
  assert.equal(disconnectedMcp(mcpName, {isError: true, error: { message: 'Not connected' }}), true)
})

test('stdio MCP disconnect masks the failed registration only and reconnect restores it', {timeout: 30000}, async t => {
  const client = await import('@deepseek-ai/dsh-mcp-client').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
  })
  if (!client?.McpClientHost) return t.skip('requires managed MCP client')
  const cwd = await workspace(t)
  const stop = join(cwd,'offline')
  let instance, status
  const h = await createHost({ cwd, nativeEntry: true, async installRead(ctx) {
    await ctx.plugin(client.McpClientHost)
    const host = ctx.get('mcpClientHost')
    instance = host.mount(host.validate({serverName: 'guard_fixture', transport: 'stdio',
      command: process.execPath, args: [fileURLToPath(new URL('mcp-fixture.js',import.meta.url)), '--server', stop],
      cwd, startupTimeoutMs: 10000, closeTimeoutMs: 2000, toolCallTimeoutMs: 3000,
      failOnStartupError: true, reconnect: { initialDelayMs: 1000, maxDelayMs: 2000, maxAttempts: 3 }}, ['guard-test']))
    status = await instance.ready
  }})
  t.after(h.close)
  const entry = () => h.ctx.tools.get(mcpName,h.agent)
  const shown = async () => (await h.step()).tools.some(d => d.name === mcpName)
  const first = entry()
  assert(first && status.registers(first))
  assert.equal((await h.call(mcpName)).isError, false)
  h.register('read')
  await writeFile(stop, '')
  await waitUntil(() => status.current().state === 'reconnecting','transport did not disconnect')
  const fail = await h.call(mcpName)
  t.diagnostic(JSON.stringify({offline: status.current().state, info: fail.error?.info, message: fail.error?.message}))
  assert.equal(fail.isError, true)
  assert.equal(await shown(), false)
  assert.equal((await h.call('read')).isError, false)
  const release = h.agent.ctx.tools.register(fallbackDefinition(mcpName))
  try { assert.equal((await h.call(mcpName)).value, 'independent') } finally { release() }
  await rename(stop, join(cwd, 'resumed'))
  await waitUntil(() => status.current().state === 'connected', 'transport did not reconnect')
  assert(await shown())
  assert.notEqual(entry(), first)
  assert(status.registers(entry()))
  const reply = await h.call(mcpName)
  assert.equal(reply.isError,false)
  assert.match(reply.content[0].text, /answer=42/)
  await instance.dispose()
  assert.equal(await shown(),false)
})
