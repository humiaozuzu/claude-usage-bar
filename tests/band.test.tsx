import { expect, mock, test } from 'claude-code/testing'

import { pillSvg } from '../hooks/chips'

const FUTURE = '2099-01-01T00:00:00Z'

type Setup = { usage: () => unknown; mem?: Record<string, unknown>; mcp?: (e: any) => unknown }

function setup(on: any, opts: Setup) {
  const mem = opts.mem ?? {}
  const reply = (body: unknown) => ({ value: { content: [{ type: 'text', text: JSON.stringify(body) }], isError: false } }) as never
  on('mcp.call', (_: unknown, e: any) => {
    const body = opts.mcp?.(e)
    return body === undefined ? ({ value: { content: [{ type: 'text', text: 'no app' }], isError: true } } as never) : reply(body)
  })
  on('session.id', () => ({ value: 's-1' }) as never)
  on('session.model', () => ({ value: 'opus[1m]' }))
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }) as never)
  on('session.usage', () => ({ value: opts.usage() }) as never)
  on('session.start', (_: unknown, e: unknown) => e as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('store.get', (_: unknown, e: any) => ({ value: mem[e.key] }) as never)
  on('store.set', (_: unknown, e: any) => {
    mem[e.key] = e.value
    return { value: undefined } as never
  })
  return mock.clock(on)
}

// The number and the % are drawn as separate children in the text band.
const pct = (n: number) => `"${n}","%"`

const drawnText = async (ui: any) => JSON.stringify(await ui.drawn())

// The Svg images the desktop band drew, in order.
async function images(ui: any): Promise<{ alt: string; source: string }[]> {
  const found: { alt: string; source: string }[] = []
  const walk = (node: any) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'Svg') found.push(node.props)
    for (const child of [node.children ?? []].flat()) walk(child)
  }
  walk(await ui.drawn())
  return found
}

const FULL = () => ({
  rateLimits: [
    { kind: 'five_hour', percentUsed: 30, resetsAt: FUTURE },
    { kind: 'seven_day', percentUsed: 10, resetsAt: FUTURE },
  ],
  context: { window: 200_000, tokens: 50_000 },
  cost: { usd: 4.321 },
})

const mountBand = ($: any, surface: string) => $.ui.mount({ plugin: 'usage-bar', surface, component: 'AbovePrompt', props: {} as never })

test('terminal: band shows short labels with no "left" / "used"', async ($, on) => {
  setup(on, { usage: FULL })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'terminal' } as never)
  const ui = await mountBand($, 'terminal')
  const text = await drawnText(ui)
  expect(text).toContain('7d ')
  expect(text).toContain('ctx ')
  expect(text).toContain(pct(70))
  expect(text).toContain(pct(90))
  expect(text).toContain(pct(25))
  expect(text).not.toContain('left')
  expect(text).not.toContain('used')
  expect(text).not.toContain('↻')
  expect(text).not.toContain('"Svg"')
  await ui.unmount()
})

test('desktop: the account pill sits at the left, this session\'s pill at the right', async ($, on) => {
  setup(on, { usage: FULL })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  const found = await images(ui)
  expect(found.map(c => c.alt)).toEqual(['5h 70% left, 7d 90% left', 'context 25% used (50k/200k), $4.3 estimated cost this session'])
  const [account, session] = found.map(c => c.source)
  expect(account).toContain('>70%</text>')
  expect(account).toContain('>90%</text>')
  // Two segments on one tone, a hairline before the second; each figure in
  // its level's color (all under half used).
  expect(account!.match(/class="g\d"/g)?.length).toBe(2)
  expect(account!.match(/class="s"/g)?.length).toBe(1)
  expect(account!.match(/style="fill:#059669"/g)?.length).toBe(2)
  // The session pill: context on the neutral tone, then cost, one decimal.
  expect(session).toContain('>25%</text>')
  expect(session).toContain('>$4.3</text>')
  expect(session).toContain('.g0{fill:rgba(120,120,120,0.12)}')
  // Its segments differ in tone, so no hairlines between them.
  expect(session).not.toContain('class="s"')
  // The spacer takes the row's spare width, between the two groups.
  expect((await ui.find({ key: 'spacer' }))?.props).toMatchObject({ flexGrow: 1 })
  await ui.unmount()
})

// The hidden card inside a pill's hover scope: the account's reset times, or
// this session's context tokens.
async function cardOf(ui: any, key: 'account' | 'session'): Promise<any> {
  const scope = await ui.find({ key })
  return [scope?.children ?? []].flat().find((c: any) => c?.type === 'Box')
}
const resetCard = (ui: any) => cardOf(ui, 'account')

// The alt text of this session's pill, the band's last image.
const sessionAlt = async (ui: any) => (await images(ui)).at(-1)!.alt

test('desktop: reset times sit in a hidden card that the pill reveals on hover', async ($, on) => {
  setup(on, {
    usage: () => ({
      ...FULL(),
      rateLimits: [
        { kind: 'five_hour', percentUsed: 30, resetsAt: '2098-01-01T00:00:00Z' },
        { kind: 'seven_day', percentUsed: 10, resetsAt: FUTURE },
      ],
    }),
  })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  // The card is un-keyed: a key of its own would make it its own hover
  // scope, never hovered while hidden.
  const card = await resetCard(ui)
  expect(card?.props?.key).toBeUndefined()
  const text = JSON.stringify(card)
  expect(text).toContain('"5h: ')
  expect(text).toMatch(/7d: \d+d \d+h"/)
  expect(text).not.toContain('ctx')
  expect(text).not.toContain('→')
  // Hidden until hovered; the harness's drawing leaves the hover props out.
  expect(card?.props).toMatchObject({ display: 'none', position: 'absolute', left: 0 })
  // This session's card holds the context tokens, pinned to its pill's right edge.
  const session = await cardOf(ui, 'session')
  expect(JSON.stringify(session)).toContain('ctx: 50k/200k')
  expect(session?.props).toMatchObject({ display: 'none', position: 'absolute', right: 0 })
  await ui.unmount()
})

test('desktop: the cache pill counts down from the last response and turns cold', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  on('turn.step', async function* () {
    yield { kind: 'stop', stopReason: 'end_turn', usage: { input_tokens: 10, cache_creation_input_tokens: 500, ephemeral_5m_input_tokens: 500, ephemeral_1h_input_tokens: 0, output_tokens: 20, cache_read_input_tokens: 0, model: 'm' } }
    return { turnId: 't-1', index: 0, answer: '', toolUses: [] }
  } as never)
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  for await (const _ of $.turn.step({ turnId: 't-1', index: 0, model: 'claude-opus-5-5', messages: [] } as never) as AsyncIterable<unknown>) {
    // drain
  }
  // The cache is a segment of this session's pill, after the context.
  await clock.advance(30_000)
  expect(await sessionAlt(ui)).toBe('context 25% used (50k/200k), prompt cache warm for 5m, $4.3 estimated cost this session')
  await clock.advance(5 * 60_000)
  expect(await sessionAlt(ui)).toContain('prompt cache cold: the next message re-reads the whole context')
  expect((await images(ui)).at(-1)!.source).toContain('>cold</text>')
  await ui.unmount()
})

test('desktop: a one-hour cache never reads past 1h, even before the band ticks', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  on('turn.step', async function* () {
    yield { kind: 'stop', stopReason: 'end_turn', usage: { input_tokens: 10, cache_creation_input_tokens: 500, ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500, output_tokens: 20, cache_read_input_tokens: 0, model: 'm' } }
    return { turnId: 't-1', index: 0, answer: '', toolUses: [] }
  } as never)
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  // The response ends between two band ticks, after the last stamp of `now`.
  await clock.advance(10_000)
  for await (const _ of $.turn.step({ turnId: 't-1', index: 0, model: 'claude-opus-5-5', messages: [] } as never) as AsyncIterable<unknown>) {
    // drain
  }
  expect(await sessionAlt(ui)).toContain('prompt cache warm for 1h,')
  await ui.unmount()
})

test('desktop: figures turn amber from half used and red from four fifths', async ($, on) => {
  setup(on, {
    usage: () => ({
      rateLimits: [
        { kind: 'five_hour', percentUsed: 88, resetsAt: FUTURE },
        { kind: 'seven_day', percentUsed: 55, resetsAt: FUTURE },
      ],
      context: { window: 200_000, tokens: 20_000 },
    }),
  })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  const [account, session] = (await images(ui)).map(c => c.source)
  expect(account).toContain('style="fill:#DC2626" ')
  expect(account).toContain('style="fill:#D97706" ')
  expect(session).toContain('style="fill:#059669" ')
  await ui.unmount()
})

test('desktop: a new session shows the last plan windows and the estimated context before its first response', async ($, on) => {
  const mem: Record<string, unknown> = {
    lastWindows: { fiveHour: { percentUsed: 40, resetsAt: FUTURE }, weekly: { percentUsed: 20, resetsAt: '1969-12-31T00:00:00Z' } },
  }
  setup(on, { usage: () => ({ rateLimits: [], context: { window: 200_000, breakdown: { totalTokens: 20_000, rawMaxTokens: 200_000 } } }), mem })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  // The cached weekly window reset before the mock clock's now, so it is dropped.
  expect((await images(ui)).map(c => c.alt)).toEqual(['5h 60% left', 'context 10% used (20k/200k)'])
  await ui.unmount()
})

test('with no usage at all the band is not drawn', async ($, on) => {
  setup(on, { usage: () => ({ rateLimits: [], context: { window: 200_000 } }) })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  expect(await images(ui)).toEqual([])
  await ui.unmount()
})

// The usage endpoint's answer with a Fable weekly row 40% used.
const USAGE_BODY = {
  limits: [
    { kind: 'session', group: 'session', percent: 30, resets_at: FUTURE },
    { kind: 'weekly_all', group: 'weekly', percent: 10, resets_at: FUTURE },
    { kind: 'weekly_scoped', group: 'weekly', percent: 40, resets_at: FUTURE, scope: { model: { id: null, display_name: 'Fable' } } },
  ],
}

// Answers `$.session.authorize()` and the usage endpoint; counts the requests.
function endpoint(on: any, answer: () => { status: number; body?: unknown }, auth: unknown = { handle: 'h-1', kind: 'bearer' }) {
  const calls: { url: string; init: any }[] = []
  on('session.authorize', () => ({ value: auth }) as never)
  on('http.fetch', (_: unknown, e: any) => {
    calls.push({ url: e.url, init: e.init })
    const { status, body } = answer()
    return { value: { status, ok: status >= 200 && status < 300, headers: {}, text: body === undefined ? '' : JSON.stringify(body) } } as never
  })
  return calls
}

test('desktop: the Fable weekly window joins the pill after 7d, with its reset on hover', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  const calls = endpoint(on, () => ({ status: 200, body: USAGE_BODY }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  const [pill] = await images(ui)
  expect(pill!.alt).toBe('5h 70% left, 7d 90% left, Fable 60% left')
  expect(pill!.source).toContain('>60%</text>')
  // Fable resets with 7d, so the card leaves it out.
  expect(JSON.stringify(await resetCard(ui))).not.toContain('Fable')
  // Sent with the session's credential handle, never a token of the plugin's.
  expect(calls).toHaveLength(1)
  expect(calls[0]!.url).toBe('https://api.anthropic.com/api/oauth/usage')
  expect(calls[0]!.init.auth).toBe('h-1')
  await ui.unmount()
})

test('terminal: the account figures and this session\'s sit in two groups', async ($, on) => {
  setup(on, { usage: FULL })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'terminal' } as never)
  const ui = await mountBand($, 'terminal')
  expect(JSON.stringify(await ui.find({ key: 'account' }))).toContain('7d ')
  expect(JSON.stringify(await ui.find({ key: 'account' }))).not.toContain('ctx ')
  expect(JSON.stringify(await ui.find({ key: 'session' }))).toContain('ctx ')
  await ui.unmount()
})

test('terminal: the text band shows Fable after 7d', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  endpoint(on, () => ({ status: 200, body: USAGE_BODY }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'terminal' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'terminal')
  const text = await drawnText(ui)
  expect(text).toContain('Fable ')
  expect(text).toContain(pct(60))
  await ui.unmount()
})

test('the usage endpoint is asked at most once every five minutes, failures included', async ($, on) => {
  const mem: Record<string, unknown> = {}
  const clock = setup(on, { usage: FULL, mem })
  let status = 429
  const calls = endpoint(on, () => ({ status, body: status === 200 ? USAGE_BODY : undefined }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  expect(calls).toHaveLength(1)
  const ui = await mountBand($, 'desktop')
  // Rate limited: no Fable segment, and no retry before five minutes pass,
  // through the band's ticks and a turn's end alike.
  expect((await images(ui))[0]!.alt).not.toContain('Fable')
  status = 200
  await $.turn.complete({ turnId: 't-1' } as never).catch(() => {})
  await clock.advance(4 * 60_000)
  expect(calls).toHaveLength(1)
  await clock.advance(60_000)
  expect(calls).toHaveLength(2)
  expect((await images(ui))[0]!.alt).toContain('Fable 60% left')
  expect(mem.fableWindow).toMatchObject({ window: { percentUsed: 40 } })
  await ui.unmount()
})

test('a fresh shared check is used as is, with no request of its own', async ($, on) => {
  const mem: Record<string, unknown> = { fableWindow: { checkedAt: 0, window: { percentUsed: 85, resetsAt: FUTURE } } }
  const clock = setup(on, { usage: FULL, mem })
  const calls = endpoint(on, () => ({ status: 200, body: USAGE_BODY }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  expect(calls).toHaveLength(0)
  const [pill] = await images(ui)
  expect(pill!.alt).toContain('Fable 15% left')
  // Red from four fifths used, like the other windows.
  expect(pill!.source).toContain('style="fill:#DC2626" ')
  await ui.unmount()
})

test('an account with no Fable row shows no Fable segment', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  endpoint(on, () => ({ status: 200, body: { limits: USAGE_BODY.limits.slice(0, 2) } }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  expect((await images(ui))[0]!.alt).toBe('5h 70% left, 7d 90% left')
  await ui.unmount()
})

test('with no first-party login nothing is requested', async ($, on) => {
  const clock = setup(on, { usage: FULL })
  const calls = endpoint(on, () => ({ status: 200, body: USAGE_BODY }), null)
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  expect(calls).toHaveLength(0)
  expect((await images(ui))[0]!.alt).not.toContain('Fable')
  await ui.unmount()
})

// An Enterprise session: no plan windows, only the context and cost.
const ENTERPRISE = () => ({ rateLimits: [], context: { window: 200_000, tokens: 50_000 }, cost: { usd: 4.321 } })

const withSpend = (extra: unknown) => ({ ...USAGE_BODY, limits: [], extra_usage: extra })
const SPEND = { is_enabled: true, monthly_limit: 100_000, used_credits: 45_710, utilization: 45.71 }

test('desktop: an Enterprise account shows Org in place of 5h / 7d, exact amounts on hover', async ($, on) => {
  const clock = setup(on, { usage: ENTERPRISE })
  endpoint(on, () => ({ status: 200, body: withSpend(SPEND) }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  const [pill] = await images(ui)
  expect(pill!.alt).toBe('Org 54.3% left ($457/$1k)')
  expect(pill!.source).toContain('>54.3%</text>')
  expect(pill!.source).toContain('>$457/$1k</text>')
  const card = JSON.stringify(await resetCard(ui))
  expect(card).toContain('Org: $457.10 / $1,000 · resets in ')
  await ui.unmount()
})

test('terminal: the text band shows Org with its amounts', async ($, on) => {
  const clock = setup(on, { usage: ENTERPRISE })
  endpoint(on, () => ({ status: 200, body: withSpend(SPEND) }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'terminal' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'terminal')
  const text = await drawnText(ui)
  expect(text).toContain('"Org "')
  expect(text).toContain('54.3%')
  expect(text).toContain(' ($457/$1k)')
  await ui.unmount()
})

test('desktop: with no cap, Org shows the amount spent and "no cap", uncolored', async ($, on) => {
  const clock = setup(on, { usage: ENTERPRISE })
  endpoint(on, () => ({ status: 200, body: withSpend({ ...SPEND, monthly_limit: 0, utilization: 0 }) }))
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  await clock.advance(1)
  const ui = await mountBand($, 'desktop')
  const [pill] = await images(ui)
  expect(pill!.alt).toBe('Org $457 spent, no cap')
  expect(pill!.source).toContain('>no cap</text>')
  expect(JSON.stringify(await resetCard(ui))).toContain('Org: $457.10 spent · resets in ')
  await ui.unmount()
})

for (const [name, usage, extra] of [
  ['spend is off', ENTERPRISE, { ...SPEND, is_enabled: false }],
  ['its amounts are null', ENTERPRISE, { ...SPEND, monthly_limit: null, used_credits: null }],
  ['the plan has 5h / 7d', FULL, SPEND],
] as const) {
  test(`Org stays hidden when ${name}`, async ($, on) => {
    const clock = setup(on, { usage })
    endpoint(on, () => ({ status: 200, body: withSpend(extra) }))
    await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
    await clock.advance(1)
    const ui = await mountBand($, 'desktop')
    expect((await images(ui))[0]?.alt ?? '').not.toContain('Org')
    await ui.unmount()
  })
}

test("desktop: a gateway's spend limit shows as Org, a percentage alone", async ($, on) => {
  setup(on, { usage: () => ({ ...ENTERPRISE(), rateLimits: [{ kind: 'spend_limit', percentUsed: 62, resetsAt: FUTURE }] }) })
  await $.session.start({ source: 'startup', cwd: '/tmp', surface: 'desktop' } as never)
  const ui = await mountBand($, 'desktop')
  const [pill] = await images(ui)
  expect(pill!.alt).toBe('Org 38% left')
  expect(pill!.source).toContain('style="fill:#D97706"')
  await ui.unmount()
})

test('an undivided pill still gets a hairline between two neighbours on one tone', () => {
  const part = (text: string) => ({ kind: 'text' as const, text })
  const { source } = pillSvg({
    segments: [
      { tone: 'speed', parts: [part('ctx 25%')] },
      { tone: 'speed', parts: [part('85 tok/s')] },
      { tone: 'cost', parts: [part('$4.3')] },
    ],
    alt: 'mixed',
  })
  expect(source.match(/class="s"/g)?.length).toBe(1)
})
