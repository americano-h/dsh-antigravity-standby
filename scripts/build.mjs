import { spawnSync } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { builtinModules, createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const manifest = require('./package.json')
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
run(['scripts/generate.mjs'])

async function observeDeclarations(directory) {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) await observeDeclarations(path)
    else if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.ts.map')) await readFile(path, 'utf8')
  }
}
await observeDeclarations(join(root, 'lib/types'))
run([require.resolve('typescript/bin/tsc'), '--project', 'tsconfig.json', '--emitDeclarationOnly', '--incremental', 'false', '--composite', 'false'])
run([require.resolve('typescript/bin/tsc'), '--project', 'tsconfig.client.json', '--noEmit'])
await mkdir(join(root, 'lib'), { recursive: true })

const publicHostPackages = {
  name: 'public-host-packages',
  setup(context) {
    context.onResolve({ filter: /^@deepseek-ai\// }, args => {
      if (['@deepseek-ai/dsh-subagent/src/assistant-output.ts', '@deepseek-ai/dsh-subagent/src/lifecycle.ts'].includes(args.path)) return
      return { path: args.path, external: true }
    })
  },
}

const hostResult = await build({
  absWorkingDir: root, entryPoints: { index: 'src/index.ts', tools: 'src/tools/preset.ts' }, outdir: 'lib', bundle: true, write: false,
  platform: 'node', format: 'esm', target: 'node22',
  external: [...builtinModules, ...builtinModules.map(name => `node:${name}`)],
  plugins: [publicHostPackages], logLevel: 'info',
})

async function observedWrite(path, text) {
  try { if (await readFile(path, 'utf8') === text) return } catch (error) { if (error.code !== 'ENOENT') throw error }
  await writeFile(path, text)
}
for (const output of hostResult.outputFiles) await observedWrite(output.path, output.text)

const result = await build({
  absWorkingDir: root, entryPoints: ['src/client/index.tsx'], outfile: 'lib/client.js', write: false,
  bundle: true, platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic',
  external: ['react', 'react/*'],
  plugins: [{
    name: 'client-host-modules',
    setup(context) {
      context.onResolve({ filter: /^@deepseek-ai\// }, args => args.path === '@deepseek-ai/dsh-typert-protocol/remote-info' ? undefined : { path: args.path, external: true })
    },
  }],
  loader: { '.png': 'dataurl' }, logLevel: 'info',
})

const output = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory(require){\nvar module={exports:{}};var exports=module.exports;\n${result.outputFiles[0].text}\nreturn module.exports;\n}});\n`
const clientPath = join(root, 'lib/client.js')
await observedWrite(clientPath, output)
console.log('Built production host declarations, host bundle and Web client loader factory')
