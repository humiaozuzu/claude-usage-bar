export type Window = { percentUsed: number; resetsAt?: string }

export type Reading = {
  fiveHour?: Window
  weekly?: Window
  // A Claude gateway's spend limit, from its own estimate; no amounts.
  spend?: Window
  context?: { tokens: number; window: number; percent: number }
  // The session's estimated cost in US dollars, where the host keeps a ledger.
  cost?: number
}

// The organization's usage-credit spend this month, for plans with no 5h / 7d
// windows (Enterprise). `percentUsed` is null when there is no cap. Amounts are
// in cents of `currency`; absent where the source gives only a percentage.
export type OrgSpend = {
  percentUsed: number | null
  usedCents?: number
  limitCents?: number
  currency?: string
  resetsAt?: string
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
      // The usage endpoint's usage-credit spend; null when unknown or not enabled.
      org: OrgSpend | null
      // When this session's prompt cache goes cold; null until a response.
      cache: CacheWarmth | null
      // The main loop's model as `$.session.model()` last answered it.
      model: string | null
    }
  }
}
