// Keep each installed archive addressable by its digest.
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const { name, version } = json(join(root, 'package.json'))
const [profileName, ...extraArgs] = process.argv.slice(2)
if (!profileName || extraArgs.length || profileName.includes('/') || profileName.includes('\\') ||
    ['.', '..', 'node_modules'].includes(profileName)) {
  throw new Error('Usage: npm run install:profile -- <dsh-profile>')
}
if (/^\d+\.\d+\.\d+-dev(?:[.+-]|$)/.test(version) && profileName !== 'web') {
  throw new Error('Development builds can only be installed in the DSH web profile')
}
const home = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
const profile = join(home, 'profiles', profileName)
const env = { ...process.env, DSH_HOME: home }
function run(program, args) {
  const result = spawnSync(program, args, { cwd: root, env, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(program + ' failed: ' + (result.status ?? result.signal))
}
run(process.execPath, ['scripts/build.mjs'])
mkdirSync(join(root, 'release'), { recursive: true })
run('npm', ['pack', '--ignore-scripts', '--pack-destination', 'release', '--silent'])
const base = name + '-' + version + '.tgz'
const archive = join(root, 'release', base)
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')
const hash = digest(archive)
const destination = join(profile, 'local-bundles', name, hash, base)
mkdirSync(dirname(destination), { recursive: true })
if (!existsSync(destination)) copyFileSync(archive, destination)
if (digest(destination) !== hash) throw new Error('Saved archive verification failed')
const profileManifest = join(profile, 'package.json')
const previous = existsSync(profileManifest) ? json(profileManifest).dependencies?.[name] : undefined
const install = (...args) => run('dsh', ['plugin', '--profile', profileName, ...args])
const installed = join(profile, 'node_modules', name)
const verify = () => {
  const manifest = json(join(profile, 'package.json'))
  if (!manifest.dsh.profile.bundles.includes(name) || json(join(installed, 'package.json')).version !== version ||
      digest(join(installed, 'lib/client.js')) !== digest(join(root, 'lib/client.js')) ||
      digest(join(installed, 'lib/index.js')) !== digest(join(root, 'lib/index.js'))) {
    throw new Error(`DSH profile ${profileName} does not contain the expected build`)
  }
}
const owner = join(profile, 'plugin-data/antigravity-standby/store-lock/owner.json')
let expectActivation = false
if (previous !== 'file:' + destination) {
  try {
    if (previous) {
      const wasLoaded = existsSync(owner)
      install('remove', name)
      const deadline = Date.now() + 5000
      while (wasLoaded && existsSync(owner) && Date.now() < deadline) await delay(100)
      expectActivation = wasLoaded && !existsSync(owner)
      if (wasLoaded && existsSync(owner)) console.warn(`Profile ${profileName} retained the previous module. Restart its host to activate the new backend.`)
    }
    install('add', destination)
    verify()
    if (expectActivation) {
      const deadline = Date.now() + 8000
      while (!existsSync(owner) && Date.now() < deadline) await delay(100)
      if (!existsSync(owner)) throw new Error(`The running host for profile ${profileName} did not activate the replacement`)
    }
  } catch (error) {
    const current = existsSync(profileManifest) ? json(profileManifest).dependencies?.[name] : undefined
    if (current !== previous && previous?.startsWith('file:')) {
      const old = resolve(profile, previous.slice(5))
      if (existsSync(old)) install('add', old)
    }
    throw error
  }
} else verify()
console.log(`DSH profile ${profileName} installed ${name}@${version} (${hash}). Restart the profile if prompted by DSH.`)
