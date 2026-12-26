# opencode-reviewer

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

An [OpenCode](https://opencode.ai) plugin that adds a blocking `review` tool: it reviews the work done in a session with a model of your choice on **any OpenAI-compatible inference server** — vLLM, llama.cpp server, Ollama's OpenAI endpoint, LM Studio, or your own.

## Why it exists

Servers that swap the loaded model per request (e.g. llama.cpp-style single-GPU servers) thrash under concurrent cross-model calls: a request for a different model unloads the one that is running. A naive cross-model review (e.g. launching a reviewer subagent) hits exactly that path. This plugin serializes safely:

- keeps a live busy-session registry fed by OpenCode's event stream
- waits out all other sessions (up to 2 minutes) before starting, so the model switch (main → reviewer → main) is safe across **all** sessions
- the review is the only cross-model operation allowed; reviewers are never launched through the subagent tool

On servers that serve multiple models **concurrently** (vLLM, Ollama, LM Studio) there is no model swapping to protect against — set `waitForIdleMs` to `0` to skip the busy wait entirely and start the review immediately.

## What it does

- registers a `review` tool with `model` (required), `focus`, and `effort` parameters
- resolves model names against the live server list + the OpenCode catalog (fuzzy match; wire ids like `Alpha-7B-Instruct` map to catalog ids like `alpha-7b`)
- builds a work digest from the session history (changed files, subagent work, location map) so the reviewer knows exactly what was done — an empty digest means the review is NOT started (no blind directory scan)
- forces reasoning effort `high` on the reviewer session only (via the context hook), leaving the main session untouched
- ships the `/review` slash command (`commands/review.md`)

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

3. Register the plugin in `~/.config/opencode/opencode.json`:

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

4. If your server requires authentication, set `OPENCODE_REVIEWER_API_KEY` in the environment. When it is unset the plugin sends no `Authorization` header — no key is needed for open servers.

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
| `timeoutMs`          | `1800000` (30 min)                                   | Backstop timeout for a review                                                    |
| `waitForIdleMs`      | `120000` (2 min)                                     | Max wait for other sessions to go idle; `<= 0` skips the busy wait entirely       |
| `pollIntervalMs`     | `2000`                                               | Busy-registry polling interval                                                   |
| `reviewPollIntervalMs` | `500`                                              | Reviewer status polling interval                                                 |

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
├── LICENSE         # MITNC-1.1 license text (MIT + No Capture)
├── index.ts          # plugin entry: ctx/session wiring, review tool
├── logic.ts          # pure, testable logic (no @opencode/plugin imports)
├── commands/
│   └── review.md     # /review slash command
└── tests/            # node --test suites
```

## License

This project is licensed under the **MIT + No Capture License (MITNC-1.1)** —
see [LICENSE](LICENSE). MITNC-1.1 is a **source-available** license, not the
standard MIT license and not OSI-approved open source: it grants MIT-style
rights to use, copy, modify, merge, publish, distribute, sublicense, and sell,
while reserving all text-and-data-mining rights against certain AI labs.
Upstream: [the-shop/mitnc](https://github.com/the-shop/mitnc).
