import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextUsage, SessionRateLimit, TurnUsage } from 'claude-code'

import type { CacheWarmth, Reading, Window } from '../types'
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

type Windows = Pick<Reading, 'fiveHour' | 'weekly'>

function toWindows(rateLimits: SessionRateLimit[]): Windows {
  const pick = (kind: string): Window | undefined => {
    const limit = rateLimits.find(l => l.kind === kind)
    return limit && { percentUsed: limit.percentUsed, resetsAt: limit.resetsAt }
  }
  return { fiveHour: pick('five_hour'), weekly: pick('seven_day') }
}

// Plan windows are the account's, not the session's, but a session has none
// until its first response. The last ones seen, in `$.store` so every session
// shares them, fill that gap; a window whose reset has passed is dropped.
const WINDOWS_CACHE_KEY = 'lastWindows'

async function windowsFor($: EngineInterface, rateLimits: SessionRateLimit[], at: number): Promise<Windows> {
  const fresh = toWindows(rateLimits)
  try {
    if (fresh.fiveHour || fresh.weekly) {
      await $.store.set(WINDOWS_CACHE_KEY, fresh)
      return fresh
    }
    const stored = (await $.store.get(WINDOWS_CACHE_KEY)) as Windows | null | undefined
    const live = (w?: Window) => (w && (!w.resetsAt || Date.parse(w.resetsAt) > at) ? w : undefined)
    return { fiveHour: live(stored?.fiveHour), weekly: live(stored?.weekly) }
  } catch {
    return fresh
  }
}

// The Fable weekly window is not in the response headers `$.session.usage()`
// reads, only in the account's usage endpoint, as a `limits[]` row of kind
// `weekly_scoped` named by `scope.model.display_name`. The request goes
// through the host with the session's own credential (the plugin never sees
// it), at most once every five minutes across all sessions: the last check,
// in `$.store`, is shared, and a session claims the slot before it asks.
const fable = atom({ plugin: 'usage-bar', key: 'fable' } as const, null as Window | null)
const FABLE_CACHE_KEY = 'fableWindow'
const FABLE_REFRESH_MS = 5 * 60_000
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

type FableCache = { checkedAt: number; window: Window | null }

const isRecord = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null

// The Fable row of a usage answer; null when the account has none.
function fableFrom(text: string): Window | null {
  const body: unknown = JSON.parse(text)
  const rows: unknown[] = isRecord(body) && Array.isArray(body.limits) ? body.limits : []
  for (const row of rows) {
    if (!isRecord(row) || row.kind !== 'weekly_scoped' || typeof row.percent !== 'number') continue
    const name = row.scope?.model?.display_name
    if (typeof name !== 'string' || !/fable/i.test(name)) continue
    return { percentUsed: row.percent, resetsAt: typeof row.resets_at === 'string' ? row.resets_at : undefined }
  }
  return null
}

// The window as the endpoint answers it now; undefined when it can't be asked
// (no first-party login, refused, rate limited, an unexpected body).
async function fetchFable($: EngineInterface): Promise<Window | null | undefined> {
  try {
    const auth = await $.session.authorize()
    if (auth?.kind !== 'bearer') return undefined
    const res = await $.http.fetch(USAGE_URL, { auth: auth.handle, headers: { 'anthropic-beta': 'oauth-2025-04-20' } })
    return res.ok ? fableFrom(res.text) : undefined
  } catch {
    return undefined
  }
}

async function readFableCache($: EngineInterface): Promise<FableCache | null> {
  try {
    const stored = await $.store.get(FABLE_CACHE_KEY)
    return isRecord(stored) && typeof stored.checkedAt === 'number' ? (stored as FableCache) : null
  } catch {
    return null
  }
}

async function refreshFable($: EngineInterface) {
  const at = await $.clock.now()
  let cached = await readFableCache($)
  // A check stamped in the future (a clock moved back) counts as stale too.
  const isStale = !cached || at - cached.checkedAt >= FABLE_REFRESH_MS || cached.checkedAt > at
  if (isStale) {
    // Claimed before asking, so a failure also waits out the five minutes.
    const claim: FableCache = { checkedAt: at, window: cached?.window ?? null }
    try {
      await $.store.set(FABLE_CACHE_KEY, claim)
    } catch {
      // No shared store: still ask, from this session alone.
    }
    const window = await fetchFable($)
    if (window !== undefined) {
      cached = { checkedAt: at, window }
      try {
        await $.store.set(FABLE_CACHE_KEY, cached)
      } catch {
        // The next session asks again after five minutes.
      }
    }
  }
  const w = cached?.window ?? null
  const live = w && (!w.resetsAt || Date.parse(w.resetsAt) > at) ? w : null
  await update($, fable, () => live)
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

function compactLine(r: Reading, at: number, withTokens = false, tps: number | null = null, fableWindow: Window | null = null): string {
  const parts: string[] = []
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
  $.ui.status(PLACEMENT === 'status' ? compactLine(r, t, true, tps, await read($, fable)) || undefined : undefined)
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
const usageSegment = (label: string, shown: number, percentUsed: number): Segment => ({
  tone: 'usage',
  parts: [
    { kind: 'text', text: label, style: 'muted' },
    { kind: 'text', text: `${shown}%`, style: 'strong', color: levelColor(percentUsed) },
  ],
})

// The plan windows and context as one pill of segments on one tone, a
// hairline between them.
function usagePill(r: Reading, fableWindow: Window | null): Pill | null {
  const segments: Segment[] = []
  const alt: string[] = []
  if (r.fiveHour) {
    segments.push(usageSegment('5h', remaining(r.fiveHour.percentUsed), r.fiveHour.percentUsed))
    alt.push(`5h ${remaining(r.fiveHour.percentUsed)}% left`)
  }
  if (r.weekly) {
    segments.push(usageSegment('7d', remaining(r.weekly.percentUsed), r.weekly.percentUsed))
    alt.push(`7d ${remaining(r.weekly.percentUsed)}% left`)
  }
  if (fableWindow) {
    segments.push(usageSegment(FABLE_LABEL, remaining(fableWindow.percentUsed), fableWindow.percentUsed))
    alt.push(`${FABLE_LABEL} ${remaining(fableWindow.percentUsed)}% left`)
  }
  if (r.context) {
    const ctx = r.context
    segments.push(usageSegment('ctx', ctx.percent, ctx.percent))
    alt.push(`context ${ctx.percent}% used (${formatTokens(ctx.tokens)}/${formatTokens(ctx.window)})`)
  }
  return segments.length > 0 ? { segments, alt: alt.join(', '), isDivided: true } : null
}

// The prompt cache's pill: time left while warm, "cold" once it lapsed.
function cachePill(c: CacheWarmth, at: number): Pill {
  // Never more than the lifetime the cache was written for.
  const left = Math.min(c.until - at, c.ttlMs)
  return left > 0
    ? { segments: [{ tone: 'cache', parts: [{ kind: 'icon', icon: 'layers' }, { kind: 'text', text: formatLeft(left) }] }], alt: `prompt cache warm for ${formatLeft(left)}` }
    : { segments: [{ tone: 'cold', parts: [{ kind: 'icon', icon: 'snow' }, { kind: 'text', text: 'cold', style: 'muted' }] }], alt: 'prompt cache cold: the next message re-reads the whole context' }
}

// The card shown while the pointer is on the pill, as
// "5h 4h 30m · 7d 4d 22h · ctx 250k/1M": the plan windows' time to reset
// (Fable left out: it resets with 7d) and the context's tokens used of its window.
function cardLines(r: Reading, at: number): string[] {
  const lines: string[] = []
  if (r.fiveHour?.resetsAt) lines.push(`5h ${formatResetIn(r.fiveHour.resetsAt, at)}`)
  if (r.weekly?.resetsAt) lines.push(`7d ${formatResetIn(r.weekly.resetsAt, at)}`)
  if (r.context) lines.push(`ctx ${formatTokens(r.context.tokens)}/${formatTokens(r.context.window)}`)
  return lines
}

// The pills at the band's right edge: cost, speed.
function sidePills(r: Reading, tps: number | null): Pill[] {
  const pills: Pill[] = []
  if (r.cost !== undefined) {
    const usd = `$${r.cost.toFixed(1)}`
    pills.push({ segments: [{ tone: 'cost', parts: [{ kind: 'icon', icon: 'coin' }, { kind: 'text', text: usd }] }], alt: `${usd} estimated cost this session` })
  }
  if (tps !== null) pills.push({ segments: [{ tone: 'speed', parts: [{ kind: 'icon', icon: 'bolt' }, { kind: 'text', text: `${tps} tok/s` }] }], alt: `${tps} tokens per second` })
  return pills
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
    void refreshFable($).catch(() => {})
  })
  stopTimers = () => tick.cancel()
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await refresh($)
    startTimers($)
    // Off the start path: the request must not hold up the session.
    $.clock.after(0, () => void refreshFable($).catch(() => {}))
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
    $.clock.after(0, () => void refreshFable($).catch(() => {}))

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const r = await read($, reading)
    if (PLACEMENT !== 'band' || e.props.hasSurvey || r === null) return next(e)
    const fableWindow = await read($, fable)
    if (!r.fiveHour && !r.weekly && !fableWindow && !r.context) return next(e)

    const at = await read($, now)
    const tps = await read($, speed)
    const els = $.ui.resolve(e)

    // Surfaces that draw Svg (the desktop app) get the pills; the terminal's
    // table answers Svg with an empty stand-in, so it keeps the text band.
    if (e.surface !== 'terminal' && 'Svg' in els) {
      const { Box: Row, Svg, Text: Label } = els
      const draw = (pill: Pill, key: string) => {
        const { source, width, height } = pillSvg(pill)
        return <Svg key={key} source={source} alt={pill.alt} width={width} height={height} />
      }
      const main = usagePill(r, fableWindow)
      const warmth = await sessionCache($)
      const card = cardLines(r, at)

      return (
        <Row flexDirection="row" flexWrap="wrap" columnGap="sm" rowGap="xs" alignItems="center" width="100%">
          {main && (
            // The reset times show in a card laid over the pill while the
            // pointer is on it: the keyed Row is the hover scope, the card
            // drawn hidden inside it. The card must carry no `key` of its
            // own: a keyed Box scopes itself, and a hidden one is never
            // hovered (seen on the desktop app). Over the pill, it can't
            // float out of the band's clip.
            <Row key="usage">
              {draw(main, 'usage-pill')}
              {card.length > 0 && (
                <Row
                  position="absolute"
                  top={0}
                  left={0}
                  display="none"
                  hover={{ display: 'flex' }}
                  backgroundColor="userMessageBackground"
                  paddingX={1}
                >
                  <Label dimColor>{card.join(' · ')}</Label>
                </Row>
              )}
            </Row>
          )}
          {warmth && draw(cachePill(warmth, at), 'cache-pill')}
          {/* Takes the row's spare width, so cost and speed sit at its right. */}
          <Row key="spacer" flexGrow={1} />
          <Row key="side" flexDirection="row" gap="xs">
            {sidePills(r, tps).map((pill, i) => draw(pill, `side-${i}`))}
          </Row>
        </Row>
      )
    }

    const { Box, Text } = els
    const sep = <Text dimColor>{'  ·  '}</Text>

    return (
      <Box flexDirection="row" flexWrap="wrap">
        {r.fiveHour && (
          <Text>
            {'5h '}
            <Text bold color={levelColor(r.fiveHour.percentUsed)}>{remaining(r.fiveHour.percentUsed)}%</Text>
            {SHOW_RESET && r.fiveHour.resetsAt && <Text dimColor>{` (↻ ${formatResetIn(r.fiveHour.resetsAt, at)})`}</Text>}
          </Text>
        )}
        {r.fiveHour && r.weekly && sep}
        {r.weekly && (
          <Text>
            {'7d '}
            <Text bold color={levelColor(r.weekly.percentUsed)}>{remaining(r.weekly.percentUsed)}%</Text>
          </Text>
        )}
        {(r.fiveHour || r.weekly) && fableWindow && sep}
        {fableWindow && (
          <Text>
            {`${FABLE_LABEL} `}
            <Text bold color={levelColor(fableWindow.percentUsed)}>{remaining(fableWindow.percentUsed)}%</Text>
          </Text>
        )}
        {(r.fiveHour || r.weekly || fableWindow) && r.context && sep}
        {r.context && (
          <Text>
            {'ctx '}
            <Text bold color={levelColor(r.context.percent)}>{r.context.percent}%</Text>
            <Text dimColor>{` (${formatTokens(r.context.tokens)}/${formatTokens(r.context.window)})`}</Text>
          </Text>
        )}
        {(r.fiveHour || r.weekly || fableWindow || r.context) && tps !== null && sep}
        {tps !== null && (
          <Text>
            <Text bold>{tps}</Text>
            <Text dimColor>{' tok/s'}</Text>
          </Text>
        )}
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
    const usage = PLACEMENT === 'mode' && r !== null ? compactLine(r, await read($, now), false, await read($, speed), await read($, fable)) : ''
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
