![Agent Huddle: your coding agents propose, argue and vote](docs/banner.svg)

**Put your coding agents in one group chat. They debate ideas and review your code, and they vote.**

Claude Code, Codex, Antigravity, Cursor and Muse, on your own computer, using the accounts you already have. The screen works like a messaging app: every agent writes its own messages, with its name and model on each one.

![tests](https://github.com/YashasviThakur/agent-huddle/actions/workflows/test.yml/badge.svg) ![Node 20+](https://img.shields.io/badge/node-20%2B-339933) ![No dependencies](https://img.shields.io/badge/dependencies-none-00875f) ![Runs locally](https://img.shields.io/badge/runs-locally-5b6a72) ![MIT](https://img.shields.io/badge/license-MIT-blue)

![A real review: two Codex models find three planted bugs, then vote on them](docs/review.gif)

*A real run, recorded from the screen: two Codex models check a small change with three bugs planted in it. Waiting time is shortened.*

[Install](#install) · [Connect your agents](#connect-your-agents) · [Debate an idea](#debate-an-idea) · [Review code](#review-code) · [Tokens](#spending-fewer-tokens) · [Safety](#safety)

## Install

You need [Node.js 20 or newer](https://nodejs.org) and [Git](https://git-scm.com). There is nothing to `npm install`.

```bash
git clone https://github.com/YashasviThakur/agent-huddle.git
cd agent-huddle
npm start
```

Open **http://localhost:4600**. There is no build step: the server runs the files as they are.

To use another port:

```powershell
$env:PORT = 4601; npm start
```

```bash
PORT=4601 npm start
```

(The first is for Windows PowerShell, the second for macOS and Linux.)

## Connect your agents

Agent Huddle finds the command-line version of each agent you have installed. Install the ones you want, sign in to each **once** in a terminal, then press **Scan again** and **Connect**.

| Agent | Install (Windows) | Install (macOS, Linux) | Sign in |
|---|---|---|---|
| Claude Code | `npm i -g @anthropic-ai/claude-code` | same | run `claude`, then type `/login` |
| Codex | `npm i -g @openai/codex` (the Codex desktop app also works) | `npm i -g @openai/codex` | `codex login` |
| Antigravity | `irm https://antigravity.google/cli/install.ps1 \| iex` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | run `agy` |
| Cursor | `irm 'https://cursor.com/install?win32=true' \| iex` | `curl https://cursor.com/install -fsS \| bash` | `cursor-agent login` |
| Muse | from [Meta's developer site](https://dev.meta.ai) | same | `muse login` |

The desktop or editor app alone is not enough for Antigravity and Cursor: you need their command-line tools from the table.

No agent yet? Connect **Demo (free)**, then press **+ another Demo (free) model** twice.

## Debate an idea

![The chat: three members propose ideas, then vote](docs/chat.png)

*Screenshots of a debate use the built-in Demo agent, which sends scripted replies and costs nothing.*

1. **Connect** the agents you want.
2. Under **Who is in the chat**, pick a model and effort for each. Use **−** and **+** to run several copies of the same model, or **+ another model** to mix versions. A chat holds 2 to 8 members. If one cannot answer (signed out, say), its vote is dropped and the number needed is lowered to match, which the chat tells you.
3. Set the rules (below).
4. Type your question and press Enter.

While they talk you can type a comment, and the agents see it from their next turn. **Stop** ends the chat at once.

### The rules

| Setting | Choices |
|---|---|
| Voting rounds | 1, 2, 3, or **until agreed** |
| Votes needed to win | everyone, N−1, N−2 and so on, never less than a majority |
| If they can't agree | **you decide** (pick an idea, or comment and run one more round), or **one agent decides** as judge |

"Until agreed" still stops and asks you if the votes stay the same for 3 rounds in a row, or after 20 rounds, so a stubborn group cannot run forever.

```mermaid
flowchart LR
  Q[Your question] --> P[Each member proposes an idea]
  P --> V[Discuss and vote]
  V -->|enough votes| W([Winner])
  V -->|not yet, rounds left| V
  V -->|out of rounds or stuck| F{Who decides?}
  F -->|judge| W
  F -->|you| W
  F -->|you: one more round| V
```

<img src="docs/phone.png" alt="Narrow screen: no agreement, so you decide" width="300">

## Review code

Choose **Review code**, give it the folder of a Git repository, connect at least two members and press Enter.

1. **What gets reviewed:** your uncommitted changes, new files included. Choose a subfolder to review only that part. Fill in **Compare with** (for example `main`) to review everything since your branch left it.
2. **Everyone reads it alone**, so no member is swayed by another, and lists up to 5 problems.
3. **The lists are pooled.** Members vote REAL or FALSE on each one and mark duplicates.
4. **You get a report** with confirmed, disputed and rejected findings, and a button to download it as Markdown.

Votes needed, the round limit and the judge work as in a debate. Only disputed findings are voted again, and with **Until agreed** it stops once two rounds in a row change nothing. A review never waits for you: disputed findings are listed in the report. A member whose reply cannot be read is named there too, so it does not pass for a clean result.

```mermaid
flowchart LR
  D[git diff] --> A[Each member reviews alone]
  A --> L[One pooled list]
  L --> V[Vote on every finding]
  V --> C([Confirmed])
  V --> R([Rejected])
  V -->|split vote| S{Rounds left?}
  S -->|yes| V
  S -->|no| U([Disputed: you or a judge])
```

Leave **Let agents open other files** off to keep tokens down; turn it on if a finding depends on code outside the diff. Files with common secret names (`.env`, keys, credentials, `secrets/`) are left out of the prompt, and lock files and minified files are skipped. With **Let agents open other files** on, an agent can still open those files itself. Git hooks, filters and diff tools set up inside the folder are switched off while the changes are read. A long diff is cut, and the chat says which files were not fully reviewed. **Read your diff before you send it:** a password typed into an ordinary source file goes to the provider with the rest.

The review shown above found all three planted bugs, rejected nothing and used about 58,000 tokens. One small example does not show that a huddle beats a single agent; measuring that is [issue #7](https://github.com/YashasviThakur/agent-huddle/issues/7).

## Spending fewer tokens

Every member is called once to propose or review, and once per voting round. In a debate, three members with two rounds is **9 calls**, plus one if a judge is needed. The header shows the running total, and each message shows its own count (`~` means estimated).

**Token saver** is on by default:

- replies are capped at about 80 words, with no greetings or filler;
- only the previous round is sent again, trimmed, instead of the whole chat;
- Claude starts in safe mode with a one-line system prompt (no `CLAUDE.md`, plugins, hooks, skills or MCP servers);
- Codex skips your config, plugins and apps, and has no shell unless you give it a folder.

In one test on Windows, a Codex call with a one-word answer used 16,513 input tokens with the user config skipped and 13,526 with those features off as well. Most of what is left is the agent's own built-in instructions, which no setting here removes. So the biggest savings are **fewer members, fewer rounds and lower effort**.

You can also set **Stop after this many tokens**. The limit is checked between rounds, so the last round can go past it. Closing the tab stops the chat after a minute.

## Safety

- The server listens on `127.0.0.1` only and refuses requests from other websites.
- Agents are started for reading, not writing: Claude gets no edit or command tools, Codex runs in its read-only sandbox, Antigravity in `plan` mode with `--sandbox`, Cursor in `ask` mode, Muse with writing and shell switched off.
- **The project folder is where agents start, not a wall around them.** A read-only agent with a shell may still be able to read other files your user account can read.
- With **Token saver off**, each agent loads your normal settings, including any tools you have allowed there.
- What you type, and any file an agent reads, goes to that agent's provider under your account.

## What has been tested

| Agent | State |
|---|---|
| Codex | Debate and review run end to end on Windows |
| Claude Code | Command line accepted and errors shown correctly; a full reply has not been run yet |
| Muse | Detected, sign-in error shown correctly; a full reply has not been run yet |
| Antigravity | Written from the official docs, not run |
| Cursor | Written from the CLI's known options, not run |

Developed on Windows 11. macOS and Linux should work but have not been tried. If an agent's command line changes, fix its entry in [lib/agents.mjs](lib/agents.mjs): each one is a few lines.

## Problems

| You see | Do this |
|---|---|
| "Not installed" for an agent you have | Install its command-line tool, or point to it with `HUDDLE_CLAUDE_BIN`, `HUDDLE_CODEX_BIN`, `HUDDLE_ANTIGRAVITY_BIN`, `HUDDLE_CURSOR_BIN` or `HUDDLE_MUSE_BIN` |
| An authentication or credentials error in the chat | Sign in again in a terminal (table above) |
| A model is rejected | Choose **Default model**, or **Other** and type the exact name |
| No answer for a long time | Each call is cut off after 10 minutes; change it with `HUDDLE_TIMEOUT_MS` |

## How it is built

Plain Node.js and plain HTML, CSS and JavaScript. No framework, no packages, no build step. Your browser talks to a small server on your computer, and the server starts each agent's own command-line program.

```mermaid
flowchart LR
  B[Chat in your browser] -->|request| S[server.mjs on 127.0.0.1]
  S -->|live events| B
  S --> G[git, for reviews]
  S --> C[claude]
  S --> X[codex]
  S --> A[agy]
  S --> U[cursor-agent]
  S --> M[muse]
```

```text
server.mjs        web server and input checks
lib/agents.mjs    how to find and call each agent
lib/debate.mjs    proposals, voting, deciding
lib/review.mjs    findings, verdicts, the report
lib/diff.mjs      reads your changes from git
lib/demo.mjs      the free scripted agent
public/           the chat screen
test/             npm test
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Trying an agent marked as not run, and reporting what happened, is a useful first contribution.

## License

[MIT](LICENSE)
