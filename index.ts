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
// keeps a live busy-session registry (fed by the event stream) plus paginated
// session listings, and the review tool waits them out — up to ~2 minutes —
// before starting, so the model switch (main model -> reviewer model -> main
// model) is safe across ALL sessions.
// Set waitForIdleMs <= 0 to skip the gate on servers that serve multiple
// models concurrently.
//
// Concurrency model (see README "Concurrency and limitations"):
//   - REVIEWS are serialized by a plugin-level promise-chain lock: concurrent
//     review calls queue behind the in-flight one instead of overlapping, so
//     two reviews never load the reviewer model at the same time.
//   - The pre-review gate is a point-in-time check (check-then-act): while a
//     review is ACTIVE, each status poll also scans all listed sessions (with
//     registry fallback) for a NON-reviewer session that became busy mid-review.
//     With the gate enabled that is interference — its request could unload the
//     reviewer model — so
//     the review fails closed and aborts. The plugin API cannot gate or delay
//     OTHER sessions' requests, so ordinary work started after the gate passed
//     can only be detected, not prevented.
//   - One overall deadline (timeoutMs) bounds the ENTIRE review through a
//     single AbortController: model fetch, catalog/digest initialization, busy
//     gate, session create, prompt, wait loop, findings read, and a bounded
//     cleanup.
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
  /**
   * Bearer token for the server's /v1/models query when it requires auth.
   * Falls back to $OPENCODE_REVIEWER_API_KEY; unset + no env var = no
   * Authorization header (open servers).
   */
  apiKey?: string
  /**
   * Agent used for reviewer child sessions; defaults to "reviewer". The agent
   * must be registered (~/.config/opencode/agents/reviewer.md — copy it from
   * this repository; see the README "Install" steps). A missing agent surfaces
   * as a clear session-create error pointing at the README.
   */
  reviewerAgent?: string
}

// Bound for the cleanup interrupt RPC: the session APIs do not accept an
// AbortSignal, so a hung interrupt cannot be cancelled through the overall
// deadline — cap it instead so cleanup can never hang a review beyond this
// grace period.
const CLEANUP_BOUND_MS = 5000

// Race `promise` against a grace timer so a hung cleanup RPC cannot hang the
// review forever. The losing timer is always cleared; the promise's own
// rejections are handled by the caller.
async function withCleanupBound<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cleanup grace period exceeded")), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// Sleep used inside a review must not leave its timer behind when the overall
// deadline wins. The abort listener and timer are both removed on either path.
function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("aborted"))
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener("abort", onAbort)
      reject(new Error("aborted"))
    }
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal.addEventListener("abort", onAbort, { once: true })
  })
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
    const reviewerAgent = options.reviewerAgent ?? "reviewer"

    // Reviewer child sessions and their reasoning effort (sessionID -> effort).
    const reviewSessions = new Map<string, string>()

    // Concurrent-review lock: a plugin-level promise chain. Two review
    // executes never overlap — each review is appended to the chain and waits
    // for the previous one to settle (reach a terminal state) before any of
    // its own stages run. A previous review's rejection never blocks the
    // chain (the reject handler runs the next review too).
    let reviewQueue: Promise<unknown> = Promise.resolve()

    // Deliberately NO startup agent check: OpenCode registers custom agents
    // lazily per location, so ctx.agent.list() at plugin-setup time can miss a
    // perfectly valid reviewer agent — and throwing here kills the whole
    // plugin (observed in the wild: the agent exists and session.create with
    // it works, but the setup-time list is incomplete). The session-create
    // failure message below is the accurate, review-time safety net instead.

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

    // One review execution. Bounded end-to-end by the overall deadline: a
    // single AbortController + timer covers model fetch, catalog/digest
    // initialization, busy gate, session create, prompt, wait loop, and
    // findings read; the caller's signal is forwarded into the internal
    // controller, so either aborting aborts the review. The session APIs
    // (create/prompt/wait/get/context/list) do not accept an AbortSignal —
    // every review-path RPC is therefore raced against abortPromise. Cleanup
    // (interrupt) is the deliberate exception described below.
    // Cleanup (interrupt) is deliberately NOT gated by the deadline: it is the
    // recovery path that must run when the deadline fired — but it is bounded
    // (withCleanupBound) so a hung cleanup RPC cannot hang the review forever.
    async function runReview(
      input: { model: string; focus?: string; effort?: string },
      context: {
        sessionID: string
        signal: AbortSignal
        progress: (update: { status: string }) => Promise<void>
      },
    ): Promise<{ content: string }> {
      const { model: modelName, focus, effort: requestedEffort } = input
      const callerSignal = context.signal

      // Overall deadline (one AbortController for the WHOLE review). The timer
      // starts when the review actually begins — queued reviews get a full
      // budget of their own, not one eroded by the wait for the lock.
      const internal = new AbortController()
      let timedOut = false
      const deadlineTimer = setTimeout(() => {
        timedOut = true
        internal.abort()
      }, timeoutMs)
      const forwardCallerAbort = () => internal.abort()
      if (callerSignal.aborted) forwardCallerAbort()
      else callerSignal.addEventListener("abort", forwardCallerAbort, { once: true })
      const signal = internal.signal

      let abortListener: (() => void) | undefined
      const abortPromise = new Promise<never>((_, reject) => {
        abortListener = () => reject(new Error("aborted"))
        if (signal.aborted) abortListener()
        else signal.addEventListener("abort", abortListener, { once: true })
      })
      // Mark rejections as handled even when the promise is not being raced
      // during a stage; the races still observe them.
      abortPromise.catch(() => {})
      const raceWithAbort = <T>(promise: Promise<T> | T): Promise<T> =>
        Promise.race([Promise.resolve(promise), abortPromise])

      // Set when interference detection fails the review closed.
      let interferenceDetail: string | undefined
      let sessionID: string | undefined

      try {
        if (signal.aborted) return { content: "Review aborted before starting." }

        await raceWithAbort(context.progress({ status: `resolving model "${modelName}" on the server` }))

        // 1. Resolve the model against the live server list + OpenCode catalog.
        //    fetchModels accepts the combined signal: the deadline cancels the
        //    HTTP request itself.
        let serverModels: ServerModel[]
        try {
          serverModels = await raceWithAbort(fetchModels(baseURL, signal, options.apiKey))
        } catch (err) {
          if (signal.aborted) throw new Error("aborted") // deadline/caller abort, not a server failure
          return {
            content: `Could not query the server at ${baseURL}: ${(err as Error).message}. ` +
              `Is the server running and reachable? (An Authorization header is sent only when ` +
              `an API key is configured — the apiKey option or $OPENCODE_REVIEWER_API_KEY; no key ` +
              `is needed for open servers.)`,
          }
        }
        if (serverModels.length === 0) {
          return { content: `The server at ${baseURL} returned no models.` }
        }
        const catalog = await raceWithAbort(fetchCatalog(ctx, providerID))
        if (signal.aborted) throw new Error("aborted")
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
        // otherwise fail closed — never review at an effort the caller did not
        // choose silently. Validation is SERVER-FIRST: the server's
        // supported_efforts are authoritative when nonempty and the catalog
        // list is only the fallback (matching resolveReviewEffort) — stale
        // catalog metadata must not widen what an explicit effort may use.
        // The catalog entry is resolved by id AND the resolved provider:
        // duplicate ids across providers must not select another provider's
        // reasoning settings.
        const catalogEntry = catalog.find(
          (m) => m.id === match.catalogId && m.providerID === resolvedProvider,
        )
        const serverEfforts = serverEffortList(match.server)
        const knownEfforts = serverEfforts.length > 0 ? serverEfforts : catalogEffortList(catalogEntry)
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
        await raceWithAbort(context.progress({
          status: `reviewing with ${match.server.id} as ${match.catalogId} (effort: ${effort}${effortNote})`,
        }))

        // 3. Build a work digest from the caller session (and its subagent
        // children) so the reviewer reviews THIS SESSION'S WORK. An empty
        // digest means no session work was detected — do NOT start a review
        // (a blind directory scan would violate the session-only scope).
        // The digest makes session API calls (list/get/context/export/diff)
        // that accept no signal; race it against the deadline so a hung digest
        // cannot outlive the overall timeout. The stray calls cannot be
        // cancelled — the review aborts, they may still settle in the
        // background.
        const digestSessionApi = await raceWithAbort(createDigestSessionApi(ctx))
        const digest = await raceWithAbort(
          buildWorkDigest(digestSessionApi, context.sessionID, reviewerAgent),
        )
        if (signal.aborted) throw new Error("aborted")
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
        // children are not work. waitForIdleMs <= 0 disables this gate
        // entirely, for servers that serve multiple models concurrently.
        // List ALL sessions, not just the event-fed registry or the caller's
        // children. List summaries carry busy timestamps in OpenCode, so most
        // polls need only the list RPC(s); get() is reserved for registry
        // entries absent from the listing and summaries without usable time
        // metadata. Pagination keeps coverage reliable without an unbounded
        // per-session RPC storm.
        const listAllSessions = async (): Promise<any[]> => {
          const sessions: any[] = []
          const seenCursors = new Set<string>()
          let cursor: string | undefined
          while (true) {
            if (signal.aborted) throw new Error("aborted")
            const page = (await raceWithAbort(
              ctx.session.list(cursor === undefined ? { limit: 50 } : { cursor, limit: 50 }),
            )) as any
            const data = Array.isArray(page) ? page : page?.data ?? []
            if (Array.isArray(data)) sessions.push(...data)
            const next = page?.cursor?.next
            if (typeof next !== "string" || !next || seenCursors.has(next)) break
            seenCursors.add(next)
            cursor = next
          }
          return sessions
        }
        const scanBusySessions = async (): Promise<string[]> => {
          const busy = new Set<string>()
          const listed = new Set<string>()
          const verify = new Set<string>()
          let sessions: any[] = []
          try {
            sessions = await raceWithAbort(listAllSessions())
          } catch {
            // Preserve the old best-effort fallback to the event registry when
            // listing fails, but never swallow the review's abort/deadline.
            if (signal.aborted) throw new Error("aborted")
          }
          for (const info of sessions) {
            const id = typeof info?.id === "string" ? info.id : info?.sessionID
            if (typeof id !== "string" || !id) continue
            listed.add(id)
            if (id === context.sessionID || id === sessionID || reviewSessions.has(id) || isReviewChild(info, reviewerAgent)) {
              busySessions.delete(id)
              continue
            }
            if (!info?.time || typeof info.time !== "object") {
              // Older hosts may omit time from list summaries. Verify those
              // entries rather than assuming they are idle.
              verify.add(id)
              continue
            }
            if (info.time.busy === undefined && busySessions.has(id)) {
              verify.add(id)
              continue
            }
            if (isBusyInfo(info)) {
              busy.add(id)
              busySessions.add(id)
            } else {
              busySessions.delete(id)
            }
          }
          for (const id of new Set([...busySessions, ...verify])) {
            if (id === context.sessionID || id === sessionID || reviewSessions.has(id)) {
              busySessions.delete(id)
              continue
            }
            if (listed.has(id) && !verify.has(id)) continue
            try {
              const info = (await raceWithAbort(ctx.session.get({ sessionID: id }))) as Record<string, any>
              if (id === sessionID || reviewSessions.has(id) || isReviewChild(info, reviewerAgent)) {
                busySessions.delete(id)
                continue
              }
              if (isBusyInfo(info)) {
                busy.add(id)
                busySessions.add(id)
              } else {
                busySessions.delete(id) // stale registry entry
              }
            } catch {
              if (signal.aborted) throw new Error("aborted")
              busySessions.delete(id) // session gone or unavailable
            }
          }
          return [...busy]
        }
        const collectBusy = scanBusySessions
        // Gate disabled when waitForIdleMs <= 0 (multi-model servers): skip
        // both the pre-review scan and the active interference scan.
        let busy: string[] = []
        try {
          if (waitForIdleMs > 0) {
            busy = await collectBusy()
            if (busy.length > 0) {
              await raceWithAbort(context.progress({
                status: `server busy (${busy.length} session(s) in flight: ${busy.join(", ")}); ` +
                  `waiting up to ${Math.round(waitForIdleMs / 1000)}s`,
              }))
              const idleDeadline = Date.now() + waitForIdleMs
              while (busy.length > 0 && Date.now() < idleDeadline && !signal.aborted) {
                await raceWithAbort(sleepWithAbort(pollIntervalMs, signal))
                busy = await collectBusy()
              }
            }
          }
        } catch (err) {
          if (signal.aborted) {
            return timedOut
              ? { content: "Review timed out while waiting for the server to become idle." }
              : { content: "Review aborted while waiting for the server to become idle." }
          }
          throw err
        }
        if (signal.aborted) {
          return timedOut
            ? { content: "Review timed out while waiting for the server to become idle." }
            : { content: "Review aborted while waiting for the server to become idle." }
        }
        if (busy.length > 0) {
          return {
            content: `The server is busy: session(s) ${busy.join(", ")} still have requests in ` +
              `flight. On servers that swap the loaded model per request, loading the reviewer now ` +
              `would unload them. Waited ${Math.round(waitForIdleMs / 1000)}s — retry the review ` +
              `when idle.`,
          }
        }

        if (signal.aborted) {
          return timedOut
            ? { content: "Review timed out before creating a reviewer session." }
            : { content: "Review aborted before creating a reviewer session." }
        }

        // 5. Create the reviewer as a LINKED child session (parentID): it then
        // shows up as subagent-style activity, inherits the caller's project
        // location, and reports its final reply back to the parent natively.
        // The agent is overridden with the configured reviewerAgent (default
        // "reviewer"); everything else stays the explicit fail-closed payload.
        const createParams = {
          ...reviewSessionParams(match.server.id, match.catalogId, resolvedProvider, context.sessionID),
          agent: reviewerAgent,
        }
        const createStartedAt = Date.now()
        // Reconcile-before-retry: a session.create error can be a LOST
        // RESPONSE after a successful server-side create — blindly retrying
        // would duplicate the reviewer session. On failure, look for an
        // existing child of the caller that matches this review's exact
        // payload (agent, title, model) and was created by THIS attempt
        // (time.created >= createStartedAt, so an older review's child with
        // identical params is never mistaken for this one); reuse it instead
        // of creating. Only create when none exists.
        const findExistingReviewChild = async (): Promise<string | undefined> => {
          try {
            const page = (await raceWithAbort(ctx.session.list({ parentID: context.sessionID, limit: 50 }))) as any
            for (const child of page?.data ?? []) {
              if (!child?.id || child.id === context.sessionID) continue
              if (child.agent !== reviewerAgent) continue
              if (child.title !== createParams.title) continue
              const model = child.model as Record<string, any> | undefined
              if (model?.providerID !== resolvedProvider || model?.id !== match.catalogId) continue
              const created = child.time?.created
              if (typeof created === "number" && created < createStartedAt) continue // older review
              return child.id
            }
          } catch (err) {
            if (signal.aborted) throw new Error("aborted")
            // best-effort: if reconciliation is impossible, fall through to create
          }
          return undefined
        }
        try {
          const child = (await raceWithAbort(ctx.session.create(createParams))) as Record<string, any>
          sessionID = child.id ?? child.sessionID
        } catch {
          if (signal.aborted) throw new Error("aborted") // deadline/caller abort wins over reconciliation
          const existing = await findExistingReviewChild()
          if (existing) {
            sessionID = existing
          } else {
            // Retry with the SAME explicit model + agent + read-only
            // permissions (transient failure). Never inherit the caller's
            // model/agent — on a single-model server that would silently review
            // with the wrong model. Fail closed instead.
            try {
              const child = (await raceWithAbort(ctx.session.create(createParams))) as Record<string, any>
              sessionID = child.id ?? child.sessionID
            } catch (err) {
              if (signal.aborted) throw new Error("aborted")
              return {
                content: `Could not create review session: ${(err as Error).message}. ` +
                  `The reviewer agent "${reviewerAgent}" must be registered: copy agents/reviewer.md ` +
                  `from the opencode-reviewer repo into ~/.config/opencode/agents/ (see the README ` +
                  `"Install" steps) and restart OpenCode.`,
              }
            }
          }
        }
        if (!sessionID) return { content: "Failed to create review session (no id returned)." }
        reviewSessions.set(sessionID, effort)

        // 6. Block until a terminal state. wait() returns at once when idle,
        // so loop on get().outcome; the short sleep covers the gap between
        // prompt acceptance and agent start. The busy wait above serialized
        // this review against every other session, so the model switch to
        // the reviewer model is safe — but the gate is a point-in-time check:
        // another session can start work AFTER it passed. While the review is
        // active, each poll also scans ALL listed sessions (plus registry
        // fallbacks) for a NON-reviewer session that became busy mid-review;
        // with the gate enabled that is interference (its request could unload
        // the reviewer model on a model-swap server): fail closed and abort.
        // With the gate disabled (waitForIdleMs <= 0, user-declared multi-model
        // server) there is no model swap to protect, so no interference abort.
        // The overall deadline (abortPromise) bounds every wait; the session
        // APIs accept no signal, so the races below ARE the enforcement.
        const detectInterference = async (): Promise<string | undefined> => {
          const busy = await scanBusySessions()
          return busy[0]
        }
        await raceWithAbort(ctx.session.prompt({ sessionID, text: task, delivery: "queue" }))
        let info = (await raceWithAbort(ctx.session.get({ sessionID }))) as Record<string, any>
        if (signal.aborted) throw new Error("aborted")
        while (!info.outcome) {
          if (signal.aborted) throw new Error("aborted")
          if (waitForIdleMs > 0) {
            const interferer = await detectInterference()
            if (signal.aborted) throw new Error("aborted")
            if (interferer) {
              interferenceDetail = interferer
              throw new Error("interference")
            }
          }
          await raceWithAbort(ctx.session.wait({ sessionID }))
          info = (await raceWithAbort(ctx.session.get({ sessionID }))) as Record<string, any>
          if (signal.aborted) throw new Error("aborted")
          if (!info.outcome) {
            await raceWithAbort(sleepWithAbort(reviewPollIntervalMs, signal))
          }
        }
        if (!info.outcome) throw new Error("review did not reach a terminal state")
        if (info.outcome !== "succeeded") {
          reviewSessions.delete(sessionID)
          // Surface the failure reason from the session's last idle message.
          let detail = ""
          try {
            const msgs = (await raceWithAbort(ctx.session.context({ sessionID }))) as any[]
            for (let i = msgs.length - 1; i >= 0; i--) {
              const m = msgs[i]
              if (m?.type === "idle" && m.error?.message) { detail = ` ${m.error.type}: ${m.error.message}`; break }
              if (m?.type === "assistant" && m.error?.message) { detail = ` ${m.error.type}: ${m.error.message}`; break }
            }
          } catch (err) {
            if (signal.aborted) throw new Error("aborted")
            // Best-effort failure detail; the outcome remains authoritative.
          }
          if (signal.aborted) throw new Error("aborted")
          return {
            content: `Review session ended with outcome "${info.outcome}".${detail} ` +
              `Reviewer session ${sessionID} kept for inspection.`,
          }
        }

        // 7. Read findings from the last assistant message.
        const messages = (await raceWithAbort(ctx.session.context({ sessionID }))) as any[]
        if (signal.aborted) throw new Error("aborted")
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
        // Cleanup. The interrupt is deliberately NOT gated by the deadline:
        // it is the recovery path that must run when the deadline fired (stop
        // the reviewer, free the model) — but it is bounded so a hung cleanup
        // RPC cannot hang the review forever.
        if (sessionID) reviewSessions.delete(sessionID)
        if (sessionID) {
          try {
            await withCleanupBound(
              ctx.session.interrupt({ sessionID, resume: false }).catch(() => {}),
              CLEANUP_BOUND_MS,
            )
          } catch {
            // bounded best-effort cleanup
          }
        }
        if (interferenceDetail) {
          return {
            content: `Review aborted: another session (${interferenceDetail}) started work while the ` +
              `review was running. On servers that swap the loaded model per request, the reviewer ` +
              `model may have been unloaded — retry the review when no other session is active. ` +
              `Reviewer session ${sessionID} interrupted and kept for inspection.`,
          }
        }
        if (timedOut) {
          return {
            content: `Review timed out after ${Math.round(timeoutMs / 60000)} minutes.` +
              (sessionID ? ` Reviewer session ${sessionID} interrupted and kept for inspection.` : ""),
          }
        }
        if (callerSignal.aborted) {
          return {
            content: `Review aborted.` +
              (sessionID
                ? ` Reviewer session ${sessionID} interrupted; the server model reloads on the next request.`
                : ""),
          }
        }
        return {
          content: `Review failed: ${(err as Error).message}.` +
            (sessionID ? ` Reviewer session ${sessionID} was interrupted and kept for inspection.` : ""),
        }
      } finally {
        clearTimeout(deadlineTimer)
        if (abortListener) signal.removeEventListener("abort", abortListener)
        callerSignal.removeEventListener("abort", forwardCallerAbort)
      }
    }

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
          // Serialize concurrent reviews: reviewQueue is a plugin-level
          // promise chain — this review is appended to it and waits for the
          // in-flight one to settle (reach a terminal state) before any of
          // its own stages run. A previous review's rejection never blocks
          // the chain. The overall deadline starts inside runReview, so a
          // queued review gets a full budget of its own.
          if (context.signal.aborted) return { content: "Review aborted before starting." }
          const queued = reviewQueue.then(() => runReview(input, context), () => runReview(input, context))
          reviewQueue = queued.catch(() => {})
          return queued
        },
      })
    })

    // Cleanup: stop the busy-registry event subscription.
    return () => {
      eventAbort.abort()
    }
  },
})
