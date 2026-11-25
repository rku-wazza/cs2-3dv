import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const parserDir = path.join(root, 'modules', 'demo-parser')
const outputDir = path.join(root, 'modules', 'app', 'parser')
const wasmFile = path.join(parserDir, 'target', 'wasm32-unknown-unknown', 'release', 'cs2_demo_parser_wasm.wasm')

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const version = spawnSync('wasm-bindgen', ['--version'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' })
if (version.error || version.status !== 0) {
  console.error('error: install wasm-bindgen-cli 0.2.125 (cargo install wasm-bindgen-cli --version 0.2.125 --locked)')
  process.exit(1)
}
if (version.stdout.trim() !== 'wasm-bindgen 0.2.125') {
  console.error(`error: expected wasm-bindgen-cli 0.2.125, found ${version.stdout.trim()}`)
  process.exit(1)
}

run('cargo', ['build', '--locked', '--manifest-path', path.join(parserDir, 'Cargo.toml'), '--release', '--target', 'wasm32-unknown-unknown'])
run('wasm-bindgen', [wasmFile, '--target', 'web', '--out-name', 'demo_parser', '--out-dir', outputDir])
