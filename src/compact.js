function foldLines(text) {
  if (text.length < 512) return text
  // Keep each terminator with its line, including an entire CRLF pair.
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/)
  const pieces = []
  for (let start = 0; start < lines.length;) {
    const line = lines[start]
    let folded = false
    // Small repeated blocks cover build/install loops without removing changing
    // progress, warnings or unique diagnostics. Work is bounded by eight lines.
    for (let width = 1; width <= 8 && start + 4 * width <= lines.length; width++) {
      let end = start + width
      blocks: for (; end + width <= lines.length; end += width)
        for (let offset = 0; offset < width; offset++)
          if (lines[start + offset] !== lines[end + offset]) break blocks
      const copies = (end - start) / width
      if (copies < 4) continue
      const block = lines.slice(start, start + width).join('')
      const eol = block.endsWith('\r\n') ? '\r\n' : block.slice(-1)
      const marker = '[previous ' + (width === 1 ? 'line' : width + ' lines') + ' repeated ' + (copies - 1) + ' more times]' + eol
      if ((copies - 1) * block.length <= marker.length + 24) continue
      pieces.push(block + marker)
      start += copies * width
      folded = true
      break
    }
    if (!folded) { pieces.push(line); start++ }
  }
  const candidate = pieces.join('')
  if (candidate === text || !text.isWellFormed()) return text
  // Proven for the pinned DeepSeek V4 vocabulary (scripts/verify_v4.py).
  // Byte BPE cannot emit more tokens than the candidate's UTF-8 bytes.
  // An original token covers at most 128 bytes and at most one space-
  // separated group containing something other than NBSP. Either bound
  // on the ENTIRE original block must strictly exceed the candidate ceiling.
  const ceiling = Buffer.byteLength(candidate)
  if (Math.ceil(Buffer.byteLength(text) / 128) > ceiling) return candidate
  let groups = 0
  for (const [group] of text.matchAll(/[^ \t\r\n]+/g))
    if (/[^\u00a0]/u.test(group) && ++groups > ceiling) return candidate
  return text
}

/** Only compact the model-facing rendering of successful native shell calls. */
export function compactShellResult(name, result, decision) {
  if ((name !== 'pwsh' && name !== 'bash') || decision.kind !== 'accept' ||
      'value' in decision || 'content' in decision || result.isError ||
      result.value?.exitCode !== 0 || result.value.timedOut || result.value.aborted ||
      result.value.signal || result.value.stopped || result.value.sandbox?.denied || result.value.sandbox?.runnerFailed) return decision
  let changed = false
  const content = result.content.map(block => {
    if (block.type !== 'text') return block
    const text = foldLines(block.text)
    if (text === block.text) return block
    changed = true
    return { ...block, text }
  })
  return changed ? { ...decision, content } : decision
}

/** Compact model-facing write receipts. Explicit status and canonical values
 * retain every item, including the successful work in a partial batch. */
export function renderBatchResult(args, value, enabled = true) {
  const original = JSON.stringify(value)
  const full = () => [{ type: 'text', text: original }]
  if (!enabled || ['read', 'inspect', 'list', 'status'].includes(args.action) ||
      typeof value?.id !== 'string' || !Array.isArray(value.items) || value.items.length < 8) return full()
  const { items, ...summary } = value
  const details = { action: 'status', id: value.id }
  if (value.status === 'partial') {
    const counts = { completed: 0, skipped: 0, failed: 0, pending: 0, uncertain: 0 }
    for (const [index, item] of items.entries()) {
      if (item?.index !== index || typeof item.target !== 'string' || !Object.hasOwn(counts, item.status)) return full()
      counts[item.status]++
    }
    const exceptions = items.filter(item => item.status !== 'completed' && item.status !== 'skipped')
    if (!exceptions.length || Object.keys(counts).some(key => counts[key] !== value.counts?.[key])) return full()
    const text = JSON.stringify({ ...summary, exceptions, details,
      ...(counts.uncertain === 0 ? { resumeAfterFix: { action: 'resume', id: value.id } } : {}) })
    return text.length < original.length * 0.75 ? [{ type: 'text', text }] : full()
  }
  if (value.status !== 'completed' ||
      value.counts?.completed !== value.items.length ||
      ['failed', 'pending', 'uncertain', 'skipped'].some(key => value.counts[key] !== 0)) return full()
  if (!items.every((item, index) => item?.index === index && item.status === 'completed' &&
      typeof item.target === 'string' &&
      Object.keys(item).every(key => ['index', 'status', 'target', 'result'].includes(key)))) return full()
  const common = JSON.stringify(items[0].result)
  let receipt
  if (items.every(item => JSON.stringify(item.result) === common)) {
    receipt = { targets: items.map(item => item.target), result: items[0].result }
  } else {
    if (items.some(item => item.result === undefined) ||
        ['columns', 'rows', 'details'].some(key => Object.hasOwn(summary, key))) return full()
    receipt = { columns: ['target', 'result'], rows: items.map(item => [item.target, item.result]) }
  }
  const text = JSON.stringify({ ...summary, ...receipt, details })
  return text.length < original.length * 0.75 ? [{ type: 'text', text }] : full()
}
