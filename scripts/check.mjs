import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testStep = ['test', ['--import', 'tsx', '--test', '--test-timeout=20000', 'tests/unit/*.test.ts', 'tests/integration/*.test.ts']]
const hasTests = existsSync(resolve(root, 'tests'))
for (const [label, args] of [
  ['generate', ['scripts/generate.mjs']],
  ['typecheck', ['scripts/typecheck.mjs']],
  ...(hasTests ? [testStep] : []),
  ['build', ['scripts/build.mjs']],
]) {
  console.log(`\n[check] ${label}`)
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) {
    console.error(`[check] ${label} failed (exit ${result.status ?? 1}${result.signal ? `, signal ${result.signal}` : ''})`)
    process.exit(result.status ?? 1)
  }
}
console.log(`\n[check] generate, typecheck and build passed. ${hasTests ? 'Tests passed.' : 'Local tests are absent.'}`)
