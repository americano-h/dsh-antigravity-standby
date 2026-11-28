type CapabilityLevel = 'supported' | 'degraded' | 'unsupported'
type Capabilities = Readonly<Record<string, CapabilityLevel>>

/** Standalone fallback for the registry supplied by the DSH router when present. */
export function createCapabilityRegistry() {
  const providers = new Map<string, Capabilities>()
  return {
    register(id: string, capabilities: Capabilities): () => void {
      if (providers.has(id)) throw new Error('Provider already registered: ' + id)
      const entry = Object.freeze({ ...capabilities })
      providers.set(id, entry)
      return () => {
        if (providers.get(id) === entry) providers.delete(id)
      }
    },
    get(id: string): Capabilities | undefined {
      return providers.get(id)
    },
    list(): string[] {
      return [...providers.keys()]
    },
  }
}
