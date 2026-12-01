// The mod's "memory contract": every value it keeps in $.state, with its type.
// $.state survives a mod reload; plain variables don't.
export type Ttl = '5m' | '1h'

export type Savings = {
  used: number // tokens used this session (every request, helper agents included)
  usd: number // estimated dollars saved by rescues
  tokens: number // tokens read from cache instead of rewritten
  pokeCostUsd: number // what the pokes themselves cost
  rescues: number // times you came back to a cache a poke kept warm
  model: string // the model the estimate is priced as
}

declare module 'claude-code' {
  interface PluginState {
    'pilot-light': {
      enabled: boolean
      lastCacheAt: number
      lastRealAt: number
      ttl: Ttl
      pokes: number
      armed: boolean
      savings: Savings
      demo: boolean
      demoSavings: Savings
    }
  }
}
