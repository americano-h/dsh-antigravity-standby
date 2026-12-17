import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WorkspaceTypertGenerator } from '@deepseek-ai/dsh-typert-generator'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(root, 'package.json'))
const baseline = { version: '0.3.0-rc.2', tag: 'dsh-v0.3.0-rc.2', commit: '3c8592f5417a5cb74e52832ac656260f3a3b58ee' }

const observedWrite = async (path, value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n'
  try { if (await readFile(path, 'utf8') === text) return } catch (error) { if (error.code !== 'ENOENT') throw error }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
function packageManifest(name) {
  try { return require.resolve(`${name}/package.json`) } catch (initialError) {
    for (const anchor of ['@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-tools']) {
      try { return createRequire(require.resolve(`${anchor}/package.json`)).resolve(`${name}/package.json`) } catch {}
    }
    throw initialError
  }
}

const compilerOptions = {
  target: 'ES2024', types: ['node'], lib: ['ESNext', 'DOM'], module: 'ESNext', moduleResolution: 'Bundler',
  strict: true, skipLibCheck: true, declaration: true, composite: true, rootDir: 'src', outDir: 'lib/types',
  allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true,
}

const prefix = join(tmpdir(), 'dsh-antigravity-standby-generate-')
const workspace = await realpath(await mkdtemp(prefix))
try {
  await symlink(join(root, 'node_modules'), join(workspace, 'node_modules'), 'dir')
  await observedWrite(join(workspace, 'package.json'), { name: 'antigravity-standby-generation-workspace', private: true, type: 'module' })
  const paths = {}
  const references = []
  for (const shortName of ['protocol', 'session', 'session-data', 'scope', 'brand', 'agent', 'tools', 'user-approval', 'subagent', 'workspace']) {
    const name = `@deepseek-ai/dsh-${shortName === 'protocol' ? 'typert-protocol' : shortName}`
    const installedManifest = packageManifest(name)
    const published = JSON.parse(await readFile(installedManifest, 'utf8'))
    if (published.version !== baseline.version) throw new Error(`${name} must be ${baseline.version}; found ${published.version}`)
    const project = join(workspace, 'packages', `${shortName}-types`)
    references.push({ path: `./packages/${shortName}-types/tsconfig.json` })
    await mkdir(project, { recursive: true })
    await symlink(resolve(dirname(installedManifest), '../..'), join(project, 'node_modules'), 'dir')
    const remap = value => typeof value === 'string' ? value.replace('./lib/types/', './decl/') : Array.isArray(value) ? value.map(remap) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remap(item)])) : value
    if (shortName === 'protocol') {
      await cp(join(dirname(installedManifest), 'src'), join(project, 'src'), { recursive: true })
      await observedWrite(join(project, 'package.json'), { name, type: 'module', exports: published.exports })
      await observedWrite(join(project, 'tsconfig.json'), { compilerOptions, include: ['src/**/*.ts'] })
      paths[name] = [join(project, 'src/index.ts')]
      paths[`${name}/*`] = [join(project, 'src/*')]
    } else {
      await cp(join(dirname(installedManifest), 'lib/types'), join(project, 'decl'), { recursive: true })
      await observedWrite(join(project, 'package.json'), { name, type: 'module', exports: remap(published.exports) })
      await observedWrite(join(project, 'tsconfig.json'), { compilerOptions: { ...compilerOptions, rootDir: '.', outDir: 'build' }, include: ['decl/**/*.d.ts'] })
      paths[name] = [join(project, 'decl/index.d.ts')]
      paths[`${name}/*`] = [join(project, 'decl/*')]
    }
  }
  const packageRoot = join(workspace, 'packages/dsh-antigravity-standby')
  await cp(join(root, 'src'), join(packageRoot, 'src'), { recursive: true, filter: source => source !== join(root, 'src/client') })
  await observedWrite(join(packageRoot, 'src/index.ts'), "export { AntigravityStandby } from './service/remote.ts'\nexport type * from './types.ts'\n")
  await observedWrite(join(packageRoot, 'package.json'), {
    name: manifest.name, version: manifest.version, private: true, type: 'module',
    exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './types': { types: './lib/types/types.d.ts', default: './lib/types/types.js' },
      './typert': { types: './lib/typert.host.d.ts', default: './lib/typert.host.js' },
      './remote': { types: './lib/typert.remote-client.d.ts', default: './lib/typert.remote-client.js' },
    },
    files: ['lib/typert.host.js', 'lib/typert.host.d.ts', 'lib/typert.remote-client.js', 'lib/typert.remote-client.d.ts', 'lib/typert.remote-client.d.ts.map'],
  })
  const hostOptions = { ...compilerOptions, paths }
  await observedWrite(join(packageRoot, 'tsconfig.json'), { compilerOptions: hostOptions, include: ['src/index.ts', 'src/types.ts', 'src/service/remote.ts'] })
  await observedWrite(join(workspace, 'tsconfig.host.json'), { compilerOptions: { ...hostOptions, rootDir: '.', outDir: 'host-build' }, files: [], references: [...references, { path: './packages/dsh-antigravity-standby/tsconfig.json' }] })
  const generatorManifest = JSON.parse(await readFile(packageManifest('@deepseek-ai/dsh-typert-generator'), 'utf8'))
  if (generatorManifest.version !== baseline.version) throw new Error(`Generator must be ${baseline.version}`)
  const generator = new WorkspaceTypertGenerator(workspace)
  if (!generator.discover(['host']).some(row => row.package === manifest.name)) throw new Error('Production Remote service was not discovered')
  const artifacts = generator.generate([manifest.name], ['host'])
  if (artifacts.length !== 1 || !artifacts[0].remote) throw new Error('Expected one production host artifact with Remote client output')
  const artifact = artifacts[0]
  for (const [file, text] of Object.entries({
    'typert.host.js': artifact.js, 'typert.host.d.ts': artifact.dts,
    'typert.remote-client.js': artifact.remote.js, 'typert.remote-client.d.ts': artifact.remote.dts,
    'typert.remote-client.d.ts.map': artifact.remote.dtsMap,
  })) await observedWrite(join(root, 'lib', file), text)
  console.log(`Generated ${manifest.name} production Typert host and antigravityStandby Remote client (${baseline.tag}, ${baseline.commit})`)
} finally {
  const actual = await realpath(workspace)
  const expectedPrefix = join(await realpath(tmpdir()), 'dsh-antigravity-standby-generate-')
  if (!actual.startsWith(expectedPrefix) || dirname(actual) !== await realpath(tmpdir())) throw new Error(`Refusing to remove unexpected workspace ${actual}`)
  await rm(actual, { recursive: true, force: true })
}
