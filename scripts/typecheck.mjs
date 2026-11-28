import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
const root = resolve(import.meta.dirname, '..')
const configs = ['tsconfig.json', 'tsconfig.client.json']
if (existsSync(resolve(root, 'tsconfig.tests.json'))) configs.push('tsconfig.tests.json')
for (const config of configs) {
  const result = spawnSync(process.execPath, [resolve(root, 'node_modules/typescript/bin/tsc'), '--project', config, '--noEmit', '--composite', 'false'], { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
