import type {} from '@deepseek-ai/dsh-subprocess'
import type { Context } from '@deepseek-ai/cordis'
import { fail } from '../host/seams.ts'
import type { AgyLaunchOptions } from './adapter.ts'

type Subprocess = Pick<Context['subprocess'], 'resolveExecutable' | 'spawn'>
export interface RuntimeTimeouts { queryMs: number }
export interface ResolvedRuntime {
  command: readonly string[]
  version: string
  unverified: boolean
}

const defaultTimeouts: RuntimeTimeouts = { queryMs: 30_000 }
const installHint = '未找到可用的本地 Antigravity CLI（agy >= 1.5.30）。请先安装官方 agy CLI 并运行 agy acp --login。'

export const MIN_VERIFIED_AGY_VERSION = '1.5.30'
export const MAX_VERIFIED_AGY_VERSION = '1.5.31'

/** Resolves the local official `agy` binary and checks its semver against BKD-03. */
export function createRuntimeResolver(subprocess: Subprocess, timeouts: RuntimeTimeouts = defaultTimeouts): (options: AgyLaunchOptions) => Promise<ResolvedRuntime> {
  const checked = new Map<string, Promise<ResolvedRuntime>>()
  const minVer = parseVersion(MIN_VERIFIED_AGY_VERSION)
  const maxVer = parseVersion(MAX_VERIFIED_AGY_VERSION)

  return async options => {
    ensureActive(options.signal)
    const command = await resolveCommand(options)
    const key = JSON.stringify(command)
    const cached = checked.get(key)
    if (cached) {
      try { return await waitWithSignal(cached, options.signal) } catch (error) {
        ensureActive(options.signal)
        throw error
      }
    }
    const probe = verifyVersion(command, options)
    checked.set(key, probe)
    try {
      return await waitWithSignal(probe, options.signal)
    } finally {
      // The CLI can upgrade in place while DSH is running. Share only in-flight probes.
      checked.delete(key)
    }
  }

  async function resolveCommand(options: AgyLaunchOptions): Promise<readonly string[]> {
    if (options.agyWrapper !== undefined) {
      const node = await resolve(options.nodeExecutable ?? process.execPath, options, 'runtime.resolve', false)
      ensureActive(options.signal)
      return [node, options.agyWrapper]
    }
    return [await resolve(options.agyExecutable ?? 'agy', options, 'runtime.resolve', true)]
  }

  async function resolve(command: string, options: AgyLaunchOptions, stage: string, missingAgy: boolean): Promise<string> {
    return deadline(options, stage, timeouts.queryMs, async signal => {
      try { return await waitWithSignal(subprocess.resolveExecutable(command, undefined, signal), signal) } catch {
        throw new Error('Executable lookup failed')
      }
    }, missingAgy ? installHint : '无法解析 Antigravity CLI 启动所需的可执行程序。')
  }

  async function verifyVersion(command: readonly string[], options: AgyLaunchOptions): Promise<ResolvedRuntime> {
    const raw = await runVersion([...command, '--version'], options)
    const version = raw.trim().replace(/^agy\s+/, '')
    const parsed = parseVersion(version)
    if (compareVersion(parsed, minVer) < 0) {
      fail('RUNTIME_UNAVAILABLE', `当前 agy CLI 版本 (${version}) 低于最低要求 ${MIN_VERIFIED_AGY_VERSION}，请运行 agy update 升级后再试。`, 'runtime.version')
    }
    return { command, version, unverified: compareVersion(parsed, maxVer) > 0 }
  }

  async function runVersion(argv: readonly string[], options: AgyLaunchOptions): Promise<string> {
    return deadline(options, 'runtime.version', timeouts.queryMs, async signal => {
      const handle = subprocess.spawn({
        argv, cwd: options.cwd, graceMs: options.graceMs, signal,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: 'pipe' },
      })
      const outcome = handle.done.then(value => ({ value }), () => ({ value: undefined }))
      let streamFailed = false
      const streamError = (): void => { streamFailed = true }
      handle.stderr?.on('error', streamError)
      handle.stderr?.resume()
      handle.stdout?.on('error', streamError)
      handle.stdout?.resume()
      let text = ''
      try {
        const result = await waitWithSignal(outcome, signal)
        if (!result.value || result.value.exitCode !== 0 || result.value.signal !== null || streamFailed) throw new Error('Preflight command failed')
        const output = handle.collected.stdout?.readFrom(0)
        if (!output || output.lossy) throw new Error('Version output unavailable')
        text = output.text
      } finally {
        let cleanupFailed = false
        try { handle.terminate() } catch { cleanupFailed = true }
        const [range, settled] = await Promise.allSettled([Promise.resolve().then(() => handle.waitForExit()), outcome])
        handle.stderr?.off('error', streamError)
        handle.stdout?.off('error', streamError)
        if (cleanupFailed || range.status !== 'fulfilled' || !range.value || settled.status !== 'fulfilled' || !settled.value.value) {
          throw new Error('Managed preflight cleanup failed')
        }
      }
      if (signal.aborted || streamFailed) throw new Error('Preflight expired')
      return text
    }, 'agy CLI 版本探测失败，请检查本地安装与可执行权限。')
  }
}

async function deadline<T>(options: AgyLaunchOptions, stage: string, timeoutMs: number, operation: (signal: AbortSignal) => Promise<T>, message: string): Promise<T> {
  ensureActive(options.signal)
  const lifetime = new AbortController()
  const cancel = (): void => lifetime.abort()
  options.signal.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, timeoutMs)
  try {
    const result = await operation(lifetime.signal)
    ensureActive(options.signal)
    if (lifetime.signal.aborted) throw new Error('Runtime deadline exceeded')
    return result
  } catch (error) {
    ensureActive(options.signal)
    if (error instanceof Error && error.name === 'RemoteError') throw error
    fail('RUNTIME_UNAVAILABLE', message, stage)
  } finally {
    clearTimeout(timer)
    options.signal.removeEventListener('abort', cancel)
  }
}

function ensureActive(signal: AbortSignal): void {
  if (signal.aborted) fail('PROCESS_EXITED', 'Antigravity 启动已取消。', 'runtime.cancel', false)
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = (): void => reject(new Error('Runtime cancelled'))
    signal.addEventListener('abort', cancel, { once: true })
    promise.then(value => { signal.removeEventListener('abort', cancel); resolve(value) }, error => { signal.removeEventListener('abort', cancel); reject(error) })
    if (signal.aborted) cancel()
  })
}

export interface Version { core: bigint[]; prerelease: string[] }

export function parseVersion(output: string): Version {
  const text = output.trim().replace(/^agy\s+/, '')
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(text)
  const prerelease = match?.[4]?.split('.') ?? []
  if (!match || prerelease.some(part => /^0\d+$/.test(part))) fail('RUNTIME_UNAVAILABLE', 'agy CLI 版本输出无效，已阻止本次启动。', 'runtime.version')
  return { core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)], prerelease }
}

export function compareVersion(left: Version, right: Version): number {
  for (let index = 0; index < 3; index++) {
    if (left.core[index]! !== right.core[index]!) return left.core[index]! < right.core[index]! ? -1 : 1
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) return left.prerelease.length === right.prerelease.length ? 0 : left.prerelease.length === 0 ? 1 : -1
  for (let index = 0; index < Math.max(left.prerelease.length, right.prerelease.length); index++) {
    const a = left.prerelease[index], b = right.prerelease[index]
    if (a === b) continue
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1
    const aNumeric = /^\d+$/.test(a), bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) return BigInt(a) < BigInt(b) ? -1 : 1
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a < b ? -1 : 1
  }
  return 0
}
