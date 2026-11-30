# dsh-clinode

[中文](README.md) · English

**A vim-style terminal workspace for DeepSeek Harness** — chat, tool calls, sessions and
files in one process, with no browser and no HTTP.

[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-informational.svg)](package.json)
[![CI](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml/badge.svg)](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-clinode.svg)](https://www.npmjs.com/package/dsh-clinode)

`dsh-clinode` re-creates the surface of the DSH web app inside a terminal: a vim-style
workspace where the transcript, tool calls, sessions, approvals and the file tree live in
one window.

It is not a standalone agent and not a general TUI framework. It is a **terminal front
end for DSH**: `dsh` composes it as one Cordis bundle `insert` row on top of `dsh-base`,
so the Agent, the session store and the UI run **in the same process** — no host, no HTTP
server, no browser authentication, and no transport layer that can drift out of date.

> Latest source tag: `v1.0.1`. The public npm version may lag behind the tag; check the
> [npm page](https://www.npmjs.com/package/dsh-clinode) and the
> [1.0.1 release notes](docs/RELEASES/1.0.1.md).

---

## Why a terminal

- **SSH-first**: a terminal is all you need on a remote box; no port forwarding, browser or desktop.
- **Keyboard-first**: vim modes, collapsible tool blocks, half-screen scrolling and tabs without leaving the home row.
- **In-process**: no extra local service to start, keep alive or authenticate.
- **Failures are visible**: tool errors, failed turns, rejected approvals and busy sessions land in the transcript.
- **Recoverable state**: tabs and session ids are remembered in `$DSH_HOME/clinode/tabs.json`; the next launch replays history and resumes the context.

## What it is not

- **Not an agent runtime**: it calls DSH services (`agents`, `sessions`, `llm`, `approval`, …).
  Model routing, credentials, tool execution and session logs belong to the host.
- **Not a replacement for the DSH web app**: the web app has richer UI, images and mouse
  interaction. The terminal wins on SSH, keyboard flow and latency.
- **Not a symmetric cross-surface mirror**: a terminal can watch a session another process
  publishes; the web bridge only publishes, so "web follows terminal live" is not implemented.
- **Not a verified Windows product**: developed on Linux; macOS should work; Windows is unverified.

## Layout

```text
 NORMAL  ~/workspace/dsh-clinode  deepseek-account/deepseek-flash
┌ WORKSPACES 4/5 ──────────────┬──────────────────────────────────────┐
│❯▾ dsh-clinode *             │ you  run this repo's test suite       │
│   · last session…            │ AI   checking package.json first…     │
│ ▸ demo                       │ ▸ bash  npm test                      │
│                              │ ↳ tests passed                        │
├──────────────────────────────┴──────────────────────────────────────┤
│ > and add the missing P1 tests                                       │
│ INSERT · idle · deepseek-account/deepseek-flash   [Enter] send …      │
└──────────────────────────────────────────────────────────────────────┘
```

The frame is illustrative. `node scripts/render-preview.mjs` renders a real frame off-screen;
`docs/OPERATIONS.md` has the full key and command reference.

## Status

| Dimension | Current |
| --- | --- |
| Version | `1.0.1` (tag `v1.0.1`) |
| Platform | Linux first; macOS should work; Windows unverified |
| Runtime | Node `^22.19 || >=24`; zero runtime dependencies |
| Tests | 1,114 hand-written assertions + 40,550 stress/property cases; 7 real-host boot checks |
| CI | Node 22/24: unit + stress + `npm pack --dry-run` |
| License | MPL-2.0, file-level copyleft, no network-use clause |

1.0.1 focuses on terminal safety and cross-tab correctness: untrusted text is sanitized
before it reaches a frame; the approval dialog is always on top; attachments, the `a`
allowlist and the policy cursor are tab-scoped; the editor works in code points and display
cells. See [CHANGELOG.md](CHANGELOG.md) and the
[1.0.1 release notes](docs/RELEASES/1.0.1.md).

## Who it is for

**Good fit:**

- people already using DSH who work over SSH or in a terminal;
- multiple concurrent sessions and a vim-style keyboard workflow;
- anyone who wants the transcript, tool calls, file tree and approvals in one process;
- users comfortable with a 1.0.x project and trusted repositories.

**Poor fit:**

- Windows-first users;
- terminal image rendering, mouse-driven UI or rich interaction;
- teams that need the web app and the terminal to share one live session list and mirror each other;
- anyone looking for a self-contained agent CLI (this project has no agent of its own).

## Features

| Area | What you get |
| --- | --- |
| Workspace rail | `WORKSPACES n/m`: workspace → session, `Enter` resumes, `o` reroots the tree |
| Chat | Streaming output, tool blocks (call + result merged, collapsible), exit codes, turn failure reasons, `Ctrl-U/D` scrolling |
| Markdown | Headings, lists, quotes, rules, fenced code with highlighting, diff coloring, pipe tables, inline styles |
| Attachments | `:attach <path>` stages an image or file for the next message; upload failures do not send |
| Input | Bracketed paste (multi-line preserved), input box grows on demand, configurable keys |
| Copy | `y` pushes the selected entry to the terminal clipboard via OSC 52 |
| Approval | While a decision is pending, `y` / `a` / `n` / `Esc` win in **every mode and over every pane** |
| Pipe | `git diff \| dsh clinode` pre-fills the input box; `Enter` sends |
| Sessions | `:session` list, `:grep` cross-session search, `:replay` by turn, tab restore on exit |
| Tabs | One Workspace + Conversation per tab; background turns keep writing their own log |
| Cross-process | A second terminal can watch the first one's tokens live through a local relay (read-only view) |
| Files | File tree, `:e`, `:w`, `:q`, `:q!`, `:wq`; line numbers, dirty marker, tab/CRLF-safe display |
| Safety | ESC/OSC/DCS and control bytes are stripped from untrusted text; approvals cannot be hidden behind an editor |

## Install

Requires Node `^22.19 || >=24` and an installed `dsh`.

```bash
# 1) from the registry (whatever npm currently exposes)
dsh plugin --profile clinode add dsh-clinode

# 2) from a local tarball (pin a tag, or when npm lags behind)
git clone --branch v1.0.1 https://github.com/Ying-Kong/dsh-clinode.git
cd dsh-clinode
npm pack --pack-destination .dist
dsh plugin --profile clinode add .dist/dsh-clinode-1.0.1.tgz

# 3) development (source edits take effect immediately)
npm run dev:profile
DSH_HOME=$PWD/.dev/home dsh clinode
```

A tarball is a snapshot: after changing `src/` you must `npm pack` and `add` again.

## Quick start

```bash
dsh clinode                 # open the workspace
dsh clinode --help          # launcher help
git diff | dsh clinode      # pre-fill the input box (Enter sends)
```

First keys:

```text
Tab          close the rail, focus the conversation
i            INSERT
(type)
Enter        send
Esc          back to NORMAL
:            COMMAND
:q           quit
```

When an approval box appears, the keyboard belongs to it: `y` allow once, `a` allow this
tool for **this tab's conversation**, `n` reject, `Esc` cancel. The keys outrank INSERT,
the file buffer, the settings panel, the session picker and the rail.

## Security model

- **Approval is the boundary**: `ask` by default; `a` remembers a tool by name for the
  current tab, not by arguments or permissions. `:policy never` disables the prompts.
- **Untrusted text never reaches the terminal as control**: model output, tool output,
  filenames, file contents, session titles, setting values and approval reasons pass
  through `src/term/sanitize.js`; OSC/CSI/DCS and C0/C1 bytes are stripped.
- **Files**: `:e` / `:w` use the host's sandboxed `fs`; `:attach` reads an explicitly named
  path and uploads it to the model (images and files can be sensitive).
- **Relay**: `$DSH_HOME/clinode/bridge.sock`, directory `0700`, socket `0600`, **no token**.
  Keep it local; do not expose it over the network.
- **Single writer**: a session owned by another process opens read-only here; sending is
  refused explicitly instead of silently creating a new session.

## Configuration

`$DSH_HOME/clinode/config.json` (missing means defaults; a broken file warns, never blocks):

```json
{
  "keys": { "rail": "w", "newTab": "ctrl-n", "nextTab": "ctrl-p" },
  "ui": { "maxInputRows": 6, "railOnStart": true, "hostLog": true }
}
```

Key names are `ctrl-*`, `esc`, `tab`, `enter`, `space`, or a single character.
Modal keys (`i`, `:`, `Enter`, `Esc`, `Ctrl-C`) are fixed.

## Architecture and docs

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — process model, services, rail, relay
- [docs/QUICKSTART.md](docs/QUICKSTART.md) — the key-by-key manual
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — running, troubleshooting, configuration
- [docs/HISTORY.md](docs/HISTORY.md) — design decisions and audit history
- [docs/RELEASING.md](docs/RELEASING.md) — release checklist and GitHub metadata
- [docs/RELEASES/1.0.1.md](docs/RELEASES/1.0.1.md) — 1.0.1 release notes

## Known limits

- **Web and terminal session indexes are not identical yet**: sessions created by the TUI do
  not call `workspace.attachSession`, so the web sidebar may not list them. This is a P1,
  not part of 1.0.1.
- **Cross-surface live mirroring is asymmetric**: the web bridge publishes but does not
  subscribe. TUI↔TUI watching works; web following a TUI live does not.
- **Platform**: Linux first; macOS should work; Windows is unverified and depends on
  `/dev/tty`, Unix sockets and ANSI terminals.
- **Interaction**: no mouse, terminal images, themes, inline input editing or undo; `:grep`
  returns the first page only.
- **Editor**: basic buffer editing, no undo/search/multi-cursor; `:e` refuses to discard a
  dirty buffer.
- **Relay**: no token; local same-user only.
- **Preview**: `npm run preview` is one off-screen frame, not every real-terminal capability.

## Roadmap

No dates; priority order:

1. **P1 session ownership**: attach TUI-created sessions to a workspace so web and terminal
   show the same list.
2. **P1 pipes and state**: land a restored pipe draft in the active tab; move rail state into the tab.
3. **P1 lifecycle**: register signal/exit hooks earlier; clean relay and approvals on tab close; isolate stderr.
4. **P2 bridge**: handshake timeout, byte-accurate budgets, resnapshot after `lag`.
5. **P2 platform/UX**: Windows research, kitty/sixel images, inline input editing/undo, `:grep` pagination.
6. **Engineering**: lint/typecheck, boot in CI, automated GitHub releases.

## Contributing and security

- [CONTRIBUTING.md](CONTRIBUTING.md) — conventions and test commands.
- [SECURITY.md](SECURITY.md) — threat model and the private reporting channel.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Bug reports and feature requests use the GitHub issue templates.

Tests: **1,114 assertions (unit + boot) + 40,550 stress cases**, no third-party runtime dependency.

## License

**[MPL-2.0](LICENSE)** — file-level copyleft: if you distribute modified MPL files, you must
keep them under MPL-2.0 and make the corresponding source available. You may combine this
project with code under other licenses in a larger work without licensing the whole work
under MPL. There is no network-use clause.

Copyright (C) 2026 dsh-clinode contributors.

MPL-2.0 includes a patent grant; it does not grant trademark rights.
