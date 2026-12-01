# cache-pulse

A steady pulse that keeps your Claude Code session's prompt cache alive while you're away.

A Claude Code mod that keeps Claude's prompt cache warm while you step away, and tells you in the chat how much that saved.

## Install

In Claude Code, at the prompt:

```
/plugin install cache-pulse --marketplace fireclint/claude-mods
```

Answer `y` to add the marketplace, then pick a scope.

## Why

Every reply, Claude re-reads your whole conversation. The **prompt cache** makes that cheap, but it expires after 5 minutes or 1 hour of inactivity. Come back after that and your next message pays to rebuild it: 1.25x to 2x the normal input price, instead of the 0.025x to 0.1x a cache read costs.

## What it does

- Just before the cache expires, it sends Claude a tiny "reply with ok" poke so the cache stays warm. It stops after 3 pokes in a row if you don't come back.
- After each of Claude's replies, it posts a line **in the chat** with the session's running totals:

  ```
  💓 cache-pulse: 412.8k tokens used · ~$2.31 saved this session
  ```

- When you come back to a cache it kept warm, it says so in the chat as it happens:

  ```
  💰 cache-pulse: the warm cache just saved 150.0k tokens from being rewritten (~$1.17)
  ```

  Both lines are notices: you see them, Claude never reads them, so they cost no tokens.

- The status line shows a countdown: `☕ cache warm · 52m left · pokes 0/3`.

## Commands

| Command | What it does |
|---|---|
| `/cache-pulse` or `/cache-pulse status` | Prints tokens used and the savings breakdown into the chat |
| `/cache-pulse on` / `off` | Turns poking on or off |
| `/cache-pulse reset` | Zeroes the savings counters |
| `/cache-pulse demo on` / `demo off` | Demo mode: pretends the cache lasts 2 minutes, so you can watch a poke and a (simulated) saving in a few minutes. Demo savings are kept separate from real ones |

## How savings are estimated

A "rescue" counts only when a poke kept the cache warm **and** you were away longer than the cache lifetime, so the cache would otherwise have expired.

- **Saved** = tokens read × (cache-write price − cache-read price)
- **Net** = saved − what the pokes cost

Prices are Anthropic API list prices (November 2026) for the model that answered. On a Pro or Max subscription you don't pay per token, so read the dollar figure as usage-limit headroom.

## Files

```
cache-pulse/
├── .claude-plugin/plugin.json   name, version, description
├── hooks/hooks.json             points to the code
├── hooks/register.ts            the mod itself
└── types/index.d.ts             the values it remembers ($.state)
```
