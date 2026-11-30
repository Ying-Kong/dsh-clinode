# dsh-clinode

[中文](README.md) · English

**A vim-style terminal workspace for DeepSeek Harness** — chat, tool calls, sessions and
files in one process, with no browser and no HTTP.

[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-informational.svg)](package.json)
[![CI](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml/badge.svg)](https://github.com/Ying-Kong/dsh-clinode/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-clinode.svg)](https://www.npmjs.com/package/dsh-clinode)

dsh-clinode re-creates the surface of the DSH web app inside a terminal: a vim-style
workspace where the transcript, tool calls, sessions and the file tree live in one
window. It is a **Cordis bundle plugin**: `dsh` composes it as one `insert` row on top
of `dsh-base`, so the Agent, the session store and the UI run **in the same process** —
no host, no HTTP server, no browser authentication.

---

## Features

| Area | What you get |
| --- | --- |
| Workspace rail | `WORKSPACES n/m`: workspace → session, `Enter` resumes, `o` reroots the tree |
| Chat | Streaming output, tool blocks (call + result merged, collapsible), exit codes, turn failure reasons, `Ctrl-U/D` scrolling |
| Markdown | Headings, lists, quotes, rules, fenced code with highlighting, diff coloring, pipe tables, inline styles |
| Attachments | `:attach <path>` stages an image or file for the next message; upload failures do not send |
| Input | Bracketed paste (multi-line preserved), input box grows on demand, configurable keys |
| Copy | `y` pushes the selected entry to the terminal clipboard via OSC 52 |
| Pipe | `git diff \| dsh clinode` pre-fills the input box; `Enter` sends |
| Sessions | `:session` list, `:grep` cross-session search, `:replay` by turn, tab restore on exit |
| Tabs | One Workspace + Conversation per tab; background turns keep writing their own log |
| Cross-process | A second terminal can watch the first one's tokens live through a local relay (read-only view) |
| Approval | When a decision is pending, `y` / `a` / `n` / `Esc` win in **every mode**, including INSERT and with the rail open; `Esc` cancels without leaving the mode |

---

## Install

Requires Node `^22.19 || >=24` and an installed `dsh`.

```bash
# 1) from the registry
dsh plugin --profile clinode add dsh-clinode

# 2) from a local tarball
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
git diff | dsh clinode      # pre-fill the input box
```

First keys:

```
Tab          close the rail, focus the conversation
i            INSERT
(type)
Enter        send
Esc          back to NORMAL
:            COMMAND
:q           quit
```

When an approval box appears, the keyboard belongs to it: `y` allow once, `a` allow this
tool for the session, `n` reject, `Esc` cancel (the current mode does not change).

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
- [docs/QUICKSTART.md](docs/QUICKSTART.md) — the full key-by-key manual
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — running, troubleshooting, configuration
- [docs/HISTORY.md](docs/HISTORY.md) — design decisions and audit history
- [docs/RELEASING.md](docs/RELEASING.md) — release checklist

## Platform and limits

- Primarily developed and verified on Linux; macOS should work; **Windows is unverified**
  (no `/dev/tty`; pipe input exits with an error).
- The relay is a **local** Unix socket protected by a `0700` directory and a `0600`
  socket; it has no token or key. Do not expose it over a network path.
- A session owned by another process opens read-only here: sending is refused explicitly
  instead of silently creating a new session.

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
