import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextUsage, SessionRateLimit, TurnUsage } from 'claude-code'

import type { CacheWarmth, OrgSpend, Reading, Window } from '../types'
import { pillSvg, type Pill, type Segment } from './chips'

const reading = atom({ plugin: 'usage-bar', key: 'reading' } as const, null)
const now = atom({ plugin: 'usage-bar', key: 'now' } as const, 0)
// Output tokens per second of the last main-loop model request.
const speed = atom({ plugin: 'usage-bar', key: 'speed' } as const, null as number | null)
const cache = atom({ plugin: 'usage-bar', key: 'cache' } as const, null as CacheWarmth | null)
const model = atom({ plugin: 'usage-bar', key: 'model' } as const, null as string | null)

// The footer dot's color for each model family, matched by name in the
// model id; a model of any other family gets no dot.
type Family = { id: string; color: string }
const FAMILIES: readonly Family[] = [
  { id: 'opus', color: '#D97757' },
  { id: 'fable', color: '#7C6FD6' },
]

function familyOf(id: string | null): Family | undefined {
  const lower = id?.toLowerCase() ?? ''
  return FAMILIES.find(f => lower.includes(f.id))
}

// Steps shorter than this (a lone tool call) give a noisy rate; keep the last one.
const MIN_SPEED_TOKENS = 50
// No model streams this fast. A higher reading means the response reached the
// hook in one burst (a buffered, retried or non-streaming request), so the
// first-chunk-to-stop span is not generation time.
const MAX_PLAUSIBLE_TPS = 1000

// Tokens per second over first chunk → stop. When that span is implausibly
// short, time from the request being sent instead (time to first token
// included, so it reads low rather than absurd); null if that fails too.
function rateOf(outputTokens: number, firstAt: number, stopAt: number, sentAt: number): number | null {
  for (const from of [firstAt, sentAt]) {
    if (stopAt <= from) continue
    const tps = Math.round(outputTokens / ((stopAt - from) / 1000))
    if (tps <= MAX_PLAUSIBLE_TPS) return tps
  }
  return null
}

type Windows = Pick<Reading, 'fiveHour' | 'weekly' | 'spend'>

function toWindows(rateLimits: SessionRateLimit[]): Windows {
  const pick = (kind: string): Window | undefined => {
    const limit = rateLimits.find(l => l.kind === kind)
    return limit && { percentUsed: limit.percentUsed, resetsAt: limit.resetsAt }
  }
  return { fiveHour: pick('five_hour'), weekly: pick('seven_day'), spend: pick('spend_limit') }
}

// Plan windows are the account's, not the session's, but a session has none
// until its first response. The last ones seen, in `$.store` so every session
// shares them, fill that gap; a window whose reset has passed is dropped.
const WINDOWS_CACHE_KEY = 'lastWindows'

async function windowsFor($: EngineInterface, rateLimits: SessionRateLimit[], at: number): Promise<Windows> {
  const fresh = toWindows(rateLimits)
  try {
    if (fresh.fiveHour || fresh.weekly || fresh.spend) {
      await $.store.set(WINDOWS_CACHE_KEY, fresh)
      return fresh
    }
    const stored = (await $.store.get(WINDOWS_CACHE_KEY)) as Windows | null | undefined
    const live = (w?: Window) => (w && (!w.resetsAt || Date.parse(w.resetsAt) > at) ? w : undefined)
    return { fiveHour: live(stored?.fiveHour), weekly: live(stored?.weekly), spend: live(stored?.spend) }
  } catch {
    return fresh
  }
}

// Two figures are not in the response headers `$.session.usage()` reads,
// only in the account's usage endpoint: the Fable weekly window, a `limits[]`
// row of kind `weekly_scoped` named by `scope.model.display_name`, and the
// usage-credit spend of plans with no 5h / 7d windows (Enterprise), under
// `extra_usage`. The request goes through the host with the session's own
// credential (the plugin never sees it), at most once every five minutes
// across all sessions: the last check, in `$.store`, is shared, and a session
// claims the slot before it asks.
const fable = atom({ plugin: 'usage-bar', key: 'fable' } as const, null as Window | null)
const org = atom({ plugin: 'usage-bar', key: 'org' } as const, null as OrgSpend | null)
// The key predates the spend figure; a value stored without `org` reads as none.
const ACCOUNT_CACHE_KEY = 'fableWindow'
const ACCOUNT_REFRESH_MS = 5 * 60_000
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

type AccountUsage = { window: Window | null; org: OrgSpend | null }
type AccountCache = { checkedAt: number; window: Window | null; org?: OrgSpend | null }

const isRecord = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null
const isAmount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

// The Fable row of a usage answer; null when the account has none.
function fableFrom(body: unknown): Window | null {
  const rows: unknown[] = isRecord(body) && Array.isArray(body.limits) ? body.limits : []
  for (const row of rows) {
    if (!isRecord(row) || row.kind !== 'weekly_scoped' || typeof row.percent !== 'number') continue
    const name = row.scope?.model?.display_name
    if (typeof name !== 'string' || !/fable/i.test(name)) continue
    return { percentUsed: row.percent, resetsAt: typeof row.resets_at === 'string' ? row.resets_at : undefined }
  }
  return null
}

// The usage-credit spend of a usage answer, as
// `extra_usage: { is_enabled, monthly_limit, used_credits, utilization }`,
// amounts in cents; a `monthly_limit` of 0 means no cap. Null when it is not
// enabled or an amount is missing (null amounts are seen on some seats).
function orgFrom(body: unknown): OrgSpend | null {
  const x = isRecord(body) ? body.extra_usage : undefined
  if (!isRecord(x) || x.is_enabled !== true) return null
  const { monthly_limit: limit, used_credits: used } = x
  if (!isAmount(limit) || !isAmount(used)) return null
  const utilization = typeof x.utilization === 'number' ? x.utilization : (used / limit) * 100
  return {
    percentUsed: limit === 0 ? null : Math.min(100, Math.max(0, utilization)),
    usedCents: used,
    limitCents: limit,
    currency: typeof x.currency === 'string' ? x.currency : undefined,
    resetsAt: typeof x.resets_at === 'string' ? x.resets_at : undefined,
  }
}

// The figures as the endpoint answers them now; undefined when it can't be
// asked (no first-party login, refused, rate limited, an unexpected body).
async function fetchAccount($: EngineInterface): Promise<AccountUsage | undefined> {
  try {
    const auth = await $.session.authorize()
    if (auth?.kind !== 'bearer') return undefined
    const res = await $.http.fetch(USAGE_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
    if (!res.ok) return undefined
    const body: unknown = JSON.parse(res.text)
    return { window: fableFrom(body), org: orgFrom(body) }
  } catch {
    return undefined
  }
}

async function readAccountCache($: EngineInterface): Promise<AccountCache | null> {
  try {
    const stored = await $.store.get(ACCOUNT_CACHE_KEY)
    return isRecord(stored) && typeof stored.checkedAt === 'number' ? (stored as AccountCache) : null
  } catch {
    return null
  }
}

async function refreshAccount($: EngineInterface) {
  const at = await $.clock.now()
  let cached = await readAccountCache($)
  // A check stamped in the future (a clock moved back) counts as stale too.
  const isStale = !cached || at - cached.checkedAt >= ACCOUNT_REFRESH_MS || cached.checkedAt > at
  if (isStale) {
    // Claimed before asking, so a failure also waits out the five minutes.
    const claim: AccountCache = { checkedAt: at, window: cached?.window ?? null, org: cached?.org ?? null }
    try {
      await $.store.set(ACCOUNT_CACHE_KEY, claim)
    } catch {
      // No shared store: still ask, from this session alone.
    }
    const answer = await fetchAccount($)
    if (answer !== undefined) {
      cached = { checkedAt: at, ...answer }
      try {
        await $.store.set(ACCOUNT_CACHE_KEY, cached)
      } catch {
        // The next session asks again after five minutes.
      }
    }
  }
  const isLive = (resetsAt?: string) => !resetsAt || Date.parse(resetsAt) > at
  const w = cached?.window ?? null
  const o = cached?.org ?? null
  await update($, fable, () => (w && isLive(w.resetsAt) ? w : null))
  await update($, org, () => (o && isLive(o.resetsAt) ? o : null))
}

// What the Org segment shows: only on a plan with no 5h / 7d windows; the
// endpoint's spend, with amounts, else a gateway's spend limit, a percentage.
function orgShown(r: Reading, spend: OrgSpend | null): OrgSpend | null {
  if (r.fiveHour || r.weekly) return null
  if (spend) return spend
  return r.spend ? { percentUsed: r.spend.percentUsed, resetsAt: r.spend.resetsAt } : null
}

// Usage credits renew on the first of the month (UTC) when the answer names
// no reset of its own.
function orgResetsAt(o: OrgSpend, at: number): string {
  if (o.resetsAt) return o.resetsAt
  const d = new Date(at)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString()
}

const currencySign = (currency?: string) => (!currency || currency === 'USD' ? '$' : `${currency} `)

// Short, for the band: $457, $1k, $1.2k, $25k, $1.5M.
function formatMoney(cents: number, currency?: string): string {
  const units = cents / 100
  const sign = currencySign(currency)
  if (units >= 1_000_000) return `${sign}${+(units / 1_000_000).toFixed(1)}M`
  if (units >= 1_000) return `${sign}${+(units / 1_000).toFixed(1)}k`
  return `${sign}${Math.round(units)}`
}

// Exact, for the card: $457.10, $1,000.
function formatMoneyExact(cents: number, currency?: string): string {
  const whole = Math.round(cents)
  const units = String(Math.floor(whole / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = whole % 100
  return `${currencySign(currency)}${units}${fraction ? `.${String(fraction).padStart(2, '0')}` : ''}`
}

// Measure against the auto-compact window (e.g. `autoCompactWindow` in
// settings) when one is set, not the model's full window: that is where the
// session actually compacts. `breakdown: "summary"` is a local estimate, so it
// costs no API call. The token count is the last response's exact one; before
// the first response it falls back to that estimate.
function toContext(context: SessionContextUsage): Reading['context'] {
  const tokens = context.tokens ?? context.breakdown?.totalTokens
  if (tokens === undefined) return undefined
  const window = context.breakdown?.rawMaxTokens ?? context.window
  const percent = Math.round((tokens / window) * 100)
  return { tokens, window, percent }
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`
  return `${n}`
}

function formatResetIn(resetsAt: string, at: number): string {
  const minutes = Math.max(0, Math.round((Date.parse(resetsAt) - at) / 60_000))
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

// Plan windows (5h, 7d) show what's left; the context window (ctx) shows
// what's used. The band drops the words "left" / "used" to stay short.
function remaining(percentUsed: number): number {
  return Math.max(0, +(100 - percentUsed).toFixed(1))
}

// Emerald-600 / amber-600 / red-600: read on both light and dark backgrounds.
function levelColor(percent: number): string {
  if (percent >= 80) return '#DC2626'
  if (percent >= 50) return '#D97706'
  return '#059669'
}

// Where the usage shows: 'band' draws a row above the prompt, 'mode' adds a
// compact label to the mode labels at the right of the prompt footer, 'status'
// pins a line under the prompt.
const PLACEMENT = 'band' as 'band' | 'mode' | 'status'

// How the Fable weekly window is labeled wherever it shows.
const FABLE_LABEL = 'Fable'

// Whether the 5h window shows its countdown to reset, as "(↻ 2h 10m)".
const SHOW_RESET = false as boolean

// The Org segment as text: "Org 54% ($457/$1k)", "Org $457" with no cap,
// "Org 54%" where only a percentage is known.
function orgText(o: OrgSpend): { figure: string; amounts?: string } {
  const used = o.usedCents === undefined ? undefined : formatMoney(o.usedCents, o.currency)
  if (o.percentUsed === null) return { figure: used ?? '' }
  const limit = o.limitCents === undefined ? undefined : formatMoney(o.limitCents, o.currency)
  return { figure: `${remaining(o.percentUsed)}%`, amounts: used && limit ? `${used}/${limit}` : undefined }
}

function compactLine(r: Reading, at: number, withTokens = false, tps: number | null = null, fableWindow: Window | null = null, o: OrgSpend | null = null): string {
  const parts: string[] = []
  if (o) {
    const { figure, amounts } = orgText(o)
    parts.push(`Org ${figure}${amounts ? ` (${amounts})` : ''}`)
  }
  if (r.fiveHour) {
    const resetIn = SHOW_RESET && r.fiveHour.resetsAt ? ` (↻ ${formatResetIn(r.fiveHour.resetsAt, at)})` : ''
    parts.push(`5h ${remaining(r.fiveHour.percentUsed)}%${resetIn}`)
  }
  if (r.weekly) parts.push(`7d ${remaining(r.weekly.percentUsed)}%`)
  if (fableWindow) parts.push(`${FABLE_LABEL} ${remaining(fableWindow.percentUsed)}%`)
  if (r.context) {
    const tokens = withTokens ? ` (${formatTokens(r.context.tokens)}/${formatTokens(r.context.window)})` : ''
    parts.push(`ctx ${r.context.percent}%${tokens}`)
  }
  if (tps !== null) parts.push(`${tps} tok/s`)
  return parts.join(' · ')
}

// The auto-compact window the last full read measured against, so a pushed
// measurement (which carries no breakdown) reads the same percentage.
let compactWindow: number | undefined

// What `session.measure` pushes: the same figures as `refresh`, without the
// breakdown's estimate, so the context keeps its last value when the push has
// no fill yet.
async function applyMeasure($: EngineInterface, m: { context: SessionContextUsage; rateLimits: SessionRateLimit[]; cost?: { usd: number } }) {
  const t = await $.clock.now()
  const windows = await windowsFor($, m.rateLimits, t)
  const context = m.context.tokens === undefined ? undefined : toContext({ ...m.context, breakdown: compactWindow ? ({ rawMaxTokens: compactWindow } as never) : undefined })
  await update($, reading, prev => ({ ...windows, context: context ?? prev?.context, cost: m.cost?.usd ?? prev?.cost }))
  await update($, now, () => t)
}

// Usage is read in full at session start and at the end of each turn, and
// pushed between (session.measure); `now` is
// stamped with it so the "resets in" countdown matches that moment.
async function refresh($: EngineInterface) {
  const { rateLimits, context, cost } = await $.session.usage({ breakdown: 'summary' })
  const t = await $.clock.now()
  if (context.breakdown?.rawMaxTokens) compactWindow = context.breakdown.rawMaxTokens
  const r: Reading = { ...(await windowsFor($, rateLimits, t)), context: toContext(context), cost: cost?.usd }
  await update($, reading, () => r)
  await update($, now, () => t)
  const tps = await read($, speed)
  $.ui.status(PLACEMENT === 'status' ? compactLine(r, t, true, tps, await read($, fable), orgShown(r, await read($, org))) || undefined : undefined)
}

async function readModel($: EngineInterface) {
  const id = await $.session.model()
  await update($, model, () => id)
  return id
}

async function sessionKey($: EngineInterface): Promise<string | null> {
  try {
    return await $.session.id()
  } catch {
    return null
  }
}


// The prompt cache lives five minutes or an hour from its last write or read,
// by the lifetime the request wrote it for; a response that wrote none keeps
// the lifetime last seen. Tagged with the session's id, so a value left by
// another session reads as none.
const FIVE_MINUTES_MS = 5 * 60_000
const ONE_HOUR_MS = 60 * 60_000

// Claude Code's main loop usually writes its cache for an hour, so that is
// the lifetime until a response names another.
async function noteCache($: EngineInterface, u: TurnUsage, at: number) {
  const id = await sessionKey($)
  await update($, cache, c => {
    const known = c && c.session === id ? c.ttlMs : ONE_HOUR_MS
    const ttlMs = (u.ephemeral_1h_input_tokens ?? 0) > 0 ? ONE_HOUR_MS : (u.ephemeral_5m_input_tokens ?? 0) > 0 ? FIVE_MINUTES_MS : known
    return { session: id, until: at + ttlMs, ttlMs }
  })
  // The band's clock last ticked before this response ended; bring it up to
  // the response, or the countdown reads past the cache's lifetime.
  await update($, now, prev => Math.max(prev, at))
}

async function sessionCache($: EngineInterface): Promise<CacheWarmth | null> {
  const c = await read($, cache)
  return c && c.session === (await sessionKey($)) ? c : null
}

function formatLeft(ms: number): string {
  const minutes = Math.ceil(ms / 60_000)
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}` : `${minutes}m`
}

// One reading of the usage pill: its label, then the figure in its level's
// color (green, amber from half used, red from four fifths).
const usageSegment = (label: string, shown: number, percentUsed: number, tone: Segment['tone'] = 'usage'): Segment => ({
  tone,
  parts: [
    { kind: 'text', text: label, style: 'muted' },
    { kind: 'text', text: `${shown}%`, style: 'strong', color: levelColor(percentUsed) },
  ],
})

// The Org segment: what's left of the cap in its level's color and the
// amounts muted, or, with no cap, the amount spent and "no cap".
function orgSegment(o: OrgSpend): Segment {
  const { figure, amounts } = orgText(o)
  const parts: Segment['parts'] = [{ kind: 'text', text: 'Org', style: 'muted' }]
  if (o.percentUsed === null) {
    parts.push({ kind: 'text', text: figure, style: 'strong' }, { kind: 'text', text: 'no cap', style: 'muted' })
  } else {
    parts.push({ kind: 'text', text: figure, style: 'strong', color: levelColor(o.percentUsed) })
    if (amounts) parts.push({ kind: 'text', text: amounts, style: 'muted' })
  }
  return { tone: 'usage', parts }
}

function orgAlt(o: OrgSpend): string {
  const { figure, amounts } = orgText(o)
  if (o.percentUsed === null) return `Org ${figure} spent, no cap`
  return `Org ${figure} left${amounts ? ` (${amounts})` : ''}`
}

// The band has two groups. At its left, the account's: what is left of the
// plan windows (or the Org spend), shared by every session. At its right,
// this session's: context, prompt cache, cost and speed. Each group is one
// pill of segments with a hairline between them, and a card of details shown
// while the pointer is on it.
type Drawable = { pill: Pill; card: string[] }

// The account pill; its card holds the plan windows' time to reset (Fable
// left out: it resets with 7d) and the Org spend's exact amounts and reset,
// as "5h: 4h 30m · 7d: 4d 22h".
function accountPill(r: Reading, fableWindow: Window | null, o: OrgSpend | null, at: number): Drawable | null {
  const segments: Segment[] = []
  const alt: string[] = []
  const card: string[] = []
  if (o) {
    segments.push(orgSegment(o))
    alt.push(orgAlt(o))
    const resetIn = `resets in ${formatResetIn(orgResetsAt(o, at), at)}`
    const used = o.usedCents === undefined ? undefined : formatMoneyExact(o.usedCents, o.currency)
    const limit = o.limitCents && o.percentUsed !== null ? formatMoneyExact(o.limitCents, o.currency) : undefined
    if (used) card.push(`Org: ${used}${limit ? ` / ${limit}` : ' spent'}`, resetIn)
    else card.push(`Org: ${resetIn}`)
  }
  if (r.fiveHour) {
    segments.push(usageSegment('5h', remaining(r.fiveHour.percentUsed), r.fiveHour.percentUsed))
    alt.push(`5h ${remaining(r.fiveHour.percentUsed)}% left`)
    if (r.fiveHour.resetsAt) card.push(`5h: ${formatResetIn(r.fiveHour.resetsAt, at)}`)
  }
  if (r.weekly) {
    segments.push(usageSegment('7d', remaining(r.weekly.percentUsed), r.weekly.percentUsed))
    alt.push(`7d ${remaining(r.weekly.percentUsed)}% left`)
    if (r.weekly.resetsAt) card.push(`7d: ${formatResetIn(r.weekly.resetsAt, at)}`)
  }
  if (fableWindow) {
    segments.push(usageSegment(FABLE_LABEL, remaining(fableWindow.percentUsed), fableWindow.percentUsed))
    alt.push(`${FABLE_LABEL} ${remaining(fableWindow.percentUsed)}% left`)
  }
  return segments.length > 0 ? { pill: { segments, alt: alt.join(', '), isDivided: true }, card } : null
}

// The session pill: context on a neutral tone (its figure in its level's
// color), the prompt cache's time left while warm or "cold" once it lapsed,
// cost and speed. Its card holds the context's tokens used of its window.
function sessionPill(r: Reading, warmth: CacheWarmth | null, tps: number | null, at: number): Drawable | null {
  const segments: Segment[] = []
  const alt: string[] = []
  const card: string[] = []
  if (r.context) {
    const ctx = r.context
    const tokens = `${formatTokens(ctx.tokens)}/${formatTokens(ctx.window)}`
    segments.push(usageSegment('ctx', ctx.percent, ctx.percent, 'speed'))
    alt.push(`context ${ctx.percent}% used (${tokens})`)
    card.push(`ctx: ${tokens}`)
  }
  if (warmth) {
    // Never more than the lifetime the cache was written for.
    const left = Math.min(warmth.until - at, warmth.ttlMs)
    if (left > 0) {
      segments.push({ tone: 'cache', parts: [{ kind: 'icon', icon: 'layers' }, { kind: 'text', text: formatLeft(left) }] })
      alt.push(`prompt cache warm for ${formatLeft(left)}`)
    } else {
      segments.push({ tone: 'cold', parts: [{ kind: 'icon', icon: 'snow' }, { kind: 'text', text: 'cold', style: 'muted' }] })
      alt.push('prompt cache cold: the next message re-reads the whole context')
    }
  }
  if (r.cost !== undefined) {
    const usd = `$${r.cost.toFixed(1)}`
    segments.push({ tone: 'cost', parts: [{ kind: 'icon', icon: 'coin' }, { kind: 'text', text: usd }] })
    alt.push(`${usd} estimated cost this session`)
  }
  if (tps !== null) {
    segments.push({ tone: 'speed', parts: [{ kind: 'icon', icon: 'bolt' }, { kind: 'text', text: `${tps} tok/s` }] })
    alt.push(`${tps} tokens per second`)
  }
  return segments.length > 0 ? { pill: { segments, alt: alt.join(', '), isDivided: false }, card } : null
}

// The band's clock: countdowns (cache, resets, pace) move on without a turn.
const BAND_TICK_MS = 30_000

// One band clock per process, kept across a /clear's second session.start.
let stopTimers: (() => void) | undefined

function startTimers($: EngineInterface) {
  stopTimers?.()
  const tick = $.clock.every(BAND_TICK_MS, () => {
    void $.clock.now().then(t => update($, now, () => t))
    // Reads the shared check; asks the endpoint only once it is five minutes old.
    void refreshAccount($).catch(() => {})
  })
  stopTimers = () => tick.cancel()
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await refresh($)
    startTimers($)
    // Off the start path: the request must not hold up the session.
    $.clock.after(0, () => void refreshAccount($).catch(() => {}))
    try {
      await readModel($)
    } catch {
      // No dot until the end of the first turn reads the model again.
    }

    return next(e)
  })

  // Times each main-loop request from its first chunk to its stop chunk; the
  // rate is the API's output_tokens over that span (thinking included, time to
  // first token excluded). The stop also restarts the prompt cache's clock.
  // Chunks pass through untouched.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)

    const sentAt = await $.clock.now()
    let firstAt: number | undefined
    let stopAt: number | undefined
    let usage: TurnUsage | null = null
    const stream = next(e)
    for await (const chunk of stream) {
      // Start at the response's first chunk of any kind (its envelope, sent as
      // generation begins), not the first text: thinking may arrive in one
      // piece at the end, or not at all, which shrinks the span to milliseconds.
      if (firstAt === undefined) firstAt = await $.clock.now()
      if (chunk.kind === 'stop') {
        stopAt = await $.clock.now()
        usage = chunk.usage
      }
      yield chunk
    }
    const result = await stream.result

    if (usage && stopAt !== undefined) await noteCache($, usage, stopAt)

    const outputTokens = usage?.output_tokens

    if (firstAt !== undefined && stopAt !== undefined && outputTokens !== undefined && outputTokens >= MIN_SPEED_TOKENS) {
      const tps = rateOf(outputTokens, firstAt, stopAt, sentAt)
      if (tps !== null) await update($, speed, () => tps)
    }

    return result
  })

  // Usage pushed by the engine: after each turn, and as soon as a plan window
  // moves a point (mid-turn included), with no request of ours.
  on('session.measure', async ($, e, next) => {
    try {
      await applyMeasure($, e)
    } catch {
      // The end-of-turn refresh catches up.
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    await readModel($)
    await refresh($)
    $.clock.after(0, () => void refreshAccount($).catch(() => {}))

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, reading)
    if (PLACEMENT !== 'band' || e.props.hasSurvey || r === null) return next(e)
    const fableWindow = await read($, fable)
    const o = orgShown(r, await read($, org))
    if (!r.fiveHour && !r.weekly && !o && !fableWindow && !r.context) return next(e)

    const at = await read($, now)
    const tps = await read($, speed)
    const els = $.ui.resolve(e)

    // Surfaces that draw Svg (the desktop app) get the pills; the terminal's
    // table answers Svg with an empty stand-in, so it keeps the text band.
    if (e.surface !== 'terminal' && 'Svg' in els) {
      const { Box: Row, Svg, Text: Label } = els
      // A pill with its card laid over it while the pointer is on it: the
      // keyed Row is the hover scope, the card drawn hidden inside it. The
      // card must carry no `key` of its own: a keyed Box scopes itself, and
      // a hidden one is never hovered (seen on the desktop app). Over the
      // pill, it can't float out of the band's clip; the session card is
      // pinned to the pill's right edge, so it grows leftward.
      const draw = (d: Drawable, key: string, edge: 'left' | 'right') => {
        const { source, width, height } = pillSvg(d.pill)
        return (
          <Row key={key}>
            <Svg key={`${key}-pill`} source={source} alt={d.pill.alt} width={width} height={height} />
            {d.card.length > 0 && (
              <Row
                position="absolute"
                top={0}
                {...(edge === 'left' ? { left: 0 } : { right: 0 })}
                display="none"
                hover={{ display: 'flex' }}
                backgroundColor="userMessageBackground"
                paddingX={1}
              >
                <Label dimColor>{d.card.join(' · ')}</Label>
              </Row>
            )}
          </Row>
        )
      }
      const account = accountPill(r, fableWindow, o, at)
      const session = sessionPill(r, await sessionCache($), tps, at)

      return (
        <Row flexDirection="row" flexWrap="wrap" columnGap="sm" rowGap="xs" alignItems="center" width="100%">
          {account && draw(account, 'account', 'left')}
          {/* Takes the row's spare width, so this session's pill sits at its right. */}
          <Row key="spacer" flexGrow={1} />
          {session && draw(session, 'session', 'right')}
        </Row>
      )
    }

    const { Box, Text } = els
    // The same two groups as text: the account's at the left, this
    // session's at the right, each a run of figures with dots between.
    const joined = (items: JSX.Element[], group: string) =>
      items.flatMap((item, i) => (i === 0 ? [item] : [<Text key={`${group}-sep-${i}`} dimColor>{'  ·  '}</Text>, item]))

    const account: JSX.Element[] = []
    if (o) {
      const { figure, amounts } = orgText(o)
      account.push(
        <Text key="org">
          {'Org '}
          {o.percentUsed === null ? <Text bold>{figure}</Text> : <Text bold color={levelColor(o.percentUsed)}>{figure}</Text>}
          {amounts && <Text dimColor>{` (${amounts})`}</Text>}
        </Text>,
      )
    }
    if (r.fiveHour) {
      account.push(
        <Text key="5h">
          {'5h '}
          <Text bold color={levelColor(r.fiveHour.percentUsed)}>{remaining(r.fiveHour.percentUsed)}%</Text>
          {SHOW_RESET && r.fiveHour.resetsAt && <Text dimColor>{` (↻ ${formatResetIn(r.fiveHour.resetsAt, at)})`}</Text>}
        </Text>,
      )
    }
    if (r.weekly) {
      account.push(
        <Text key="7d">
          {'7d '}
          <Text bold color={levelColor(r.weekly.percentUsed)}>{remaining(r.weekly.percentUsed)}%</Text>
        </Text>,
      )
    }
    if (fableWindow) {
      account.push(
        <Text key="fable">
          {`${FABLE_LABEL} `}
          <Text bold color={levelColor(fableWindow.percentUsed)}>{remaining(fableWindow.percentUsed)}%</Text>
        </Text>,
      )
    }

    const session: JSX.Element[] = []
    if (r.context) {
      session.push(
        <Text key="ctx">
          {'ctx '}
          <Text bold color={levelColor(r.context.percent)}>{r.context.percent}%</Text>
          <Text dimColor>{` (${formatTokens(r.context.tokens)}/${formatTokens(r.context.window)})`}</Text>
        </Text>,
      )
    }
    if (tps !== null) {
      session.push(
        <Text key="speed">
          <Text bold>{tps}</Text>
          <Text dimColor>{' tok/s'}</Text>
        </Text>,
      )
    }

    return (
      <Box flexDirection="row" flexWrap="wrap" justifyContent="space-between" width="100%">
        <Box key="account" flexDirection="row" flexWrap="wrap">
          {joined(account, 'account')}
        </Box>
        <Box key="session" flexDirection="row" flexWrap="wrap">
          {joined(session, 'session')}
        </Box>
      </Box>
    )
  })

  // Keep the dot in step with a model switch from the picker or /model, not
  // only at the end of the next turn.
  on('classic.PostModelSwitch', async ($, e, next) => {
    const result = await next(e)
    await update($, model, () => e.to_model)
    return result
  })

  // The footer's mode labels, then a dot in the current model's color, last
  // so it sits right beside the app's own model label. (The Focus buttons,
  // "☐ todo" and "↩ unfocus", are session-panel's.)
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const r = await read($, reading)
    const usage = PLACEMENT === 'mode' && r !== null ? compactLine(r, await read($, now), false, await read($, speed), await read($, fable), orgShown(r, await read($, org))) : ''
    const engine = await next(usage ? { ...e, props: { ...e.props, modes: [...e.props.modes, usage] } } : e)

    const current = familyOf(await read($, model))
    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="row">
        {engine}
        {/* The desktop footer has a fixed width and cuts what overflows
            with "…": items sit a single space apart, no separator. Always
            one, as session-panel's buttons may end what came before. */}
        {current && <Text>{' '}</Text>}
        {/* A Button's label loses its color on the desktop, so the dot is
            plain Text. */}
        {current && <Text key="model-dot" color={current.color}>{'●'}</Text>}
      </Box>
    )
  })
}
