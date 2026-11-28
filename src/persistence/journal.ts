import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { CommitInput, StandbyDocument } from '../types.ts'

export interface JournalOptions { fault?: (stage: string) => void | Promise<void> }
export interface JournalPayload { agentId: string; at: string; input: CommitInput }
export interface JournalEntry { version: 1; seq: number; prevHash: string; checksum: string; payload: JournalPayload }
export interface JournalHead { seq: number; checksum: string }
const EMPTY_HEAD: JournalHead = { seq: 0, checksum: '' }

export function storeError(reason: 'STORE_LOCKED' | 'STORE_WRITE_FAILED' | 'STORE_CORRUPT', stage: string): RemoteError {
  const messages = {
    STORE_LOCKED: 'The standby store is owned by another instance.',
    STORE_WRITE_FAILED: 'The standby store could not complete a durable write.',
    STORE_CORRUPT: 'The standby store requires recovery before it can be used.',
  }
  return new RemoteError(`antigravityStandby/${reason}`, messages[reason], { stage, requiresUserAction: true })
}

export function safeAgentId(id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    throw new RemoteError('antigravityStandby/ACCESS_DENIED', 'Invalid standby identity.', { stage: 'store.identity', requiresUserAction: false })
  }
  return id
}

function childPath(root: string, ...parts: string[]): string {
  const target = resolve(root, ...parts)
  if (!target.startsWith(`${resolve(root)}${sep}`)) throw storeError('STORE_CORRUPT', 'store.path')
  return target
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function privateDirectory(path: string): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw storeError('STORE_CORRUPT', 'store.directory')
  await chmod(path, 0o700)
  if (firstCreated) {
    let directory = resolve(path)
    const first = resolve(firstCreated)
    while (directory.startsWith(`${first}${sep}`) || directory === first) {
      await chmod(directory, 0o700)
      await syncDirectory(dirname(directory))
      if (directory === first) break
      directory = dirname(directory)
    }
  }
}

async function privateWrite(path: string, contents: string | Uint8Array): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await handle.writeFile(contents); await handle.sync() } finally { await handle.close() }
}

function checksum(entry: Omit<JournalEntry, 'checksum'>): string {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex')
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseEntry(line: string, head: JournalHead, agentId: string): JournalEntry {
  const raw: unknown = JSON.parse(line)
  if (!object(raw) || raw.version !== 1 || raw.seq !== head.seq + 1 || raw.prevHash !== head.checksum || typeof raw.checksum !== 'string' || !object(raw.payload)) {
    throw storeError('STORE_CORRUPT', 'journal.record')
  }
  const payload = raw.payload
  if (payload.agentId !== agentId || typeof payload.at !== 'string' || !Number.isFinite(Date.parse(payload.at)) || !object(payload.input) || !Array.isArray(payload.input.facts)) {
    throw storeError('STORE_CORRUPT', 'journal.payload')
  }
  const entry = raw as unknown as JournalEntry
  if (checksum({ version: entry.version, seq: entry.seq, prevHash: entry.prevHash, payload: entry.payload }) !== entry.checksum) {
    throw storeError('STORE_CORRUPT', 'journal.checksum')
  }
  return entry
}

interface LockOwner { version: 1; pid: number; instance: string }
function parseOwner(text: string): LockOwner {
  const raw: unknown = JSON.parse(text)
  if (!object(raw) || raw.version !== 1 || !Number.isSafeInteger(raw.pid) || Number(raw.pid) <= 0 || typeof raw.instance !== 'string' || !/^[a-f0-9-]{36}$/.test(raw.instance)) {
    throw storeError('STORE_LOCKED', 'lock.identity')
  }
  return raw as unknown as LockOwner
}

/** Owns the profile lock. Journal records are authoritative; snapshots are disposable caches. */
export class StandbyJournal {
  readonly instance = randomUUID()
  readonly snapshotDiagnostics: string[] = []
  private locked = false
  private constructor(readonly root: string, private readonly options: JournalOptions) {}
  static async open(root: string, options: JournalOptions = {}): Promise<StandbyJournal> {
    const journal = new StandbyJournal(resolve(root), options)
    try {
      await privateDirectory(journal.root)
      await syncDirectory(dirname(journal.root))
      for (const name of ['agents', 'recovery', 'migrations']) await privateDirectory(childPath(journal.root, name))
      await syncDirectory(journal.root)
      await journal.acquire()
      return journal
    } catch (error) {
      if (journal.locked) await journal.close()
      if (error instanceof RemoteError) throw error
      throw storeError('STORE_WRITE_FAILED', 'store.open')
    }
  }
  private async acquire(): Promise<void> {
    const lock = childPath(this.root, 'store-lock')
    try { await mkdir(lock, { mode: 0o700 }) } catch (error) {
      if (codeOf(error) !== 'EEXIST') throw storeError('STORE_LOCKED', 'lock.acquire')
      const guard = childPath(this.root, 'store-lock-recovery')
      try { await mkdir(guard, { mode: 0o700 }) } catch { throw storeError('STORE_LOCKED', 'lock.recovery') }
      try {
        const stat = await lstat(lock)
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw storeError('STORE_LOCKED', 'lock.identity')
        let owner: LockOwner
        try { owner = parseOwner(await readFile(childPath(lock, 'owner.json'), 'utf8')) } catch { throw storeError('STORE_LOCKED', 'lock.identity') }
        let dead = false
        try { process.kill(owner.pid, 0) } catch (error) { dead = codeOf(error) === 'ESRCH' }
        if (!dead) throw storeError('STORE_LOCKED', 'lock.active')
        const confirmed = parseOwner(await readFile(childPath(lock, 'owner.json'), 'utf8'))
        if (confirmed.instance !== owner.instance || confirmed.pid !== owner.pid) throw storeError('STORE_LOCKED', 'lock.changed')
        const archived = childPath(this.root, 'recovery', `lock-${owner.instance}-${randomUUID()}`)
        if (resolve(lock) !== join(this.root, 'store-lock')) throw storeError('STORE_LOCKED', 'lock.path')
        await rename(lock, archived)
        await syncDirectory(childPath(this.root, 'recovery'))
        await syncDirectory(this.root)
        await mkdir(lock, { mode: 0o700 })
      } finally {
        if (resolve(guard) !== join(this.root, 'store-lock-recovery')) throw storeError('STORE_LOCKED', 'lock.path')
        await rm(guard, { recursive: true })
      }
    }
    try {
      await privateWrite(childPath(lock, 'owner.json'), JSON.stringify({ version: 1, pid: process.pid, instance: this.instance }))
      await syncDirectory(lock)
      await syncDirectory(this.root)
      this.locked = true
    } catch {
      throw storeError('STORE_LOCKED', 'lock.persist')
    }
  }
  async agentIds(): Promise<string[]> {
    const entries = await readdir(childPath(this.root, 'agents'), { withFileTypes: true })
    return entries.map(entry => {
      if (!entry.isDirectory() || entry.isSymbolicLink()) throw storeError('STORE_CORRUPT', 'store.agent-directory')
      return safeAgentId(entry.name)
    }).sort()
  }
  private agentPath(id: string): string { return childPath(this.root, 'agents', safeAgentId(id)) }
  async replay(id: string, validate?: (entry: JournalEntry) => void): Promise<{ entries: JournalEntry[]; head: JournalHead }> {
    const directory = this.agentPath(id)
    await privateDirectory(directory)
    const path = childPath(directory, 'journal.jsonl')
    let bytes: Buffer
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.isSymbolicLink()) throw storeError('STORE_CORRUPT', 'journal.file')
      await chmod(path, 0o600)
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try { bytes = await handle.readFile() } finally { await handle.close() }
    } catch (error) {
      if (codeOf(error) === 'ENOENT') throw storeError('STORE_CORRUPT', 'journal.missing')
      throw error
    }
    const entries: JournalEntry[] = []
    let head = { ...EMPTY_HEAD }
    let offset = 0
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset)
      if (newline < 0) {
        const recovery = childPath(this.root, 'recovery', `${safeAgentId(id)}-tail-${randomUUID()}.bin`)
        await privateWrite(recovery, bytes.subarray(offset))
        await syncDirectory(childPath(this.root, 'recovery'))
        const handle = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW)
        try { await handle.truncate(offset); await handle.sync() } finally { await handle.close() }
        break
      }
      try {
        const entry = parseEntry(bytes.subarray(offset, newline).toString('utf8'), head, id)
        validate?.(entry)
        entries.push(entry)
        head = { seq: entry.seq, checksum: entry.checksum }
      } catch { throw storeError('STORE_CORRUPT', 'journal.replay') }
      offset = newline + 1
    }
    return { entries, head }
  }
  async append(id: string, head: JournalHead, payload: JournalPayload): Promise<JournalHead> {
    const directory = this.agentPath(id)
    await privateDirectory(directory)
    await syncDirectory(childPath(this.root, 'agents'))
    const path = childPath(directory, 'journal.jsonl')
    const base = { version: 1 as const, seq: head.seq + 1, prevHash: head.checksum, payload }
    const entry = { ...base, checksum: checksum(base) }
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600)
    try {
      await handle.chmod(0o600)
      await this.options.fault?.('journal.beforeWrite')
      await handle.writeFile(`${JSON.stringify(entry)}\n`)
      await this.options.fault?.('journal.afterWrite')
      await this.options.fault?.('journal.beforeSync')
      await handle.sync()
      await this.options.fault?.('journal.afterSync')
      await this.options.fault?.('journal.beforeDirectorySync')
      await syncDirectory(directory)
    } finally { await handle.close() }
    return { seq: entry.seq, checksum: entry.checksum }
  }
  async snapshot(id: string, head: JournalHead, doc: StandbyDocument): Promise<void> {
    const directory = this.agentPath(id)
    const temporary = childPath(directory, `.snapshot-${randomUUID()}.tmp`)
    let stage = 'snapshot.beforeWrite'
    try {
      await this.options.fault?.(stage)
      const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      try {
        await handle.writeFile(JSON.stringify({ version: 1, head, document: doc }))
        stage = 'snapshot.beforeSync'
        await this.options.fault?.(stage)
        await handle.sync()
      } finally { await handle.close() }
      stage = 'snapshot.beforeRename'
      await this.options.fault?.(stage)
      const destination = childPath(directory, 'snapshot.json')
      if (resolve(temporary) !== join(directory, temporary.slice(directory.length + 1))) throw storeError('STORE_CORRUPT', 'snapshot.path')
      await rename(temporary, destination)
      stage = 'snapshot.afterRename'
      await this.options.fault?.(stage)
      stage = 'snapshot.beforeDirectorySync'
      await this.options.fault?.(stage)
      await syncDirectory(directory)
    } catch {
      this.snapshotDiagnostics.push(stage)
      try {
        if (resolve(temporary).startsWith(`${directory}${sep}.snapshot-`)) await rm(temporary, { force: true })
      } catch { this.snapshotDiagnostics.push('snapshot.cleanup') }
    }
  }
  async close(): Promise<void> {
    if (!this.locked) return
    const lock = childPath(this.root, 'store-lock')
    try {
      const owner = parseOwner(await readFile(childPath(lock, 'owner.json'), 'utf8'))
      if (owner.pid !== process.pid || owner.instance !== this.instance) throw storeError('STORE_LOCKED', 'lock.release-identity')
      if (resolve(lock) !== join(this.root, 'store-lock')) throw storeError('STORE_LOCKED', 'lock.path')
      await rm(lock, { recursive: true })
      await syncDirectory(this.root)
      this.locked = false
    } catch (error) {
      if (error instanceof RemoteError) throw error
      throw storeError('STORE_WRITE_FAILED', 'lock.release')
    }
  }
}
