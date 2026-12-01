import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Savings, Ttl } from '../types'

// ─── Memory ($.state) ────────────────────────────────────────────────────────
// Unlike plain variables, these survive a reload of the mod.
const NO_SAVINGS: Savings = { used: 0, usd: 0, tokens: 0, pokeCostUsd: 0, rescues: 0, model: '' }

const enabled = atom({ plugin: 'pilot-light', key: 'enabled' } as const, true)
const lastCacheAt = atom({ plugin: 'pilot-light', key: 'lastCacheAt' } as const, 0)
const lastRealAt = atom({ plugin: 'pilot-light', key: 'lastRealAt' } as const, 0)
const ttl = atom({ plugin: 'pilot-light', key: 'ttl' } as const, '1h' as Ttl)
const pokes = atom({ plugin: 'pilot-light', key: 'pokes' } as const, 0)
const armed = atom({ plugin: 'pilot-light', key: 'armed' } as const, false)
const savings = atom({ plugin: 'pilot-light', key: 'savings' } as const, NO_SAVINGS)
// Demo mode: a pretend 2-minute cache, with its own (simulated) savings kept apart
const demo = atom({ plugin: 'pilot-light', key: 'demo' } as const, false)
const demoSavings = atom({ plugin: 'pilot-light', key: 'demoSavings' } as const, NO_SAVINGS)

// ─── Settings ────────────────────────────────────────────────────────────────
const MAX_POKES = 3 // after 3 pokes in a row with no message from you, let it go cold
const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
const MARGIN_MS: Record<Ttl, number> = { '5m': 60_000, '1h': 5 * 60_000 } // poke this early
const DEMO_LIFETIME_MS = 2 * 60_000 // demo mode pretends the cache lasts 2 minutes...
const DEMO_MARGIN_MS = 30_000 // ...and pokes 30 seconds before that
const POKE_TEXT =
  'Cache keep-alive ping from the pilot-light mod. Reply with only the word: ok'

// ─── Prices (Anthropic API list prices, $ per million tokens, Nov 2026) ─────
// Cache WRITES cost 1.25x the input price (5-minute cache) or 2x (1-hour cache).
// Cache READS are much cheaper; the exact rate varies by model, so it's listed.
type Price = { input: number; read: number; output: number }
const PRICES: [string, Price][] = [
  ['fable-5-2', { input: 8, read: 0.2, output: 40 }],
  ['mythos-5-2', { input: 8, read: 0.2, output: 40 }],
  ['fable-5-1', { input: 10, read: 0.25, output: 50 }],
  ['mythos-5-1', { input: 10, read: 0.25, output: 50 }],
  ['fable-5', { input: 10, read: 1, output: 50 }],
  ['mythos-5', { input: 10, read: 1, output: 50 }],
  ['opus-5-5', { input: 4, read: 0.2, output: 20 }],
  ['opus-5', { input: 5, read: 0.5, output: 25 }],
  ['opus-4', { input: 5, read: 0.5, output: 25 }],
  ['sonnet-5-5', { input: 2, read: 0.1, output: 10 }],
  ['sonnet-5', { input: 2, read: 0.2, output: 10 }],
  ['sonnet-4', { input: 3, read: 0.3, output: 15 }],
  ['haiku-5-5', { input: 0.1, read: 0.01, output: 0.5 }],
  ['haiku-4', { input: 1, read: 0.1, output: 5 }],
]
const WRITE_MULTIPLIER: Record<Ttl, number> = { '5m': 1.25, '1h': 2 }

type Timer = ReturnType<EngineInterface['clock']['after']>

// The alarm. A plain variable is fine here: a reload cancels old timers anyway,
// and session.start re-arms it from memory.
let timer: Timer | undefined
// Whether the turn running now was started by our own poke.
let isPokeTurn = false
// A "💰 saved" line waiting to be posted when the reply ends
// (a line posted in the middle of a reply doesn't show up).
let pendingNote: string | undefined

// ─── Money helpers ───────────────────────────────────────────────────────────
function priceFor(model: string): Price {
  const hit = PRICES.find(([name]) => model.includes(name))

  return hit ? hit[1] : { input: 4, read: 0.2, output: 20 } // unknown: assume Opus 5.5
}

// What one request cost, in dollars.
function requestCost(u: TurnUsage, t: Ttl): number {
  const p = priceFor(u.model)
  const w5 = u.ephemeral_5m_input_tokens
  const w1 = u.ephemeral_1h_input_tokens
  const writes =
    w5 !== undefined && w1 !== undefined
      ? w5 * p.input * 1.25 + w1 * p.input * 2
      : u.cache_creation_input_tokens * p.input * WRITE_MULTIPLIER[t]

  return (
    (u.input_tokens * p.input +
      u.cache_read_input_tokens * p.read +
      writes +
      u.output_tokens * p.output) /
    1_000_000
  )
}

// What it would have cost to WRITE these tokens to the cache again,
// minus what reading them actually cost: the saving from a warm cache.
function rescueValue(tokens: number, model: string, t: Ttl): number {
  const p = priceFor(model)

  return (tokens * (p.input * WRITE_MULTIPLIER[t] - p.read)) / 1_000_000
}

function dollars(n: number): string {
  if (n !== 0 && Math.abs(n) < 0.01) return n > 0 ? '<$0.01' : '-<$0.01'

  return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`
}

function shortTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`

  return `${(n / 1_000_000).toFixed(2)}M`
}

// ─── Cache timer helpers ─────────────────────────────────────────────────────
// How long the cache lasts, and how early to poke: real values, or demo ones.
async function lifetimeMs($: EngineInterface) {
  return (await read($, demo)) ? DEMO_LIFETIME_MS : TTL_MS[await read($, ttl)]
}

async function marginMs($: EngineInterface) {
  return (await read($, demo)) ? DEMO_MARGIN_MS : MARGIN_MS[await read($, ttl)]
}

// The savings being counted right now: the real ones, or demo mode's.
async function activeSavings($: EngineInterface) {
  return (await read($, demo)) ? read($, demoSavings) : read($, savings)
}

async function addToSavings($: EngineInterface, change: (s: Savings) => Savings) {
  if (await read($, demo)) await update($, demoSavings, change)
  else await update($, savings, change)
}

// How many ms until the cache expires (negative once it has).
async function msLeft($: EngineInterface) {
  const last = await read($, lastCacheAt)
  if (last === 0) return undefined

  return last + (await lifetimeMs($)) - (await $.clock.now())
}

function timeLeft(ms: number): string {
  return ms < 120_000 ? `${Math.ceil(ms / 1000)}s` : `${Math.ceil(ms / 60_000)}m`
}

async function statusText($: EngineInterface) {
  if (!(await read($, enabled))) return '☕ pilot-light: off'
  const tag = (await read($, demo)) ? '🎬 DEMO · ' : ''
  const s = await activeSavings($)
  const net = s.usd - s.pokeCostUsd
  const money = s.rescues > 0 || s.pokeCostUsd > 0 ? ` · saved ~${dollars(net)}` : ''
  const left = await msLeft($)
  if (left === undefined) return `${tag}☕ pilot-light: waiting for the first reply${money}`
  if (left <= 0) return `${tag}🧊 cache cold${money}`

  return `${tag}☕ cache warm · ${timeLeft(left)} left · pokes ${await read($, pokes)}/${MAX_POKES}${money}`
}

async function showStatus($: EngineInterface) {
  $.ui.status(await statusText($))
}

// Set (or reset) the alarm for just before the cache expires.
async function arm($: EngineInterface) {
  timer?.cancel()
  timer = undefined
  const left = await msLeft($)
  if (left === undefined || left <= 0 || !(await read($, enabled))) return

  const wait = Math.max(0, left - (await marginMs($)))
  timer = $.clock.after(wait, () => void poke($))
}

// The alarm went off: send Claude a tiny message so the cache gets read again.
async function poke($: EngineInterface) {
  if (!(await read($, enabled))) return
  const left = await msLeft($)
  if (left === undefined || left <= 0) return // already cold: a poke would only pay to rebuild it

  const used = await read($, pokes)
  if (used >= MAX_POKES) {
    $.ui.toast(`🧊 pilot-light: used all ${MAX_POKES} pokes, letting the cache go cold`)
    return
  }

  await update($, pokes, n => n + 1)
  const tag = (await read($, demo)) ? ' (demo)' : ''
  $.ui.toast(`☕ pilot-light${tag}: poking to keep the cache warm (${used + 1}/${MAX_POKES})`)
  // Mark the coming turn as ours HERE: the mod's own prompt.submit hook
  // doesn't see a prompt this same mod submits.
  isPokeTurn = true
  void $.prompt.submit({ text: POKE_TEXT })
}

// Book-keeping for one request to the model (main conversation only).
async function recordRequest($: EngineInterface, u: TurnUsage, sentAt: number) {
  if ((u.ephemeral_5m_input_tokens ?? 0) > 0) await update($, ttl, () => '5m')
  else if ((u.ephemeral_1h_input_tokens ?? 0) > 0) await update($, ttl, () => '1h')
  const t = await read($, ttl)
  const touchedCache = u.cache_read_input_tokens + u.cache_creation_input_tokens > 0

  if (isPokeTurn) {
    // A poke: count what it cost. If it read the cache, the cache is now
    // "kept warm" on your behalf, so your next real message may be a rescue.
    const cost = requestCost(u, t)
    await addToSavings($, s => ({ ...s, pokeCostUsd: s.pokeCostUsd + cost, model: u.model }))
    if (u.cache_read_input_tokens > 0) await update($, armed, () => true)
  } else {
    // A real request. Was it rescued? Only if a poke kept the cache warm AND
    // you'd been gone longer than the cache lifetime (otherwise it was warm anyway).
    if (await read($, armed)) {
      await update($, armed, () => false)
      const lastReal = await read($, lastRealAt)
      const life = await lifetimeMs($)
      // You were away long enough that the cache would have expired on its own...
      const wouldHaveExpired = lastReal > 0 && sentAt - lastReal > life
      // ...but a poke kept it warm up to the moment you came back.
      const keptWarm = sentAt - (await read($, lastCacheAt)) < life

      if (wouldHaveExpired && keptWarm && u.cache_read_input_tokens > 0) {
        // (In demo mode the real cache never went cold, so this saving is simulated:
        //  it's what a rewrite WOULD have cost if the cache had really lasted 2 minutes.)
        const saved = rescueValue(u.cache_read_input_tokens, u.model, t)
        const isDemo = await read($, demo)
        await addToSavings($, s => ({
          ...s,
          usd: s.usd + saved,
          tokens: s.tokens + u.cache_read_input_tokens,
          rescues: s.rescues + 1,
          model: u.model,
        }))
        pendingNote = (
          `💰 pilot-light${isDemo ? ' (demo, simulated)' : ''}: the warm cache just saved ${shortTokens(u.cache_read_input_tokens)} tokens from being rewritten (~${dollars(saved)})`
        )
      }
    }
    if (touchedCache) await update($, lastRealAt, () => sentAt)
  }

  if (touchedCache) {
    await update($, lastCacheAt, () => sentAt)
    await arm($)
  }
  await showStatus($)
}

// ─── Showing it in the chat ──────────────────────────────────────────────────
// A 'system' row is a notice: YOU see it in the chat, Claude never reads it
// (so it costs no tokens).
async function postInChat($: EngineInterface, text: string) {
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text }] } })
}

// "~$2.31 saved", net of what the pokes cost.
function savedText(s: Savings): string {
  const net = s.usd - s.pokeCostUsd
  if (net >= 0) return `~${dollars(net)} saved`

  return `~$0.00 saved (pokes so far ~${dollars(s.pokeCostUsd)})`
}

export const register: Register = on => {
  // 1. Start-up (also runs after every reload): add the command, start a
  //    once-a-minute status refresh, and re-arm the alarm from saved memory.
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'pilot-light',
      description: 'Keep the prompt cache warm and show savings: /pilot-light on | off | status | reset | demo on | demo off',
      argumentHint: 'on | off | status | reset | demo on | demo off',
    })
    $.clock.every(10_000, () => void showStatus($))
    await arm($)
    await showStatus($)

    return next(e)
  })

  // 2. Every request to the model: note when it used the cache, its lifetime,
  //    and what it cost or saved.
  on('turn.step', async function* ($, e, next) {
    const sentAt = await $.clock.now() // the cache timer counts from the request's start
    const r = yield* next(e)

    if (r.usage) {
      // Token usage: every request counts, helper agents' too.
      const u = r.usage
      const tokens =
        u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
      await update($, savings, s => ({ ...s, used: s.used + tokens }))

      // Cache keeping and savings: the main conversation only.
      if (e.agentId === undefined) await recordRequest($, u, sentAt)
    }

    return r
  })

  // 2b. After each of Claude's replies: post the running totals in the chat.
  //     (Skipped for our own pokes and for helper agents.)
  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && !isPokeTurn) {
      if (pendingNote) await postInChat($, pendingNote)
      pendingNote = undefined
      const s = await read($, savings) // tokens used are always real
      const isDemo = await read($, demo)
      const money = isDemo ? `${savedText(await read($, demoSavings))} (demo, simulated)` : `${savedText(s)} this session`
      await postInChat($, `🔥 pilot-light: ${shortTokens(s.used)} tokens used · ${money}`)
    }

    return next(e)
  })

  // 3. Each new message: was it our poke, or you? A message from YOU resets the poke counter.
  on('prompt.submit', async ($, e, next) => {
    // Any message that isn't our own poke starts a real turn.
    if (!(e.origin.kind === 'plugin' && e.origin.name === $.plugin.name)) isPokeTurn = false
    if (e.origin.kind === 'composer') await update($, pokes, () => 0)

    return next(e)
  })

  // 4. The /pilot-light command.
  on('command.run', { command: 'pilot-light' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()

    if (arg === 'on' || arg === 'off') {
      await update($, enabled, () => arg === 'on')
      await update($, pokes, () => 0)
      await arm($)
    }
    if (arg === 'reset') await update($, savings, () => NO_SAVINGS)
    if (arg === 'demo on' || arg === 'demo off') {
      await update($, demo, () => arg === 'demo on')
      await update($, demoSavings, () => NO_SAVINGS)
      await update($, pokes, () => 0)
      await arm($)
    }
    await showStatus($)

    const t = await read($, ttl)
    const s = await read($, savings)
    const isDemo = await read($, demo)
    const d = await read($, demoSavings)
    const demoLines = isDemo
      ? [
          '',
          '🎬 DEMO MODE: pretending the cache lasts 2 minutes. A poke goes out 90 seconds after the last message.',
          '   To film a rescue: send a message, wait for the poke, then send another once 2 minutes have passed.',
          `   Demo savings (simulated, not counted below): ${savedText(d)} · rescues ${d.rescues} · pokes cost ~${dollars(d.pokeCostUsd)}`,
          '   Turn off with /pilot-light demo off',
        ]
      : []

    return {
      text: [
        await statusText($),
        isDemo
          ? `Cache lifetime: 2 minutes (demo; the real one is ${t}). A poke goes out 30 seconds before it expires, at most ${MAX_POKES} in a row while you're away.`
          : `Cache lifetime: ${t}. A poke goes out ${MARGIN_MS[t] / 60_000} min before it expires, at most ${MAX_POKES} in a row while you're away.`,
        ...demoLines,
        '',
        `🔥 Tokens used this session: ${shortTokens(s.used)}`,
        `💰 Savings this session${s.model ? ` (priced as ${s.model})` : ''}: ${savedText(s)}`,
        `   Rescues: ${s.rescues} (you came back to a cache that would have gone cold)`,
        `   Tokens read from cache instead of rewritten: ${shortTokens(s.tokens)}`,
        `   Saved: ~${dollars(s.usd)} · Cost of pokes: ~${dollars(s.pokeCostUsd)} · Net: ~${dollars(s.usd - s.pokeCostUsd)}`,
        '   (API list prices. On a Claude subscription this is usage-limit headroom, not a bill.)',
      ].join('\n'),
      isTextDisplayOnly: true,
    }
  })
}
