import { execFileSync } from 'node:child_process'
import { copyFileSync, cpSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const crate = join(root, 'rust', 'guard-text')
const manifest = join(crate, 'Cargo.toml')
const targetDirectory = join(crate, 'target')
const nativeDirectory = join(root, 'src', 'native')
const targets = new Map([
  ['x86_64-apple-darwin', 'guard-text-x64.dylib'],
  ['aarch64-apple-darwin', 'guard-text-arm64.dylib'],
  ['x86_64-pc-windows-gnullvm', 'guard-text-x64.dll'],
  ['aarch64-pc-windows-gnullvm', 'guard-text-arm64.dll'],
  ['x86_64-pc-windows-msvc', 'guard-text-x64.dll'],
  ['aarch64-pc-windows-msvc', 'guard-text-arm64.dll'],
])

const requested = process.argv.slice(2)
if (!requested.length) {
  const version = execFileSync('rustc', ['-vV'], { encoding: 'utf8' })
  requested.push(version.match(/^host: (\S+)/m)?.[1])
}
for (const target of requested) {
  if (!targets.has(target)) throw Error(`Unsupported Rust build target: ${target}`)
  execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', manifest,
    '--target-dir', targetDirectory, '--target', target], { stdio: 'inherit' })
  const mac = target.endsWith('-apple-darwin')
  mkdirSync(nativeDirectory, { recursive: true })
  const destination = join(nativeDirectory, targets.get(target))
  copyFileSync(join(targetDirectory, target, 'release', mac ? 'libguard_text.dylib' : 'guard_text.dll'), destination)
  if (mac && process.platform === 'darwin') execFileSync('codesign', ['--force', '--sign', '-', destination])
  console.log(destination)
}

// Include the notices for the code linked into the distributable libraries.
const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim()
const rustDocs = join(sysroot, 'share', 'doc', 'rust')
const notices = join(nativeDirectory, 'notices')
const rustNotices = join(notices, 'rust')
mkdirSync(rustNotices, { recursive: true })
copyFileSync(join(rustDocs, 'COPYRIGHT-library.html'), join(rustNotices, 'COPYRIGHT-library.html'))
cpSync(join(rustDocs, 'licenses'), join(rustNotices, 'licenses'), { recursive: true })
const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1',
  '--manifest-path', manifest], { encoding: 'utf8' }))
for (const pkg of metadata.packages.filter(pkg => pkg.source?.startsWith('registry+'))) {
  copyFileSync(join(dirname(pkg.manifest_path), 'LICENSE-MIT'), join(notices, `${pkg.name}-LICENSE-MIT`))
}
