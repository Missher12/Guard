// Run on macOS with the four Rust targets, LLVM-MinGW and Cargo dependencies installed.
// This wrapper only affects the packaging subprocess. The normal build keeps local toolchain settings.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

if (process.platform !== 'darwin') throw Error('Build the four release libraries on macOS.')
const root = realpathSync(join(import.meta.dirname, '..'))
const cargo = realpathSync(process.env.CARGO_HOME || join(homedir(), '.cargo'))
const rust = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim()
const flags = [
  '--remap-path-prefix=' + cargo + '=/cargo',
  '--remap-path-prefix=' + root + '=/guard',
  '--remap-path-prefix=' + rust + '=/rust',
]
const env = {
  ...process.env,
  DYLD_FALLBACK_LIBRARY_PATH: [join(rust, 'lib'), process.env.DYLD_FALLBACK_LIBRARY_PATH].filter(Boolean).join(':'),
}
for (const [cpu, arch] of [['x86_64', 'x64'], ['aarch64', 'arm64']]) {
  for (const mac of [true, false]) {
    const target = cpu + (mac ? '-apple-darwin' : '-pc-windows-gnullvm')
    const filename = 'guard-text-' + arch + (mac ? '.dylib' : '.dll')
    const linkerFlag = mac ? '-install_name,@rpath/' + filename : '--no-insert-timestamp'
    if (!mac) {
      const key = 'CARGO_TARGET_' + target.toUpperCase().replaceAll('-', '_') + '_LINKER'
      env[key] ||= cpu + '-w64-mingw32-clang'
    }
    env.CARGO_ENCODED_RUSTFLAGS = [...flags, '-Clink-arg=-Wl,' + linkerFlag].join('\x1f')
    execFileSync(process.execPath, [join(root, 'scripts', 'build-native.js'), target], { env, stdio: 'inherit' })
    const path = join(root, 'src', 'native', filename)
    if (mac) execFileSync('codesign', ['--verify', '--strict', path])
    const bytes = readFileSync(path)
    for (const prefix of [root, cargo, rust, homedir()]) {
      if (prefix.length > 1 && bytes.includes(prefix)) throw Error('Local build path found in ' + filename)
    }
  }
}
