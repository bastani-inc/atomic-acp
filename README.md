<h1 align="center">atomic-acp</h1>

<p align="center">
  <b>Use the <a href="https://github.com/bastani-inc/atomic">Atomic</a> coding agent in Zed and other editors that support the Agent Client Protocol.</b>
</p>

<p align="center">
  <a href="#install"><b>Install →</b></a>
  &nbsp;·&nbsp;
  <a href="#what-you-get">What you get</a>
  &nbsp;·&nbsp;
  <a href="#subagents-and-background-work">Subagents</a>
  &nbsp;·&nbsp;
  <a href="#configuration">Configuration</a>
  &nbsp;·&nbsp;
  <a href="https://docs.bastani.ai/">Atomic docs</a>
</p>

<p align="center">
  <a href="https://github.com/bastani-inc/atomic-acp/actions/workflows/test.yml"><img src="https://github.com/bastani-inc/atomic-acp/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
  <a href="https://agentclientprotocol.com/"><img src="https://img.shields.io/badge/ACP-v1-0A7EA4" alt="ACP v1"></a>
  <a href="https://docs.bastani.ai/"><img src="https://img.shields.io/badge/docs-atomic-blue" alt="Docs"></a>
  <a href="https://discord.gg/9CvdXUGXR4"><img src="https://img.shields.io/badge/join%20community-discord-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
</p>

## How it works

`atomic-acp` connects your code editor to Atomic using the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/), a standard way for editors to talk to coding agents. For each chat thread, `atomic-acp` starts a background Atomic process (`atomic --mode rpc`) and translates messages back and forth between Atomic and your editor.

```text
Editor (such as Zed)  <->  atomic-acp  <->  Atomic (atomic --mode rpc)
```

Atomic reads files, edits code, and runs shell commands directly on your machine, just as it does in a terminal. Only open folders you trust.

## Install

`atomic-acp` needs Node.js 20 or newer. It does not install Atomic for you. Instead, it runs whichever `atomic` command is available on your `PATH`, so install Atomic 0.10.0 or newer first.

**Recommended: standalone Atomic installer.** Atomic brings its own runtime, so Atomic itself does not depend on your Node.js version:

```bash
# macOS and Linux
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
```

```powershell
# Windows PowerShell
irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
```

**Alternative: install Atomic with npm.** The npm package requires Node.js 24.20 or newer:

```bash
npm install -g @bastani/atomic
```

Next, install the adapter and sign in to Atomic once:

```bash
npm install -g @bastani/atomic-acp
atomic   # sign in to a model provider, then quit
```

To point the adapter at a specific Atomic binary instead of the one on your `PATH`, set `ATOMIC_ACP_ATOMIC_COMMAND` to its path. Run `atomic-acp --help` to see all command-line options.

### Update

```bash
atomic update                          # update Atomic itself
npm install -g @bastani/atomic-acp@latest  # update this adapter
```

### Add it to Zed

Add this entry to Zed's `settings.json`:

```json
{
  "agent_servers": {
    "Atomic": {
      "type": "custom",
      "command": "atomic-acp",
      "args": [],
      "env": {}
    }
  }
}
```

Open the agent panel in Zed, choose **Atomic**, and start a thread.

If Atomic is not signed in to a model provider yet, Zed shows an **Authenticate** banner that opens Atomic in a terminal so you can sign in. Running `atomic-acp --terminal-login` does the same thing.

If you prefer not to install the adapter globally, use `"command": "npx"` with `"args": ["-y", "@bastani/atomic-acp"]`.

## What you get

- Replies and reasoning stream into the chat thread as Atomic writes them.
- Tool calls show their status and the files they touch. File edits show a diff, and shell commands show their output.
- Each editor thread maps to a real Atomic session. Threads appear in your editor's history and in `atomic --resume`, keep their title, and survive an adapter restart. Deleting a thread deletes its Atomic session.
- The editor's model and thinking pickers show the options available in your Atomic setup. The context meter shows how full the conversation window is.
- Your Atomic prompt templates, skills (`/skill:name`), and extension commands appear in the slash menu.
- When Atomic asks you to choose an option, confirm an action, or type an answer, the editor shows a form. Multi-question prompts appear together in one form, including multi-select questions.
- External tool servers (MCP servers) configured in your editor are forwarded to that thread's Atomic session, with tools named `mcp__<server>__<tool>`. Local command servers and HTTP servers work; legacy SSE servers are skipped. `atomic-acp` never edits your Atomic MCP config file, and any server with the same name in your Atomic config takes priority.
- If Atomic exits unexpectedly in the middle of a reply, the message reports why it failed. Your next message restarts Atomic on the same session.
- If a reply fails, for example on a provider rate limit longer than Atomic will wait, the message fails with Atomic's own error text: its first line, up to 500 characters, with anything that looks like a key, token, password, private key or URL credential replaced by `[redacted]`. That redaction can't know every shape a credential takes, so treat the text as private to the machine: show it, but don't send it elsewhere. The error's `data` tells the failure apart without its words, with whatever Atomic recorded of it: `retryAfterMs`, the wait the provider asked for in milliseconds; `status`, the provider's HTTP status; and `provider` and `model`, when they are plain names. A reply Atomic stopped on its own fails the same way, with its reason.
- A reply the model refused ends with the `refusal` stop reason, and one cut off at the model's output limit with `max_tokens`. A reply you cancel always ends as cancelled.

## Subagents and background work

Atomic can hand off larger tasks to [subagents](https://docs.bastani.ai/orchestration) and background shell commands. Your editor shows each one as a tool call.

- A reply finishes as soon as Atomic finishes its turn, even if subagents or background commands are still running. Atomic does not report background work over its background protocol, so `atomic-acp` cannot wait for it automatically. If you want the reply to stay open until a background task finishes, ask the agent to wait for it.
- When a background task finishes, Atomic handles its result in a new turn that streams into the thread automatically. A message you send while that turn is running joins it.
- Cancelling a reply stops the current turn and drops any messages queued behind it, just like pressing Esc in Atomic. Subagents and background commands keep running until you ask the agent to stop them.
- Switching to another thread, deleting a thread, or reopening a thread with different MCP servers stops its Atomic process. Any active reply ends as cancelled, and its subagents stop with the process.

## Slash commands

In addition to your Atomic prompts, skills, and extension commands, `atomic-acp` provides:

| Command                        | What it does                                           |
| ------------------------------ | ------------------------------------------------------ |
| `/compact [instructions]`      | Summarize older messages to free up context space      |
| `/autocompact on\|off\|toggle` | Turn automatic compaction on or off                    |
| `/session`                     | Show the session ID, token counts, messages, and cost  |
| `/name <name>`                 | Rename the session                                     |
| `/export`                      | Save the session as an HTML file in the project folder |
| `/steering`, `/follow-up`      | View or change how queued messages are delivered       |
| `/changelog`                   | Show the changelog for your installed version of Atomic |

Use your editor's pickers instead of `/model` and `/thinking`. Start a new thread instead of `/clear`.

## Configuration

Set any of these environment variables inside the `env` block of your editor's agent server entry:

| Variable                             | Default  | What it does                                                                |
| ------------------------------------ | -------- | --------------------------------------------------------------------------- |
| `ATOMIC_ACP_ATOMIC_COMMAND`          | `atomic` | Command name or full path of the Atomic executable                          |
| `ATOMIC_ACP_ATOMIC_ARGS`             | unset    | JSON array of extra flags passed to every Atomic process                    |
| `ATOMIC_ACP_HEADLESS`                | unset    | Set to `1` for automated runs where nobody is present to answer questions   |
| `ATOMIC_ACP_ENABLE_EMBEDDED_CONTEXT` | unset    | Set to `true` to let the editor attach full file contents inside prompts    |
| `ATOMIC_ACP_DIR`                     | unset    | Folder for the adapter's own session map (see below)                        |

You can also pass extra Atomic flags after `--`, for example `"args": ["--", "--model", "openai/gpt-6.1-sol"]`. The adapter rejects flags that it controls itself, such as `--mode` and session flags.

All other settings, including logins, models, skills, extensions, and session storage, come from your normal Atomic configuration.

### The adapter's own state

`atomic-acp` stores one file of its own, `session-map.json`, which records which project folder each thread belongs to so threads can be listed and reopened. By default it lives in `~/.atomic/atomic-acp`, or in `ATOMIC_ACP_DIR` when set. The folder is created on first use and is readable only by your user account.

Set `ATOMIC_ACP_DIR` when Atomic runs inside a sandbox with its own private agent folder (`ATOMIC_CODING_AGENT_DIR`) and your home `~/.atomic` folder is read-only. Without it, starting a thread fails because `session-map.json` cannot be written. Keep using the same `ATOMIC_ACP_DIR` across restarts so saved threads can still be reopened.

### Automated runs without a user

When `ATOMIC_ACP_HEADLESS=1` is set, prompts that ask for human input return immediately instead of waiting. Question tools tell the model that no person is available, and interactive dialogs are cancelled.

## Limitations

- Interactive question forms require an editor that supports ACP form prompts. In editors without form support, `ask_user_question` cannot be answered.
- Atomic reads files, edits files, and runs commands directly on the machine rather than going through your editor's file or terminal APIs.
- Messages sent while Atomic is busy wait in a queue and run one at a time.
- Zed is the tested editor. Other ACP-compatible editors should work, though some updates may display differently.

## Development

```bash
npm install
npm run dev     # run from source
npm test
npm run lint
npm run build
```

`src/acp/` handles the editor-facing ACP protocol, and `src/atomic-rpc/` manages the Atomic child process. The `npm run smoke:*` scripts talk to a live, signed-in Atomic and spend model tokens, so `npm test` does not run them.

## Releasing

1. Open a pull request that updates `version` in `package.json` and whose final commit title is `Release X.Y.Z` (or `Release X.Y.Z-alpha.N` for a prerelease).
2. Merge it with a squash or rebase merge. A standard merge commit is titled `Merge pull request ...` and does not trigger a release. For a squash merge, set the commit title to `Release X.Y.Z` (GitHub's ` (#N)` suffix is accepted).
3. The [tag-release workflow](.github/workflows/tag-release.yml) tags the commit and starts the [publish workflow](.github/workflows/publish.yml), which verifies the tag, runs the test suite, and publishes to npm with [trusted publishing](https://docs.npmjs.com/trusted-publishers). Stable versions publish under the `latest` tag and alphas under `next`.

If a publish run fails after the tag is created, re-run it from `main`:

```bash
gh workflow run publish.yml --ref main -f tag=X.Y.Z
```

## Credits

- [pi-acp](https://github.com/svkozak/pi-acp) by Sergii Kozak
- [Pi](https://pi.dev)

## License

[MIT](LICENSE)
