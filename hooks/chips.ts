// The band's chips as small SVGs, for surfaces that draw `Svg` (the desktop
// app): a rounded pill of one or more segments, each tinted in its tone, with
// an optional icon and text. Segments of one pill meet edge to edge, with a
// hairline between when the pill asks for one, or where two neighbours share
// a tone. Each pill is its own image, so a narrow window wraps pills instead
// of shrinking one wide picture.

export type Tone = 'usage' | 'cache' | 'cold' | 'cost' | 'speed'
export type Icon = 'layers' | 'coin' | 'bolt' | 'snow'

export type Part =
  | { kind: 'icon'; icon: Icon }
  // `color` paints the text in place of its style's own color.
  | { kind: 'text'; text: string; style?: 'muted' | 'strong'; color?: string }

export type Segment = { tone: Tone; parts: Part[] }
export type Pill = { segments: Segment[]; alt: string; isDivided?: boolean }
export type Drawn = { source: string; width: number; height: number }

const HEIGHT = 22
const PAD_X = 8
const GAP = 5
const ICON = 12
const FONT = 13
// A monospaced face's advance is 0.6em; each run is held to it with
// `textLength`, so a fallback face can't overflow the pill.
const CHAR = FONT * 0.6

// [background light, background dark, icon light, icon dark]
const TONES: Record<Tone, readonly [string, string, string, string]> = {
  // As strong as the other pills' tints, and no stronger: the level colors of
  // its figures have to read on it.
  usage: ['rgba(55,138,221,0.14)', 'rgba(133,183,235,0.17)', '#3b7fa6', '#7cc3e3'],
  cache: ['rgba(220,120,40,0.14)', 'rgba(251,146,60,0.17)', '#c2692a', '#f4a76a'],
  cold: ['rgba(100,140,190,0.14)', 'rgba(147,180,230,0.16)', '#5b7fa8', '#9ab8e0'],
  cost: ['rgba(210,155,35,0.17)', 'rgba(250,200,80,0.17)', '#a8781c', '#e7bb5a'],
  speed: ['rgba(120,120,120,0.12)', 'rgba(200,200,200,0.12)', '#73726c', '#a3a29c'],
}

// Stroke icons on a 12×12 grid.
const ICONS: Record<Icon, string> = {
  layers: '<path d="M6 1.8L10.5 4 6 6.2 1.5 4z"/><path d="M1.5 6.2L6 8.4l4.5-2.2M1.5 8.4L6 10.6l4.5-2.2"/>',
  coin: '<circle cx="6" cy="6" r="4.5"/><path d="M7.3 4.6c-.3-.4-.7-.6-1.3-.6-.7 0-1.2.4-1.2.9 0 1.2 2.5.6 2.5 1.9 0 .5-.5.9-1.3.9-.6 0-1-.2-1.3-.6M6 3.2V4M6 8v.8"/>',
  bolt: '<path d="M6.8 1.5L3 6.8h3l-.8 3.7L9 5.2H6z"/>',
  snow: '<path d="M6 1.5v9M2.1 3.75l7.8 4.5M2.1 8.25l7.8-4.5M4.8 2.3L6 3.3l1.2-1M4.8 9.7L6 8.7l1.2 1"/>',
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`)

const widthOf = (part: Part) => (part.kind === 'icon' ? ICON : part.text.length * CHAR)

const segmentWidth = (s: Segment) => PAD_X * 2 + s.parts.reduce((sum, p) => sum + widthOf(p), 0) + GAP * (s.parts.length - 1)

function drawParts(parts: Part[], start: number, n: number): string {
  const mid = HEIGHT / 2
  const body: string[] = []
  let x = start
  for (const part of parts) {
    const w = widthOf(part)
    if (part.kind === 'icon') {
      body.push(`<g class="i${n}" transform="translate(${x.toFixed(1)} ${mid - ICON / 2})">${ICONS[part.icon]}</g>`)
    } else {
      const cls = part.style === 'muted' ? 'm' : part.style === 'strong' ? 't b' : 't'
      // Inline, since a presentation attribute would lose to the class's fill.
      const color = part.color ? ` style="fill:${part.color}"` : ''
      body.push(
        `<text class="${cls}"${color} x="${x.toFixed(1)}" y="${mid}" textLength="${w.toFixed(1)}" lengthAdjust="spacingAndGlyphs">${escapeXml(part.text)}</text>`,
      )
    }
    x += w + GAP
  }
  return body.join('')
}

function drawPill(pill: Pill): Drawn {
  // Whole pixels, so neighbouring segments meet without an anti-aliased seam.
  const widths = pill.segments.map(s => Math.round(segmentWidth(s)))
  const width = Math.ceil(widths.reduce((a, b) => a + b, 0))
  let light = ''
  let dark = ''
  const body: string[] = []
  let x = 0
  pill.segments.forEach((segment, n) => {
    const [bgLight, bgDark, iconLight, iconDark] = TONES[segment.tone]
    light += `.g${n}{fill:${bgLight}}.i${n}{fill:none;stroke:${iconLight};stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round}.i${n} .f{fill:${iconLight};stroke:none}`
    dark += `.g${n}{fill:${bgDark}}.i${n}{stroke:${iconDark}}.i${n} .f{fill:${iconDark}}`
    body.push(`<rect class="g${n}" x="${x.toFixed(1)}" y="0" width="${widths[n]!.toFixed(1)}" height="${HEIGHT}"/>`)
    // Two neighbours on one tone would read as one segment, so they get a
    // hairline between whether the pill asks for one or not.
    if (n > 0 && (pill.isDivided || pill.segments[n - 1]!.tone === segment.tone)) body.push(`<rect class="s" x="${x.toFixed(1)}" y="0" width="1" height="${HEIGHT}"/>`)
    body.push(drawParts(segment.parts, x + PAD_X, n))
    x += widths[n]!
  })

  const style =
    light +
    `text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:${FONT}px;dominant-baseline:central}` +
    `.t{fill:#3d3d3a}.m{fill:#73726c}.b{font-weight:700}` +
    `.s{fill:rgba(120,120,120,0.2)}` +
    `@media (prefers-color-scheme: dark){${dark}.t{fill:#e8e6df}.m{fill:#a3a29c}}`

  const source =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" viewBox="0 0 ${width} ${HEIGHT}">` +
    `<title>${escapeXml(pill.alt)}</title><style>${style}</style>` +
    `<clipPath id="r"><rect x="0" y="0" width="${width}" height="${HEIGHT}" rx="${HEIGHT / 2}"/></clipPath>` +
    `<g clip-path="url(#r)">${body.join('')}</g></svg>`

  return { source, width, height: HEIGHT }
}

// Pills redraw only when what they show changes: a render reuses the last
// markup for the same pill. Bounded, oldest dropped first.
const CACHE_MAX = 64
const drawnCache = new Map<string, Drawn>()

export function pillSvg(pill: Pill): Drawn {
  const key = JSON.stringify(pill)
  const hit = drawnCache.get(key)
  if (hit) return hit
  const drawn = drawPill(pill)
  drawnCache.set(key, drawn)
  if (drawnCache.size > CACHE_MAX) drawnCache.delete(drawnCache.keys().next().value!)
  return drawn
}
