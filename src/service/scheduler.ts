type Waiter = { cwd: string; dispatch?: () => Promise<void>; resolve?: () => void; reject?: (error: Error) => void; order: number }

/** A lease covers the entire managed process range, including approvals and cleanup. */
export class StandbyScheduler {
  private readonly leases = new Map<string, string>()
  private readonly waiters = new Map<string, Waiter>()
  private readonly jobs = new Map<string, Promise<void>>()
  private readonly followups = new Map<string, { cwd: string; dispatch: () => Promise<void>; order?: number }>()
  private readonly owners = new Map<string, () => Promise<void>>()
  private readonly yielding = new Map<string, Promise<void>>()
  private sequence = 0
  private disposed = false
  constructor(private capacity: number, private readonly onError: (agentId: string, error: unknown) => void) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new Error('Invalid process capacity')
  }
  setCapacity(capacity: number): void { this.capacity = capacity; this.pump() }
  get processCount(): number { return this.leases.size }
  hasLease(agentId: string): boolean { return this.leases.has(agentId) }
  registerOwner(agentId: string, yieldIdle: () => Promise<void>): () => void {
    this.owners.set(agentId, yieldIdle)
    return () => { if (this.owners.get(agentId) === yieldIdle) this.owners.delete(agentId) }
  }
  shouldYield(agentId: string): boolean {
    const cwd = this.leases.get(agentId)
    return this.leases.size > this.capacity || [...this.waiters.values()].some(request => request.cwd === cwd || this.leases.size >= this.capacity)
  }
  acquire(agentId: string, cwd: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('Scheduler disposed'))
    if (this.leases.has(agentId)) return Promise.resolve()
    if (this.waiters.has(agentId)) return Promise.reject(new Error('Acquisition already pending'))
    return new Promise<void>((resolve, reject) => {
      this.waiters.set(agentId, { cwd, resolve, reject, order: this.sequence++ })
      this.pump()
    })
  }
  schedule(agentId: string, cwd: string, dispatch: () => Promise<void>, order?: number): void {
    if (this.disposed) return
    if (this.jobs.has(agentId)) { this.followups.set(agentId, { cwd, dispatch, order }); return }
    if (this.leases.has(agentId)) { this.start(agentId, dispatch); return }
    if (!this.waiters.has(agentId)) this.waiters.set(agentId, { cwd, dispatch, order: order ?? this.sequence++ })
    this.pump()
  }
  cancel(agentId: string): void {
    const request = this.waiters.get(agentId)
    this.waiters.delete(agentId)
    this.followups.delete(agentId)
    request?.reject?.(new Error('Scheduler acquisition cancelled'))
  }
  release(agentId: string): void { this.leases.delete(agentId); this.pump() }
  private start(agentId: string, dispatch: () => Promise<void>): void {
    const job = Promise.resolve().then(dispatch).catch(error => { this.onError(agentId, error) }).then(() => {
      if (this.jobs.get(agentId) === job) this.jobs.delete(agentId)
      const followup = this.followups.get(agentId)
      this.followups.delete(agentId)
      if (followup) this.schedule(agentId, followup.cwd, followup.dispatch, followup.order)
    })
    this.jobs.set(agentId, job)
    void job.catch(error => this.onError(agentId, error))
  }
  private pump(): void {
    if (this.disposed) return
    const requests = [...this.waiters].sort((a, b) => a[1].order - b[1].order)
    for (const [agentId, request] of requests) {
      if (this.leases.size >= this.capacity) break
      if ([...this.leases.values()].includes(request.cwd)) continue
      this.waiters.delete(agentId)
      this.leases.set(agentId, request.cwd)
      request.resolve?.()
      if (request.dispatch) this.start(agentId, request.dispatch)
    }
    for (const [agentId, cwd] of this.leases) {
      if (this.yielding.has(agentId) || ![...this.waiters.values()].some(request => request.cwd === cwd || this.leases.size >= this.capacity)) continue
      const yieldIdle = this.owners.get(agentId)
      if (!yieldIdle) continue
      const job = Promise.resolve().then(yieldIdle).catch(error => this.onError(agentId, error))
      this.yielding.set(agentId, job)
      void job.finally(() => { this.yielding.delete(agentId) }).catch(error => this.onError(agentId, error))
    }
  }
  async drain(): Promise<void> { while (this.jobs.size || this.yielding.size) await Promise.all([...this.jobs.values(), ...this.yielding.values()]) }
  async dispose(): Promise<void> {
    this.disposed = true
    for (const agentId of this.waiters.keys()) this.cancel(agentId)
    await this.drain()
  }
}
