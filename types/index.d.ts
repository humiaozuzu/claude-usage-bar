export type Window = { percentUsed: number; resetsAt?: string }

export type Reading = {
  fiveHour?: Window
  weekly?: Window
  context?: { tokens: number; window: number; percent: number }
  // The session's estimated cost in US dollars, where the host keeps a ledger.
  cost?: number
}

// When the main loop's prompt cache goes cold, tagged with the session's id.
export type CacheWarmth = { session: string | null; until: number; ttlMs: number }

declare module 'claude-code' {
  interface PluginState {
    'usage-bar': {
      reading: Reading | null
      now: number
      speed: number | null
      // The account's Fable weekly window from the usage endpoint; null when
      // unknown, not offered to this account, or past its reset.
      fable: Window | null
      // When this session's prompt cache goes cold; null until a response.
      cache: CacheWarmth | null
      // The main loop's model as `$.session.model()` last answered it.
      model: string | null
    }
  }
}
