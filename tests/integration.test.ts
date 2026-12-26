// Integration tests for the index.ts wiring: plugin setup, tool registration,
// and the full review lifecycle (model resolution -> digest -> busy gate ->
// session create -> prompt -> wait -> findings) against a mocked ctx and a
// real local HTTP server for the model list. All mock data is inline; the
// unit-test fixtures (tests/fixtures.ts) are not used here.
//
// Coverage:
//   - happy-path lifecycle (create -> prompt -> wait -> findings) + context hook
//   - overall-deadline timeout abort (small timeoutMs)
//   - caller-signal abort (before start and mid-review)
//   - review-vs-review queue serialization (two concurrent executes)
//   - interference abort (non-reviewer busy event during review, gate enabled)
//     and its suppression when the gate is disabled
//   - reconcile-reuse when the first create fails (+ retry when nothing matches)
//   - effort server-first validation (stale catalog metadata cannot widen it)
//   - catalog entry resolution by id AND provider
//   - reviewerAgent option + missing-agent error paths (setup stays alive,
//     session-create failure points at the README)
import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import plugin from "../index.ts"
import { Service as OpenCodeService } from "@opencode/client/service"

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const never = () => new Promise<never>(() => {})

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor: condition not met within timeout")
    await sleep(2)
  }
}

// A real local HTTP server serving the /v1/models list, so fetchModels runs
// for real (no global fetch mocking).
async function startModelServer(models: unknown[]): Promise<{ baseURL: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ data: models }))
    } else {
      res.statusCode = 404
      res.end("{}")
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  return {
    baseURL: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// Pushable async-iterable event bus standing in for ctx.event.subscribe.
function makeEventBus() {
  const subscribers: Array<(ev: any) => void> = []
  const subscribe = (opts?: { signal?: AbortSignal }) => ({
    [Symbol.asyncIterator]: () => {
      const queue: any[] = []
      let waiter: ((r: IteratorResult<any>) => void) | undefined
      const pump = (ev: any) => {
        if (waiter) {
          const w = waiter
          waiter = undefined
          w({ done: false, value: ev })
        } else {
          queue.push(ev)
        }
      }
      subscribers.push(pump)
      return {
        next(): Promise<IteratorResult<any>> {
          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() })
          if (opts?.signal?.aborted) return Promise.resolve({ done: true, value: undefined })
          return new Promise((resolve) => {
            waiter = resolve
            opts?.signal?.addEventListener(
              "abort",
              () => {
                if (waiter === resolve) {
                  waiter = undefined
                  resolve({ done: true, value: undefined })
                }
              },
              { once: true },
            )
          })
        },
        async return(): Promise<IteratorResult<any>> {
          if (waiter) {
            const w = waiter
            waiter = undefined
            w({ done: true, value: undefined })
          }
          const i = subscribers.indexOf(pump)
          if (i >= 0) subscribers.splice(i, 1)
          return { done: true, value: undefined }
        },
      }
    },
  })
  return {
    subscribe,
    emit(ev: any) {
      for (const pump of [...subscribers]) pump(ev)
    },
  }
}

type MaybePromise<T> = T | Promise<T>

interface HarnessOptions {
  pluginOptions?: Record<string, unknown>
  serverModels?: unknown[]
  catalog?: unknown[]
  callerSessionID?: string
  agentIDs?: string[]
  /** Host without an agent domain: the early availability check must be skipped. */
  noAgentDomain?: boolean
  /** Enable the real digest-client initialization path with mocked discovery. */
  digestDiscovery?: boolean
  callerMessages?: any[]
  reviewerMessages?: any[]
  modelListImpl?: () => MaybePromise<any>
  getInfo?: (sessionID: string) => MaybePromise<Record<string, any> | undefined>
  listImpl?: (arg: { parentID?: string; limit?: number; cursor?: string }) => MaybePromise<any>
  createImpl?: (params: any, callIndex: number) => Promise<any>
  promptImpl?: (arg: any) => Promise<void>
  waitImpl?: (arg: any) => Promise<void>
  contextImpl?: (sessionID: string) => MaybePromise<any[]>
}

async function makeHarness(opts: HarnessOptions = {}) {
  const callerSessionID = opts.callerSessionID ?? "sess-caller"
  const serverModels = opts.serverModels ?? [{ id: "Alpha-7B-Instruct" }]
  const catalog = opts.catalog ?? [
    {
      id: "alpha-7b",
      modelID: "Alpha-7B-Instruct",
      providerID: "local",
      name: "Alpha 7B",
      settings: { reasoningEffort: "high" },
    },
  ]
  const agentIDs = opts.agentIDs ?? ["reviewer", "build"]
  const callerMessages = opts.callerMessages ?? [{ type: "user", text: "implement the feature" }]
  const reviewerMessages = opts.reviewerMessages ?? [
    { type: "assistant", content: [{ type: "text", text: "FINDINGS-OK" }] },
  ]

  const server = await startModelServer(serverModels)
  const bus = makeEventBus()
  const createdIds = new Set<string>()
  const state = {
    creates: [] as any[],
    prompts: [] as Array<{ sessionID: string; text: string; delivery?: string }>,
    interrupts: [] as string[],
    waits: 0,
    log: [] as string[],
    hooks: [] as Array<{ name: string; cb: (event: any) => void | Promise<void>; options?: any }>,
  }
  let createCount = 0
  let registeredTool: any

  const ctx: any = {
    options: { baseURL: server.baseURL, ...(opts.pluginOptions ?? {}) },
    app: opts.digestDiscovery ? { version: "test" } : undefined,
    location: opts.digestDiscovery ? { directory: "/project" } : undefined,
    agent: opts.noAgentDomain ? undefined : { list: async () => ({ data: agentIDs.map((id) => ({ id })) }) },
    event: { subscribe: bus.subscribe },
    session: {
      hook: async (name: string, cb: any, hookOptions?: any) => {
        state.hooks.push({ name, cb, options: hookOptions })
        return { dispose: async () => {} }
      },
      list: async (arg: any) => {
        state.log.push(`list:${arg?.parentID ?? "?"}`)
        if (opts.listImpl) return await opts.listImpl(arg)
        return { data: [] }
      },
      get: async (arg: any) => {
        const id = arg?.sessionID
        if (opts.getInfo) {
          const info = await opts.getInfo(id)
          if (info !== undefined) return info
        }
        if (id === callerSessionID) return { id, agent: "build", title: "caller session" }
        return { id, time: { busy: Date.now() } } // reviewer child: busy, no outcome yet
      },
      create: async (params: any) => {
        createCount++
        state.creates.push(params)
        state.log.push(`create:${createCount}`)
        let result: any
        if (opts.createImpl) result = await opts.createImpl(params, createCount)
        else result = { id: `rev-${createCount}` }
        if (result?.id) createdIds.add(result.id)
        return result
      },
      prompt: async (arg: any) => {
        state.prompts.push({ sessionID: arg?.sessionID, text: arg?.text, delivery: arg?.delivery })
        state.log.push(`prompt:${arg?.sessionID}`)
        if (opts.promptImpl) return opts.promptImpl(arg)
      },
      wait: async (_arg: any) => {
        state.waits++
        if (opts.waitImpl) return opts.waitImpl(_arg)
      },
      context: async (arg: any) => {
        const id = arg?.sessionID
        if (opts.contextImpl) return await opts.contextImpl(id)
        return createdIds.has(id) ? reviewerMessages : callerMessages
      },
      interrupt: async (arg: any) => {
        state.interrupts.push(arg?.sessionID)
        state.log.push(`interrupt:${arg?.sessionID}`)
      },
    },
    model: {
      list: async () => {
        state.log.push("model:list")
        return opts.modelListImpl ? opts.modelListImpl() : catalog
      },
    },
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({
          add: (tool: any) => {
            state.log.push("tool:add")
            registeredTool = tool
          },
          update: () => {},
          remove: () => {},
          list: () => [],
          get: () => undefined,
          namespace: () => {},
        })
        return { dispose: async () => {} }
      },
    },
    // Unless digestDiscovery is requested, omit app.version/location.directory:
    // createDigestSessionApi then stays offline in the ordinary tests.
  }

  let cleanup: (() => Promise<void> | void) | undefined
  try {
    cleanup = (await plugin.setup(ctx)) as (() => Promise<void> | void) | undefined
  } catch (err) {
    await server.close()
    throw err
  }
  assert.ok(registeredTool, "the review tool was registered")

  return {
    tool: registeredTool,
    state,
    callerSessionID,
    emitEvent: (ev: any) => bus.emit(ev),
    cleanup: async () => {
      if (typeof cleanup === "function") await cleanup()
      await server.close()
    },
  }
}

function makeToolContext(sessionID: string, signal?: AbortSignal) {
  return {
    sessionID,
    messageID: `msg-${sessionID}`,
    callID: `call-${sessionID}`,
    agent: "build",
    progress: async () => {},
    signal: signal ?? new AbortController().signal,
  }
}

// ---------------------------------------------------------------------------
// Happy-path lifecycle
// ---------------------------------------------------------------------------

test("happy path: create -> prompt -> wait -> findings, with the context hook", async (t) => {
  let release = false
  const h = await makeHarness({
    pluginOptions: { reviewPollIntervalMs: 5 },
    getInfo: (id) => {
      if (id === "rev-1") return release ? { id, outcome: "succeeded" } : { id, time: { busy: Date.now() } }
      return undefined
    },
  })
  t.after(async () => {
    await h.cleanup()
  })

  const run = h.tool.execute({ model: "alpha", focus: "security" }, makeToolContext(h.callerSessionID))
  await waitFor(() => h.state.prompts.length === 1)

  // The context hook forces the review effort on reviewer sessions only.
  const hook = h.state.hooks.find((x) => x.name === "context")
  assert.ok(hook, "context hook registered")
  const reviewerEvent: any = { sessionID: "rev-1", options: {} }
  hook.cb(reviewerEvent)
  assert.equal(reviewerEvent.options.reasoningEffort, "high")
  const otherEvent: any = { sessionID: "sess-unrelated", options: {} }
  hook.cb(otherEvent)
  assert.equal(otherEvent.options.reasoningEffort, undefined)

  release = true
  const res = await run
  assert.match(res.content, /FINDINGS-OK/)
  assert.match(res.content, /effort: high/)
  assert.match(res.content, /rev-1/)

  // Create payload: the explicit fail-closed reviewer payload.
  assert.equal(h.state.creates.length, 1)
  const params = h.state.creates[0]
  assert.equal(params.title, "Review: Alpha-7B-Instruct")
  assert.equal(params.parentID, h.callerSessionID)
  assert.equal(params.agent, "reviewer")
  assert.deepEqual(params.model, { providerID: "local", id: "alpha-7b" })
  assert.ok(Array.isArray(params.permissions) && params.permissions.length > 0)

  // Prompt: queued delivery; the task references the originating session + focus.
  const prompt = h.state.prompts[0]
  assert.equal(prompt.sessionID, "rev-1")
  assert.equal(prompt.delivery, "queue")
  assert.ok(prompt.text.includes(h.callerSessionID))
  assert.match(prompt.text, /Review focus: security/)

  // Wait was polled; a clean success leaves no interrupt behind.
  assert.ok(h.state.waits >= 1)
  assert.deepEqual(h.state.interrupts, [])
})

// ---------------------------------------------------------------------------
// Overall deadline (timeout) and caller-signal aborts
// ---------------------------------------------------------------------------

test("the overall deadline aborts a review that never reaches a terminal state", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 80, reviewPollIntervalMs: 5, waitForIdleMs: 100, pollIntervalMs: 5 },
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  // Cleanup ran: the reviewer session was interrupted.
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

test("the deadline interrupts a hung catalog RPC", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    modelListImpl: never,
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.equal(h.state.creates.length, 0)
})

test("the deadline interrupts hung digest discovery initialization", async (t) => {
  const originalDiscover = OpenCodeService.discover
  OpenCodeService.discover = () => never()
  t.after(() => {
    OpenCodeService.discover = originalDiscover
  })
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    digestDiscovery: true,
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.equal(h.state.creates.length, 0)
})

test("the deadline interrupts a hung busy-session list RPC", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    listImpl: (arg) => (arg.parentID === undefined ? never() : { data: [] }),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.equal(h.state.creates.length, 0)
})

test("the deadline interrupts a hung busy-check get RPC", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    listImpl: (arg) =>
      arg.parentID === undefined ? { data: [{ id: "sess-unregistered", agent: "build" }] } : { data: [] },
    getInfo: (id) => (id === "sess-unregistered" ? never() : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.equal(h.state.creates.length, 0)
})

test("the deadline interrupts a hung reviewer get RPC", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    getInfo: (id) => (id === "rev-1" ? never() : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

test("the deadline interrupts a hung final findings read", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 60 },
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
    contextImpl: (id) => (id === "rev-1" ? never() : [{ type: "user", text: "implement the feature" }]),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /timed out/)
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

test("an already-aborted caller signal stops the review before any work", async (t) => {
  const h = await makeHarness()
  t.after(async () => {
    await h.cleanup()
  })
  const controller = new AbortController()
  controller.abort()
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID, controller.signal))
  assert.match(res.content, /aborted before starting/i)
  assert.equal(h.state.creates.length, 0)
  assert.equal(h.state.prompts.length, 0)
})

test("caller abort interrupts a hung catalog RPC without reporting a timeout", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 5000 },
    modelListImpl: never,
  })
  t.after(async () => {
    await h.cleanup()
  })
  const controller = new AbortController()
  const run = h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID, controller.signal))
  await waitFor(() => h.state.log.includes("model:list"))
  controller.abort()
  const res = await run
  assert.match(res.content, /aborted/i)
  assert.doesNotMatch(res.content, /timed out/i)
})

test("a caller abort mid-review interrupts the reviewer session", async (t) => {
  const h = await makeHarness({ pluginOptions: { reviewPollIntervalMs: 5 } })
  t.after(async () => {
    await h.cleanup()
  })
  const controller = new AbortController()
  const run = h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID, controller.signal))
  await waitFor(() => h.state.prompts.length === 1)
  controller.abort()
  const res = await run
  assert.match(res.content, /aborted/i)
  assert.doesNotMatch(res.content, /timed out/i)
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

// ---------------------------------------------------------------------------
// Review-vs-review serialization
// ---------------------------------------------------------------------------

test("two concurrent reviews are serialized: the second waits for the first", async (t) => {
  let releaseFirst = false
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 5000, reviewPollIntervalMs: 5 },
    getInfo: (id) => {
      if (id === "rev-1" || id === "rev-2") {
        return releaseFirst ? { id, outcome: "succeeded" } : { id, time: { busy: Date.now() } }
      }
      return undefined
    },
  })
  t.after(async () => {
    await h.cleanup()
  })

  const runA = h.tool.execute({ model: "alpha" }, makeToolContext("sess-a"))
  await waitFor(() => h.state.prompts.length === 1)

  // Second review from a DIFFERENT caller session while the first is active.
  const runB = h.tool.execute({ model: "alpha" }, makeToolContext("sess-b"))
  await sleep(40)
  // B is still queued behind A: no second create, no second prompt.
  assert.equal(h.state.creates.length, 1)
  assert.equal(h.state.prompts.length, 1)

  releaseFirst = true
  const [resA, resB] = await Promise.all([runA, runB])
  assert.match(resA.content, /FINDINGS-OK/)
  assert.match(resB.content, /FINDINGS-OK/)

  // Strict ordering: B's create happens only after A's review completed.
  assert.deepEqual(
    h.state.log.filter((e) => e.startsWith("create:")),
    ["create:1", "create:2"],
  )
  assert.ok(h.state.log.indexOf("create:2") > h.state.log.indexOf("prompt:rev-1"))
  assert.deepEqual(
    h.state.prompts.map((p) => p.sessionID),
    ["rev-1", "rev-2"],
  )
})

// ---------------------------------------------------------------------------
// Interference detection (fail-closed abort while the gate is enabled)
// ---------------------------------------------------------------------------

test("a non-reviewer session becoming busy mid-review aborts the review (gate enabled)", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 5000, reviewPollIntervalMs: 5, waitForIdleMs: 100, pollIntervalMs: 5 },
  })
  t.after(async () => {
    await h.cleanup()
  })
  const run = h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  await waitFor(() => h.state.prompts.length === 1)
  // Another session starts work while the reviewer is active.
  h.emitEvent({ type: "session.execution.started", data: { sessionID: "sess-other" } })
  const res = await run
  assert.match(res.content, /started work while the review was running/)
  assert.match(res.content, /sess-other/)
  // Fail-closed cleanup: the reviewer session was interrupted.
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

test("an unregistered busy session on a later list page aborts an active review", async (t) => {
  let interfering = false
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 5000, reviewPollIntervalMs: 5, waitForIdleMs: 100, pollIntervalMs: 5 },
    promptImpl: async () => {
      interfering = true
    },
    listImpl: (arg) => {
      if (arg.parentID !== undefined) return { data: [] }
      if (!arg.cursor) return { data: [], cursor: { next: "page-2" } }
      return {
        data: interfering
          ? [{ id: "sess-unregistered", agent: "build", time: { busy: Date.now() } }]
          : [],
        cursor: { next: null },
      }
    },
  })
  t.after(async () => {
    await h.cleanup()
  })
  // No event is emitted: the session-list scan must find the busy session.
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /started work while the review was running/)
  assert.match(res.content, /sess-unregistered/)
  assert.deepEqual(h.state.interrupts, ["rev-1"])
})

test("the all-session scan preserves caller and reviewer exclusions", async (t) => {
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 1000, reviewPollIntervalMs: 5, waitForIdleMs: 100 },
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
    listImpl: (arg) => {
      if (arg.parentID !== undefined) return { data: [] }
      return {
        data: [
          { id: "sess-caller", agent: "build", time: { busy: Date.now() } },
          { id: "rev-1", agent: "reviewer", time: { busy: Date.now() } },
          { id: "old-reviewer", agent: "reviewer", time: { busy: Date.now() } },
        ],
      }
    },
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /FINDINGS-OK/)
  assert.doesNotMatch(res.content, /started work while/)
})

test("no interference abort when the busy gate is disabled (multi-model server)", async (t) => {
  let allSessionLists = 0
  const h = await makeHarness({
    pluginOptions: { timeoutMs: 300, reviewPollIntervalMs: 5, waitForIdleMs: 0 },
    listImpl: (arg) => {
      if (arg.parentID === undefined) {
        allSessionLists++
        return { data: [{ id: "sess-unregistered", agent: "build", time: { busy: Date.now() } }] }
      }
      return { data: [] }
    },
  })
  t.after(async () => {
    await h.cleanup()
  })
  const run = h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  await waitFor(() => h.state.prompts.length === 1)
  h.emitEvent({ type: "session.execution.started", data: { sessionID: "sess-other" } })
  const res = await run
  // The review runs to the deadline instead of aborting on interference.
  assert.match(res.content, /timed out/)
  assert.doesNotMatch(res.content, /started work while/)
  assert.equal(allSessionLists, 0, "disabled gate must not poll all sessions")
})

// ---------------------------------------------------------------------------
// Reconcile-before-retry on session create
// ---------------------------------------------------------------------------

test("a create failure reconciles an existing matching child instead of duplicating", async (t) => {
  const h = await makeHarness({
    createImpl: async (_params, callIndex) => {
      if (callIndex === 1) throw new Error("lost response after server-side create")
      return { id: "rev-created" }
    },
    listImpl: (arg) =>
      arg?.parentID === "sess-caller"
        ? {
            data: [
              {
                id: "rev-reconciled",
                agent: "reviewer",
                title: "Review: Alpha-7B-Instruct",
                model: { providerID: "local", id: "alpha-7b" },
                time: { created: Date.now() },
              },
            ],
          }
        : { data: [] },
    getInfo: (id) => (id === "rev-reconciled" ? { id, outcome: "succeeded" } : undefined),
    contextImpl: (id) =>
      id === "rev-reconciled"
        ? [{ type: "assistant", content: [{ type: "text", text: "FINDINGS-OK" }] }]
        : [{ type: "user", text: "implement the feature" }],
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext("sess-caller"))
  // The existing child was reused: exactly ONE create attempt, no duplicate.
  assert.equal(h.state.creates.length, 1)
  assert.equal(h.state.prompts[0].sessionID, "rev-reconciled")
  assert.match(res.content, /rev-reconciled/)
  assert.match(res.content, /FINDINGS-OK/)
})

test("a create failure with no matching child retries create once", async (t) => {
  const h = await makeHarness({
    createImpl: async (_params, callIndex) => {
      if (callIndex === 1) throw new Error("transient failure")
      return { id: "rev-created" }
    },
    getInfo: (id) => (id === "rev-created" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.equal(h.state.creates.length, 2)
  assert.equal(h.state.prompts[0].sessionID, "rev-created")
  assert.match(res.content, /FINDINGS-OK/)
})

// ---------------------------------------------------------------------------
// Effort validation + catalog resolution
// ---------------------------------------------------------------------------

test("explicit effort is validated against server efforts first (catalog is fallback only)", async (t) => {
  const h = await makeHarness({
    serverModels: [{ id: "Alpha-7B-Instruct", reasoning: { supported_efforts: ["low", "high"] } }],
    catalog: [
      { id: "alpha-7b", modelID: "Alpha-7B-Instruct", providerID: "local", settings: { reasoningEffort: "xhigh" } },
    ],
  })
  t.after(async () => {
    await h.cleanup()
  })
  // "xhigh" exists ONLY in stale catalog metadata; the server list is
  // authoritative and nonempty, so it must be rejected.
  const res = await h.tool.execute({ model: "alpha", effort: "xhigh" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /not supported/)
  assert.match(res.content, /Known efforts: low, high/)
  assert.equal(h.state.creates.length, 0) // failed closed before any session work
})

test("an explicit server-supported effort proceeds at that effort", async (t) => {
  const h = await makeHarness({
    serverModels: [{ id: "Alpha-7B-Instruct", reasoning: { supported_efforts: ["low", "high"] } }],
    catalog: [
      { id: "alpha-7b", modelID: "Alpha-7B-Instruct", providerID: "local", settings: { reasoningEffort: "xhigh" } },
    ],
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha", effort: "low" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /effort: low/)
})

test("the catalog entry is resolved by id AND provider (duplicate ids across providers)", async (t) => {
  const h = await makeHarness({
    serverModels: [{ id: "Alpha-7B-Instruct" }, { id: "Beta-13B-Chat" }],
    catalog: [
      // prov-b's entry is listed FIRST: an id-only lookup would pick it (and
      // its "high" effort) for a prov-a model.
      { id: "shared", modelID: "Beta-13B-Chat", providerID: "prov-b", settings: { reasoningEffort: "high" } },
      { id: "shared", modelID: "Alpha-7B-Instruct", providerID: "prov-a", settings: { reasoningEffort: "low" } },
    ],
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  // prov-a's entry won (effort "low"), not prov-b's ("high").
  assert.match(res.content, /effort: low/)
  assert.deepEqual(h.state.creates[0].model, { providerID: "prov-a", id: "shared" })
})

// ---------------------------------------------------------------------------
// reviewerAgent option + early availability check
// ---------------------------------------------------------------------------

test("the reviewerAgent option overrides the agent on session create", async (t) => {
  const h = await makeHarness({
    pluginOptions: { reviewerAgent: "code-reviewer" },
    agentIDs: ["code-reviewer", "build"],
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /FINDINGS-OK/)
  assert.equal(h.state.creates[0].agent, "code-reviewer")
  // Everything else stays the explicit fail-closed payload.
  assert.equal(h.state.creates[0].title, "Review: Alpha-7B-Instruct")
  assert.deepEqual(h.state.creates[0].model, { providerID: "local", id: "alpha-7b" })
})

test("setup proceeds when the agent list does not include the reviewer agent", async (t) => {
  // Custom agents register lazily per location, so the list at setup time can
  // be incomplete. Setup must NOT treat that as fatal — a throw here kills
  // the whole plugin. The review-time create failure is the safety net.
  const h = await makeHarness({
    agentIDs: ["build", "general"],
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /FINDINGS-OK/)
})

test("session-create failure points at the reviewer agent README setup", async (t) => {
  const h = await makeHarness({
    createImpl: async () => {
      throw new Error("agent not found")
    },
    listImpl: () => ({ data: [] }),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /Could not create review session/)
  assert.match(res.content, /must be registered/)
  assert.match(res.content, /agents\/reviewer\.md/)
})

test("setup proceeds when the host does not expose the agent list", async (t) => {
  const h = await makeHarness({
    noAgentDomain: true,
    getInfo: (id) => (id === "rev-1" ? { id, outcome: "succeeded" } : undefined),
  })
  t.after(async () => {
    await h.cleanup()
  })
  const res = await h.tool.execute({ model: "alpha" }, makeToolContext(h.callerSessionID))
  assert.match(res.content, /FINDINGS-OK/)
})