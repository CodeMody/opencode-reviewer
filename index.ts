import { Plugin } from "@opencode/plugin"
import {
  type ServerModel,
  type CatalogModel,
  type DigestSessionApi,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  WAIT_FOR_IDLE_MS,
  POLL_INTERVAL_MS,
  DEFAULT_REVIEW_EFFORT,
  resolveReviewEffort,
  serverEffortList,
  catalogEffortList,
  fetchModels,
  buildCandidates,
  matchCandidates,
  describeCandidate,
  extractLastAssistantText,
  buildWorkDigest,
  buildReviewTask,
  isBusyInfo,
  isReviewChild,
  applyBusyEvent,
  reviewSessionParams,
  sleep,
} from "./logic.ts"

// ---------------------------------------------------------------------------
// opencode-reviewer: blocking `review` tool for any OpenAI-compatible inference
// server.
//
// Pure/testable logic (model matching, effort resolution, digest helpers,
// busy-guard predicates, fetchModels, permissions) lives in the sibling
// logic.ts module and is imported from here; this file keeps the ctx/session
// wiring (event loop, catalog fetch, work digest, review tool execute).
//
// Servers that swap the loaded model per request (e.g. llama.cpp-style
// single-GPU servers) thrash under concurrent cross-model requests. Blocking
// the calling session is NOT enough to serialize: other OpenCode sessions can
// issue requests while the reviewer model is loaded. The plugin therefore
// keeps a live busy-session registry (fed by the event stream) and the review
// tool waits it out — up to ~2 minutes — before starting, so the model switch
// (main model -> reviewer model -> main model) is safe across ALL sessions.
// Set waitForIdleMs <= 0 to skip the gate on servers that serve multiple
// models concurrently.
//
// API verified against @opencode/plugin 2.6.x (promise API):
//   - session.create accepts agent/model/permissions/location directly
//   - session.prompt resolves on ACCEPTANCE; session.wait returns at once when
//     idle -> loop on session.get().outcome until a terminal state
//   - assistant messages: { type: "assistant", content: [{ type: "text", ... }] }
//   - context hook: options.reasoningEffort is a provider option key
//   - IMPORTANT: session model refs use the OpenCode CATALOG id (e.g.
//     "alpha-7b"), not the server wire id ("Alpha-7B-Instruct").
//     The wire id is resolved to the catalog id via ctx.model.list() (Model.Info
//     carries both `id` and `modelID`).
// ---------------------------------------------------------------------------

interface PluginOptions {
  baseURL?: string
  providerID?: string
  timeoutMs?: number
  /** Testable/operator-tunable busy-wait bound; defaults to WAIT_FOR_IDLE_MS. */
  waitForIdleMs?: number
  /** Busy-registry polling interval; defaults to POLL_INTERVAL_MS. */
  pollIntervalMs?: number
  /** Reviewer status polling interval; defaults to 500ms. */
  reviewPollIntervalMs?: number
}

async function fetchCatalog(ctx: any, providerID?: string): Promise<CatalogModel[]> {
  try {
    const res = await ctx.model.list()
    const arr: CatalogModel[] = Array.isArray(res) ? res : ((res as any)?.data ?? [])
    // With a providerID option, keep only that provider's entries; without one,
    // the full catalog is returned so the provider can be resolved by match.
    return providerID ? arr.filter((m) => m?.providerID === providerID) : arr
  } catch {
    return []
  }
}

// The plugin SessionDomain intentionally exposes only context(), not the full
// experimental export/diff API. Use the same authenticated local client as the
// OpenCode CLI for those read-only records. Real plugin contexts always have
// app/location; the guard keeps lightweight mocked contexts offline.
//
// OpenCode's plugin loader cannot statically resolve @opencode/client from a
// local plugin, even though Node can. Load the client lazily so the plugin
// module itself remains loadable; the catch still provides the context-only
// fallback for hosts where the client is unavailable.
export async function createDigestSessionApi(ctx: any): Promise<DigestSessionApi> {
  const api: DigestSessionApi = {
    context: (arg) => ctx.session.context(arg),
    list: (arg) => ctx.session.list(arg),
    get: ctx.session.get ? (arg) => ctx.session.get(arg) : undefined,
  }
  if (typeof ctx.session.export === "function") api.export = (arg) => ctx.session.export(arg)
  if (typeof ctx.session.diff === "function") api.diff = (arg) => ctx.session.diff(arg)
  if (!ctx.app?.version || !ctx.location?.directory || (api.export && api.diff)) return api

  try {
    const [{ OpenCode }, { Service: OpenCodeService }] = await Promise.all([
      import("@opencode/client/promise"),
      import("@opencode/client/service"),
    ])
    const endpoint = await OpenCodeService.discover()
    if (!endpoint) return api
    const client = OpenCode.make({
      baseUrl: endpoint.url,
      headers: OpenCodeService.headers(endpoint),
    })
    api.export = (arg) => client.experimental.session.export(arg)
    api.diff = (arg) => client.session.diff(arg)
  } catch {
    // Context remains a best-effort fallback for remote/standalone hosts.
  }
  return api
}

// --- Session work digest ----------------------------------------------------
// The pure digest pipeline (changed-file collection and best-effort subagent
// traversal) lives in logic.ts; the review tool below binds it to the live
// ctx.session API. The reviewer prompt uses the originating session ID, the
// complete per-session work/location map, and the complete file list. An EMPTY
// digest means no session work was detected — the review is then NOT started
// (no blind directory-scan fallback).

export default Plugin.define({
  id: "opencode-reviewer",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as PluginOptions
    const baseURL = options.baseURL ?? process.env.OPENCODE_REVIEWER_BASE_URL ?? DEFAULT_BASE_URL
    const providerID = options.providerID
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const waitForIdleMs = options.waitForIdleMs ?? WAIT_FOR_IDLE_MS
    const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS
    const reviewPollIntervalMs = options.reviewPollIntervalMs ?? 500

    // Reviewer child sessions and their reasoning effort (sessionID -> effort).
    const reviewSessions = new Map<string, string>()

    // Live registry of sessions with a request in flight. Blocking the caller
    // is not enough: OTHER sessions can issue requests while the reviewer model
    // is loaded, and servers that swap the loaded model per request thrash under
    // concurrent cross-model requests. The event stream feeds this registry; the
    // review tool waits it out before starting. Entries are verified against
    // session state when used, so a missed terminal event cannot block reviews
    // forever.
    const busySessions = new Set<string>()
    const eventAbort = new AbortController()
    void (async () => {
      while (!eventAbort.signal.aborted) {
        try {
          for await (const ev of ctx.event.subscribe({
            types: [
              "session.execution.started",
              "session.execution.succeeded",
              "session.execution.failed",
              "session.execution.interrupted",
              "session.status",
              "session.idle",
            ],
            signal: eventAbort.signal,
          })) {
            const data = (ev as { data?: { sessionID?: string; status?: { type?: string } } }).data
            applyBusyEvent(busySessions, ev.type, data?.sessionID, data?.status?.type)
          }
        } catch {
          // stream dropped; reconnect below (collectBusy() verifies entries)
        }
        if (eventAbort.signal.aborted) break
        await sleep(1000)
      }
    })()

    // Force the review effort (default: "high") on reviewer sessions only.
    // With the providerID option the hook is scoped to that provider; without
    // one it registers unscoped (applies to every provider) — safe because the
    // body only touches sessions in the reviewSessions map.
    const contextHookOptions = providerID ? { providerID } : undefined
    await ctx.session.hook(
      "context",
      (event) => {
        const effort = reviewSessions.get(event.sessionID)
        if (effort) event.options.reasoningEffort = effort
      },
      contextHookOptions,
    )

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "review",
        description:
          "Run a blocking code review of the current project with a model chosen by name. " +
          "The call blocks until the review finishes and returns structured findings. " +
          "Reviews are the only cross-model operation allowed on the review server; " +
          "never launch a reviewer through the subagent tool.",
        input: {
          type: "object",
          properties: {
            model: {
              type: "string",
              description:
                "Model name to review with (fuzzy-matched against the server's model list, " +
                "e.g. 'alpha' or 'Alpha-7B-Instruct')",
            },
            focus: {
              type: "string",
              description: "Optional review focus. Empty string = review the whole project.",
            },
            effort: {
              type: "string",
              description:
                "Optional explicit reasoning effort override (e.g. 'xhigh'). Reviews default to 'high' " +
                "effort regardless of the model; pass this to override that, or when no effort can be " +
                "determined automatically (server reports no supported_efforts and the catalog entry " +
                "has no reasoningEffort setting).",
            },
          },
          required: ["model"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const { model: modelName, focus, effort: requestedEffort } =
            input as { model: string; focus?: string; effort?: string }
          const signal = context.signal
          if (signal.aborted) return { content: "Review aborted before starting." }

          await context.progress({ status: `resolving model "${modelName}" on the server` })

          // 1. Resolve the model against the live server list + OpenCode catalog.
          let serverModels: ServerModel[]
          try {
            serverModels = await fetchModels(baseURL, signal)
          } catch (err) {
            return {
              content: `Could not query the server at ${baseURL}: ${(err as Error).message}. ` +
                `Is the server running and reachable? (An Authorization header is sent only when ` +
                `OPENCODE_REVIEWER_API_KEY is set; no key is needed for open servers.)`,
            }
          }
          if (serverModels.length === 0) {
            return { content: `The server at ${baseURL} returned no models.` }
          }
          const catalog = await fetchCatalog(ctx, providerID)
          const candidates = buildCandidates(serverModels, catalog)
          const matches = matchCandidates(candidates, modelName)
          if (matches.length === 0) {
            const available = candidates.map(describeCandidate).join("; ")
            return { content: `No model matches "${modelName}". Available: ${available}` }
          }
          if (matches.length > 1) {
            // Ambiguous: never pick silently (e.g. "alpha" matches both the
            // base model and the -Ablate variant). List them and ask again.
            const list = matches.map(describeCandidate).join("; ")
            return {
              content: `"${modelName}" is ambiguous — more than one model matches: ${list}. ` +
                `Call review again with the exact model name.`,
            }
          }
          const match = matches[0]
          // Resolved provider: the matched catalog entry's provider wins; fall
          // back to the providerID option. Undefined -> cannot address the model.
          const resolvedProvider = match.providerID ?? providerID
          if (!match.catalogId || !resolvedProvider) {
            if (providerID && !match.catalogId) {
              // (a) The providerID option is set, but the model is missing from
              // that provider's catalog: keep the actionable per-provider message.
              const configured = candidates
                .filter((c) => c.catalogId)
                .map((c) => `${c.catalogId} -> ${c.server.id}`)
                .join("; ")
              return {
                content: `Server model "${match.server.id}" has no OpenCode catalog entry under provider ` +
                  `"${providerID}". Configured entries: ${configured || "(none)"}. ` +
                  `Add it to providers.${providerID}.models in opencode.json first.`,
              }
            }
            // (b) No provider resolvable: the model matched, but we cannot tell
            // which OpenCode provider serves it.
            return {
              content: `Model "${match.server.id}" resolved, but its OpenCode provider could not be ` +
                `determined. Set "providerID" in the plugin options in opencode.json, or register the ` +
                `model under a provider (providers.<id>.models) so it can be resolved.`,
            }
          }

          // 2. Resolve the reasoning effort. Order: explicit input wins; then
          // DEFAULT_REVIEW_EFFORT ("high") regardless of the selected model —
          // the closest supported effort when the model cannot provide it;
          // the catalog entry's reasoningEffort settings only when the server
          // reports no supported_efforts; otherwise fail closed — never review
          // at an effort the caller did not choose silently.
          const catalogEntry = catalog.find((m) => m.id === match.catalogId)
          const knownEfforts = [...new Set([...serverEffortList(match.server), ...catalogEffortList(catalogEntry)])]
          let effort: string | undefined
          let effortNote = ""
          const explicit = typeof requestedEffort === "string" ? requestedEffort.trim() : ""
          if (explicit) {
            if (knownEfforts.length > 0 && !knownEfforts.includes(explicit)) {
              return {
                content: `Effort "${explicit}" is not supported by ${match.server.id}. ` +
                  `Known efforts: ${knownEfforts.join(", ")}.`,
              }
            }
            effort = explicit
          } else {
            effort = resolveReviewEffort(match.server, catalogEntry)
            if (!effort) {
              return {
                content: `Cannot determine a reasoning effort for ${match.server.id}: the server ` +
                  `reports no reasoning.supported_efforts and the catalog entry "${match.catalogId}" has no ` +
                  `reasoningEffort setting or capabilities.reasoning.effort. Retry with an explicit effort ` +
                  `(the review tool's "effort" parameter, e.g. "${DEFAULT_REVIEW_EFFORT}"), or configure one ` +
                  `on the catalog entry.`,
              }
            }
            if (effort !== DEFAULT_REVIEW_EFFORT) {
              effortNote = ` — "${DEFAULT_REVIEW_EFFORT}" not supported by this model, closest used`
            }
          }
          await context.progress({
            status: `reviewing with ${match.server.id} as ${match.catalogId} (effort: ${effort}${effortNote})`,
          })

          // 3. Build a work digest from the caller session (and its subagent
          // children) so the reviewer reviews THIS SESSION'S WORK. An empty
          // digest means no session work was detected — do NOT start a review
          // (a blind directory scan would violate the session-only scope).
          const digestSessionApi = await createDigestSessionApi(ctx)
          const digest = await buildWorkDigest(digestSessionApi, context.sessionID)
          const hasShellWarnings = (digest.sessions ?? []).some((session) => (session.shellWarnings ?? 0) > 0)
          if (digest.requests.length === 0 && digest.tasks.length === 0 && digest.files.length === 0 && !hasShellWarnings) {
            return {
              content: `No session work detected: this session has no user requests, no subagent tasks, ` +
                `and no recorded file changes, so there is nothing scoped to review. Reviews cover the ` +
                `requesting session's work, not a blind directory scan. Ask the user what should be ` +
                `reviewed, then call review again.`,
            }
          }
          // The prompt is intentionally built from the originating session ID,
          // per-session work/location attribution, and the complete file list.
          // In particular, do not add digest.requests or digest.tasks: they
          // contain follow-up history and subagent spawn prompts, not review scope.
          const task = buildReviewTask(context.sessionID, digest, focus)

          // 4. Serialize against other work: servers that swap the loaded model
          // per request (e.g. llama.cpp-style single-GPU servers) thrash under
          // concurrent cross-model requests, so no OTHER session may have a
          // request in flight while the reviewer loads. The caller is excluded
          // (it is busy by definition — it is running this tool); review
          // children ("Review:" title / "reviewer" agent) are not work.
          // waitForIdleMs <= 0 disables this gate entirely, for servers that
          // serve multiple models concurrently.
          const collectBusy = async (): Promise<string[]> => {
            const busy = new Set<string>()
            try {
              const page = (await ctx.session.list({ parentID: context.sessionID, limit: 50 })) as any
              for (const child of page?.data ?? []) {
                if (!child?.id || child.id === context.sessionID) continue
                if (isReviewChild(child)) continue
                if (busySessions.has(child.id) || isBusyInfo(child)) busy.add(child.id)
              }
            } catch {
              // best-effort
            }
            for (const id of [...busySessions]) {
              if (id === context.sessionID) continue
              // Verify liveness: a missed terminal event would block forever.
              try {
                const info = (await ctx.session.get({ sessionID: id })) as Record<string, any>
                if (isBusyInfo(info)) busy.add(id)
                else busySessions.delete(id)
              } catch {
                busySessions.delete(id) // session gone
              }
            }
            return [...busy]
          }
          // Gate disabled when waitForIdleMs <= 0 (multi-model servers): skip
          // the busy check entirely so the review proceeds regardless.
          let busy = waitForIdleMs > 0 ? await collectBusy() : []
          if (busy.length > 0) {
            await context.progress({
              status: `server busy (${busy.length} session(s) in flight: ${busy.join(", ")}); ` +
                `waiting up to ${Math.round(waitForIdleMs / 1000)}s`,
            })
            const idleDeadline = Date.now() + waitForIdleMs
            while (busy.length > 0 && Date.now() < idleDeadline && !signal.aborted) {
              await sleep(pollIntervalMs)
              busy = await collectBusy()
            }
            if (signal.aborted) {
              return { content: "Review aborted while waiting for the server to become idle." }
            }
            if (busy.length > 0) {
              return {
                content: `The server is busy: session(s) ${busy.join(", ")} still have requests in ` +
                  `flight. On servers that swap the loaded model per request, loading the reviewer now ` +
                  `would unload them. Waited ${Math.round(waitForIdleMs / 1000)}s — retry the review ` +
                  `when idle.`,
              }
            }
          }

          if (signal.aborted) return { content: "Review aborted before creating a reviewer session." }

          // 5. Create the reviewer as a LINKED child session (parentID): it then
          // shows up as subagent-style activity, inherits the caller's project
          // location, and reports its final reply back to the parent natively.
          let sessionID: string | undefined
          try {
            const child = (await ctx.session.create(
              reviewSessionParams(match.server.id, match.catalogId, resolvedProvider, context.sessionID),
            )) as Record<string, any>
            sessionID = child.id ?? child.sessionID
          } catch {
            // Fallback: retry with the SAME explicit model + agent + read-only
            // permissions (transient failure). Never inherit the caller's
            // model/agent — on a single-model server that would silently review
            // with the wrong model. Fail closed instead.
            try {
              const child = (await ctx.session.create(
                reviewSessionParams(match.server.id, match.catalogId, resolvedProvider, context.sessionID),
              )) as Record<string, any>
              sessionID = child.id ?? child.sessionID
            } catch (err) {
              return { content: `Could not create review session: ${(err as Error).message}` }
            }
          }
          if (!sessionID) return { content: "Failed to create review session (no id returned)." }
          reviewSessions.set(sessionID, effort)

          let abortListener: (() => void) | undefined
          try {
            const abortPromise = new Promise<never>((_, reject) => {
              abortListener = () => reject(new Error("aborted"))
              if (signal.aborted) abortListener()
              else signal.addEventListener("abort", abortListener, { once: true })
            })
            // Mark rejections as handled even when the promise is not being
            // raced during a session API call; the race still observes them.
            abortPromise.catch(() => {})
            await Promise.race([ctx.session.prompt({ sessionID, text: task, delivery: "queue" }), abortPromise])

            // 6. Block until a terminal state. wait() returns at once when idle,
            // so loop on get().outcome; the short sleep covers the gap between
            // prompt acceptance and agent start. The busy wait above serialized
            // this review against every other session, so the model switch to
            // the reviewer model is safe. Each poll gets its own timeout timer,
            // cleared on settlement so a successful review leaves no timer behind.
            const deadline = Date.now() + timeoutMs
            const timeoutError = () => new Error(`review timed out after ${Math.round(timeoutMs / 60000)} minutes`)
            let info = (await ctx.session.get({ sessionID })) as Record<string, any>
            if (signal.aborted) throw new Error("aborted")
            while (!info.outcome) {
              if (signal.aborted) throw new Error("aborted")
              const remaining = deadline - Date.now()
              if (remaining <= 0) throw timeoutError()
              let timer: ReturnType<typeof setTimeout> | undefined
              const timeoutPromise = new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(timeoutError()), remaining)
              })
              timeoutPromise.catch(() => {})
              try {
                await Promise.race([ctx.session.wait({ sessionID }), abortPromise, timeoutPromise])
              } finally {
                if (timer) clearTimeout(timer)
              }
              info = (await ctx.session.get({ sessionID })) as Record<string, any>
              if (signal.aborted) throw new Error("aborted")
              if (!info.outcome) {
                const delay = Math.min(reviewPollIntervalMs, Math.max(0, deadline - Date.now()))
                await Promise.race([sleep(delay), abortPromise])
              }
            }
            if (!info.outcome) throw timeoutError()
            if (info.outcome !== "succeeded") {
              reviewSessions.delete(sessionID)
              // Surface the failure reason from the session's last idle message.
              let detail = ""
              try {
                const msgs = (await ctx.session.context({ sessionID })) as any[]
                for (let i = msgs.length - 1; i >= 0; i--) {
                  const m = msgs[i]
                  if (m?.type === "idle" && m.error?.message) { detail = ` ${m.error.type}: ${m.error.message}`; break }
                  if (m?.type === "assistant" && m.error?.message) { detail = ` ${m.error.type}: ${m.error.message}`; break }
                }
              } catch { /* ignore */ }
              return {
                content: `Review session ended with outcome "${info.outcome}".${detail} ` +
                  `Reviewer session ${sessionID} kept for inspection.`,
              }
            }

            // 7. Read findings from the last assistant message.
            const messages = await ctx.session.context({ sessionID })
            const findings = extractLastAssistantText(messages)
            reviewSessions.delete(sessionID)
            if (!findings) {
              return {
                content: `Review session ${sessionID} succeeded but produced no assistant text. ` +
                  `Inspect that session for details.`,
              }
            }

            // Keep the child session: it is the visible subagent-style record of
            // the review, and its final reply is reported to the parent natively.
            return {
              content: `Review by ${match.server.id} (opencode: ${match.catalogId}, effort: ${effort}${effortNote}), ` +
                `session ${sessionID} kept for inspection:\n\n${findings}`,
            }
          } catch (err) {
            reviewSessions.delete(sessionID)
            const aborted = signal.aborted
            await ctx.session.interrupt({ sessionID, resume: false }).catch(() => {})
            if (aborted) {
              return {
                content: `Review aborted. Reviewer session ${sessionID} interrupted; ` +
                  "the server model reloads on the next request.",
              }
            }
            return {
              content: `Review failed: ${(err as Error).message}. ` +
                `Reviewer session ${sessionID} was interrupted and kept for inspection.`,
            }
          } finally {
            if (abortListener) signal.removeEventListener("abort", abortListener)
          }
        },
      })
    })

    // Cleanup: stop the busy-registry event subscription.
    return () => {
      eventAbort.abort()
    }
  },
})
