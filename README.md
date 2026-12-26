# opencode-reviewer

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

An [OpenCode](https://opencode.ai) plugin that adds a blocking `review` tool: it reviews the work done in a session with a model of your choice on **any OpenAI-compatible inference server** — vLLM, llama.cpp server, Ollama's OpenAI endpoint, LM Studio, or your own.

## Why it exists

Servers that swap the loaded model per request (e.g. llama.cpp-style single-GPU servers) thrash under concurrent cross-model calls: a request for a different model unloads the one that is running. A naive cross-model review (e.g. launching a reviewer subagent) hits exactly that path. This plugin serializes safely:

- combines a live event-fed busy-session registry with paginated session listings, so missed events and sessions that went busy before plugin load are checked
- waits out all other sessions (up to 2 minutes) before starting, so the model switch (main → reviewer → main) is safe across **all** sessions
- the review is the only cross-model operation allowed; reviewers are never launched through the subagent tool

On servers that serve multiple models **concurrently** (vLLM, Ollama, LM Studio) there is no model swapping to protect against — set `waitForIdleMs` to `0` to skip the busy wait entirely and start the review immediately.

## What it does

- registers a `review` tool with `model` (required), `focus`, and `effort` parameters
- resolves model names against the live server list + the OpenCode catalog (fuzzy match; wire ids like `Alpha-7B-Instruct` map to catalog ids like `alpha-7b`)
- builds a work digest from the session history (changed files, subagent work, location map) so the reviewer knows exactly what was done — an empty digest means the review is NOT started (no blind directory scan)
- attributes literal inline interpreter writes and warns about mutating shell forms whose paths cannot be determined
- denies secret paths for `read`, `grep`, and `glob`; `.env.example` remains allowed as a harmless template
- forces reasoning effort `high` on the reviewer session only (via the context hook), leaving the main session untouched
- ships the `/review` slash command (`commands/review.md`) and the reviewer agent definition (`agents/reviewer.md`)

## Concurrency and limitations

- **Reviews are serialized.** Concurrent `review` calls are queued by a plugin-level lock: the second waits for the first to reach a terminal state before it starts. Two reviews never load the reviewer model at the same time, and each queued review gets a full `timeoutMs` budget of its own.
- **Interference aborts the review.** The pre-review busy gate is a point-in-time check: another session can start work right after it passed. While a review is active, every status poll scans all listed sessions (with registry fallback for entries missing from a listing); if a NON-reviewer session became busy mid-review and the gate is enabled (`waitForIdleMs > 0`), the review fails closed — the reviewer session is interrupted and the tool tells you to retry when idle. On servers that serve multiple models concurrently (`waitForIdleMs <= 0`) no interference abort happens.
- **Residual limitation.** The plugin API cannot gate or delay OTHER sessions' requests: hooks can observe or transform prompts, but blocking an unrelated session indefinitely would hang it without explanation, and the prompt hook does not carry the target model, so the plugin cannot even tell whether the request would hit the review server. Ordinary work started in another session after the gate passed therefore cannot be prevented — it can only be detected, and the review then aborts fail-closed. The pre-review gate minimizes the window; the detection is also conservative (any busy non-reviewer session triggers the abort, even if its request might target a different server).
- **The whole review is bounded by one deadline.** `timeoutMs` applies to the ENTIRE review through a single abort controller: model fetch, catalog/digest initialization, busy gate, session create, prompt, wait loop, and findings read. Session and server RPCs that accept no signal are enforced via abort races and post-stage checks; sleeps clean up their timers on abort, and the cleanup interrupt is bounded separately so it can never hang the review.

## Install

1. Clone into the OpenCode plugins directory and install dependencies:

   ```sh
   git clone https://github.com/CodeMody/opencode-reviewer ~/.config/opencode/plugins/opencode-reviewer
   cd ~/.config/opencode/plugins/opencode-reviewer
   npm install
   ```

2. Copy the slash command:

   ```sh
   mkdir -p ~/.config/opencode/commands
   cp commands/review.md ~/.config/opencode/commands/
   ```

3. Copy the reviewer agent (the `review` tool creates reviewer child sessions with this agent):

   ```sh
   mkdir -p ~/.config/opencode/agents
   cp agents/reviewer.md ~/.config/opencode/agents/
   ```

   If the configured agent is missing when a review runs, the tool fails with a clear error pointing here. Use the `reviewerAgent` plugin option to run reviews under a different agent id.

4. Register the plugin in `~/.config/opencode/opencode.json`:

   ```json
   {
     "plugins": [
       {
         "package": "~/.config/opencode/plugins/opencode-reviewer",
         "options": {
           "baseURL": "http://127.0.0.1:8080",
           "providerID": "local"
         }
       }
     ]
   }
   ```

   `providerID` is optional — see the configuration table below.

5. If your server requires authentication, configure the key: the `apiKey` plugin option (e.g. `"apiKey": "{env:YOUR_KEY_VAR}"` in the options above) or `OPENCODE_REVIEWER_API_KEY` in the environment. When neither is set the plugin sends no `Authorization` header — no key is needed for open servers.

You also need an OpenAI-compatible provider configured in `opencode.json`, pointing at `<baseURL>/v1`, with the models you want to review with registered under it:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "local": {
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": {
        "baseURL": "http://127.0.0.1:8080/v1"
      },
      "models": {
        "Alpha-7B-Instruct": { "name": "Alpha 7B Instruct" },
        "Beta-13B-Chat": { "name": "Beta 13B Chat" }
      }
    }
  }
}
```

The provider key (`local` above) must match the plugin's `providerID` option when you set it. Add `"apiKey": "{env:OPENCODE_REVIEWER_API_KEY}"` to the provider's `settings` only when the server requires auth; it can be omitted otherwise.

## Configuration

Plugin options (inside the `plugins` entry in `opencode.json`):

| Option               | Default                                              | Description                                                                       |
| -------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| `baseURL`            | `http://127.0.0.1:8080` / `$OPENCODE_REVIEWER_BASE_URL` | inference server base URL                                            |
| `providerID`         | (unset)                                              | OpenCode provider id; when unset, resolved from the catalog by wire-id match      |
| `timeoutMs`          | `1800000` (30 min)                                   | Overall deadline for the ENTIRE review (model fetch → digest → gate → create → prompt → wait → findings) |
| `waitForIdleMs`      | `120000` (2 min)                                     | Max wait for other sessions to go idle; `<= 0` skips the busy wait entirely       |
| `pollIntervalMs`     | `2000`                                               | Busy-session polling interval                                                    |
| `reviewPollIntervalMs` | `500`                                              | Reviewer status polling interval                                                 |
| `reviewerAgent`      | `reviewer`                                           | Agent used for reviewer child sessions; must be registered in `~/.config/opencode/agents/` (copy `agents/reviewer.md`) |
| `apiKey`             | (unset)                                              | Bearer token for the server's `/v1/models` query; falls back to `$OPENCODE_REVIEWER_API_KEY` |

## Usage

```
/review <model-name> [focus]
```

Examples:

```
/review alpha
/review beta-13b security
```

The first token is fuzzy-matched against the server's model list; the remaining tokens are passed as the review focus. The tool blocks until the review finishes and returns structured findings.

## Requirements

- OpenCode 2.6.x (verified against `@opencode/plugin` 2.6.7)
- a running OpenAI-compatible inference server (set `OPENCODE_REVIEWER_API_KEY` only if it requires authentication)
- Node ≥ 22.6 to run the tests (native TypeScript type stripping)

## Development

```sh
npm test   # node --test tests/*.test.ts
```

The pure logic (model matching, effort resolution, digest helpers, busy-guard predicates, `fetchModels`) lives in `logic.ts` and is unit-testable without the OpenCode runtime; `index.ts` keeps the ctx/session wiring.

## Repository layout

```
opencode-reviewer/
├── LICENSE               # MITNC-1.1 license text (MIT + No Capture)
├── index.ts              # plugin entry: ctx/session wiring, review tool
├── logic.ts              # pure, testable logic (no @opencode/plugin imports)
├── agents/
│   └── reviewer.md       # reviewer agent definition (copy to ~/.config/opencode/agents/)
├── commands/
│   └── review.md         # /review slash command
└── tests/                # node --test suites (unit + integration.test.ts wiring harness)
```

## License

This project is licensed under the **MIT + No Capture License (MITNC-1.1)** —
see [LICENSE](LICENSE). MITNC-1.1 is a **source-available** license, not the
standard MIT license and not OSI-approved open source: it grants MIT-style
rights to use, copy, modify, merge, publish, distribute, sublicense, and sell,
while reserving all text-and-data-mining rights against certain AI labs.
Upstream: [the-shop/mitnc](https://github.com/the-shop/mitnc).
