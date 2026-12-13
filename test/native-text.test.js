import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { python, worker, workspace } from './worker.js'

const binaryDirectory = join(dirname(worker), 'native')
const built = existsSync(binaryDirectory) && readdirSync(binaryDirectory).some(name =>
  process.platform === 'darwin' ? name.endsWith(`-${process.arch}.dylib`) :
    process.platform === 'win32' && name.endsWith(`-${process.arch}.dll`))

test('compiled replacement preserves bytes, edit order and exact non-overlapping counts', {
  skip: !built && process.env.DSH_GUARD_TEST_RUST !== '1',
}, () => {
  const check = String.raw`
from pathlib import Path
import sys

sys.path.insert(0, str(Path(sys.argv[1]).parent))
from native_text import load_library, replace as borrow_replacement

def replace(*args, **kwargs):
    with borrow_replacement(*args, **kwargs) as value:
        return None if value is None else bytes(value)

assert load_library() is not None, "Rust library failed to load"
header = b"\xef\xbb\xbf" + "记录🌊".encode() + b"\r\n"
raw = header + b"aaa\r\ntail\r\n"
edits = [
    {"oldText": "aa", "newText": "区域", "count": 1},
    {"oldText": "区域a", "newText": "完成\r\n", "count": 1},
    {"oldText": "tail", "newText": "", "count": 1},
]
expected = header + "完成\r\n".encode() + b"\r\n\r\n"
assert replace(raw, edits) == expected
assert replace(raw, edits, validate=True) is not None
assert replace(b"a", [{"oldText": "a", "newText": "", "count": 1}]) == b""
assert replace(b"aa", [{"oldText": "a", "newText": "a", "count": 2}]) == b"aa"
same = b"aa"
with borrow_replacement(same, [
    {"oldText": "a", "newText": "b", "count": 2},
    {"oldText": "b", "newText": "a", "count": 2},
]) as result:
    assert result is same, "byte-identical replacement should reuse the original buffer"

assert replace(b"\xffa", edits) is None
assert replace(b"a", [{"oldText": "a", "newText": "\ud800", "count": 1}]) is None
expand = {"oldText": "a", "newText": "x" * 1025, "count": 65536}
for validate in (False, True):
    try:
        replace(b"a" * 65536, [expand], validate=validate)
    except ValueError as error:
        assert str(error) == "输出超过 64 MiB 限制", str(error)
    else:
        raise AssertionError("oversized result accepted")
assert replace(b"a" * 65536, [expand, {"oldText": "x", "newText": "b", "count": 65536 * 1025}]) is None
for bad_count in (1, 3):
    for validate in (False, True):
        try:
            replace(b"aa", [{"oldText": "a", "newText": "b", "count": bad_count}], validate=validate)
        except ValueError as error:
            assert str(error) == "匹配数量不符，未修改文件", str(error)
        else:
            raise AssertionError("incorrect count accepted")
`
  const result = spawnSync(python, ['-B', '-c', check, worker], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})

test('the batch worker writes native results without copying the Rust buffer', {
  skip: !built && process.env.DSH_GUARD_TEST_RUST !== '1',
}, async t => {
  const root = await workspace(t)
  const file = join(root, 'text.txt')
  const prefix = 'x'.repeat(256 * 1024)
  writeFileSync(file, prefix + 'end')
  const wrapper = [
    'import ctypes, runpy, sys',
    'from pathlib import Path',
    'def forbid_copy(*args):',
    '    raise AssertionError("Rust output was copied")',
    'ctypes.string_at = forbid_copy',
    'sys.path.insert(0, str(Path(sys.argv[1]).parent))',
    'runpy.run_path(sys.argv[1], run_name="__main__")',
  ].join('\n')
  const input = JSON.stringify({ root, session: 'native-batch', request: {
    action: 'run', files: ['text.txt'], edits: [{ oldText: 'end', newText: '完成', count: 1 }],
  } })
  const result = spawnSync(python, ['-B', '-c', wrapper, worker], { input, encoding: 'utf8' })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.equal(JSON.parse(result.stdout).status, 'completed', result.stdout)
  assert.equal(readFileSync(file, 'utf8'), prefix + '完成')
})
