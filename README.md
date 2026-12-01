# claude-mods

Mods for [Claude Code](https://claude.com/claude-code) by CodeCommerce.

A **mod** is a small plugin that runs inside Claude Code and changes how it behaves or what it shows: new slash commands, lines in the chat, status line info, and more.

## Mods

| Mod | What it does |
|---|---|
| [pilot-light](./pilot-light) | Keeps Claude's prompt cache warm while you step away, and shows in the chat your tokens used and roughly how many dollars it saved. |

## Install

In Claude Code, at the prompt:

```
/plugin install pilot-light --marketplace fireclint/claude-mods
```

Answer `y` to add the marketplace, then pick a scope. The mod is active right away.

To remove it later:

```
/plugin uninstall pilot-light
```

## How this repo is laid out

```
claude-mods/
├── .claude-plugin/marketplace.json   the catalog: lists every mod in this repo
└── pilot-light/                      one folder per mod
```

Each new mod is a new folder plus one line in `marketplace.json`.
