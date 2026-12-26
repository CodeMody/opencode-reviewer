// Concurrency-guard tests: the busy predicate, review-child filter, and the
// busy-session registry event logic (the pure core of the "wait until no other
// session has a request in flight" guard).
import { test } from "node:test"
import assert from "node:assert/strict"
import { isBusyInfo, isReviewChild, applyBusyEvent } from "../logic.ts"

// ---------------------------------------------------------------------------
// isBusyInfo — OpenCode's own busy predicate: time.busy set and newer than time.idle.
// ---------------------------------------------------------------------------

test("isBusyInfo: busy set, no idle -> busy", () => {
  assert.equal(isBusyInfo({ time: { busy: 100 } }), true)
})

test("isBusyInfo: busy newer than idle -> busy", () => {
  assert.equal(isBusyInfo({ time: { busy: 100, idle: 50 } }), true)
})

test("isBusyInfo: idle newer than (or equal to) busy -> not busy", () => {
  assert.equal(isBusyInfo({ time: { busy: 100, idle: 150 } }), false)
  assert.equal(isBusyInfo({ time: { busy: 100, idle: 100 } }), false)
})

test("isBusyInfo: no busy timestamp -> not busy", () => {
  assert.equal(isBusyInfo({ time: { idle: 5 } }), false)
  assert.equal(isBusyInfo({ time: {} }), false)
  assert.equal(isBusyInfo({}), false)
  assert.equal(isBusyInfo(undefined), false)
  assert.equal(isBusyInfo(null as any), false)
})

// ---------------------------------------------------------------------------
// isReviewChild — review children are not "work".
// ---------------------------------------------------------------------------

test("isReviewChild: the reviewer agent identifies a review child", () => {
  assert.equal(isReviewChild({ id: "x", agent: "reviewer", title: "anything" }), true)
  assert.equal(isReviewChild({ id: "x", agent: "reviewer" }), true)
})

test("isReviewChild: a 'Review:' title alone is NOT a review child", () => {
  // A normal work agent may legitimately use a "Review:" title; only the
  // agent identifies a reviewer session, so such work stays in the digest.
  assert.equal(isReviewChild({ id: "x", title: "Review: Beta-13B-Chat" }), false)
  assert.equal(isReviewChild({ id: "x", agent: "general", title: "Review: Beta-13B-Chat" }), false)
  assert.equal(isReviewChild({ id: "x", agent: "general", title: "review: lowercase" }), false)
})

test("isReviewChild: custom reviewer agent name", () => {
  assert.equal(isReviewChild({ id: "x", agent: "code-reviewer" }, "code-reviewer"), true)
  assert.equal(isReviewChild({ id: "x", agent: "reviewer" }, "code-reviewer"), false)
  // default: "reviewer"
  assert.equal(isReviewChild({ id: "x", agent: "code-reviewer" }), false)
  assert.equal(isReviewChild({ id: "x", agent: "reviewer" }), true)
})

test("isReviewChild: normal children are not review children", () => {
  assert.equal(isReviewChild({ id: "x", agent: "general", title: "Fix the bug" }), false)
  assert.equal(isReviewChild({ id: "x", agent: "explore", title: "search stuff" }), false)
  assert.equal(isReviewChild({ id: "x" }), false)
  assert.equal(isReviewChild({}), false)
  assert.equal(isReviewChild(undefined), false)
})

// ---------------------------------------------------------------------------
// applyBusyEvent — busy-session registry fed by the event stream.
// ---------------------------------------------------------------------------

test("applyBusyEvent: started adds, terminal events remove", () => {
  const busy = new Set<string>()
  applyBusyEvent(busy, "session.execution.started", "s1", undefined)
  assert.ok(busy.has("s1"))
  applyBusyEvent(busy, "session.execution.succeeded", "s1", undefined)
  assert.ok(!busy.has("s1"))

  applyBusyEvent(busy, "session.execution.started", "s2", undefined)
  applyBusyEvent(busy, "session.execution.failed", "s2", undefined)
  assert.ok(!busy.has("s2"))

  applyBusyEvent(busy, "session.execution.started", "s3", undefined)
  applyBusyEvent(busy, "session.execution.interrupted", "s3", undefined)
  assert.ok(!busy.has("s3"))

  applyBusyEvent(busy, "session.execution.started", "s4", undefined)
  applyBusyEvent(busy, "session.idle", "s4", undefined)
  assert.ok(!busy.has("s4"))
})

test("applyBusyEvent: status busy adds, status idle removes", () => {
  const busy = new Set<string>()
  applyBusyEvent(busy, "session.status", "s1", "busy")
  assert.ok(busy.has("s1"))
  applyBusyEvent(busy, "session.status", "s1", "idle")
  assert.ok(!busy.has("s1"))
})

test("applyBusyEvent: status with any other type is a no-op", () => {
  const busy = new Set<string>()
  applyBusyEvent(busy, "session.execution.started", "s1", undefined)
  applyBusyEvent(busy, "session.status", "s1", "retry")
  assert.ok(busy.has("s1"), "non-busy/idle status must not clear the registry entry")
  applyBusyEvent(busy, "session.status", "s9", "permission")
  assert.ok(!busy.has("s9"), "unknown status type never adds")
})

test("applyBusyEvent: non-string sessionID is a no-op", () => {
  const busy = new Set<string>()
  applyBusyEvent(busy, "session.execution.started", undefined, undefined)
  applyBusyEvent(busy, "session.execution.started", 42 as any, undefined)
  applyBusyEvent(busy, "session.idle", null as any, undefined)
  assert.equal(busy.size, 0)
})

test("concurrency scenario: two sessions in flight, one finishes, caller excluded by id", () => {
  // Mirrors collectBusy(): the caller is excluded, live registry entries are
  // kept, and only sessions that are actually busy block the review.
  const busySessions = new Set<string>(["worker-1", "worker-2", "caller-session"])
  applyBusyEvent(busySessions, "session.execution.succeeded", "worker-2", undefined)

  const callerSessionID = "caller-session"
  const children = [
    { id: "worker-1", agent: "general", title: "long task", time: { busy: 10, idle: 1 } },
    { id: "worker-2", agent: "general", title: "done task", time: { busy: 10, idle: 20 } },
    { id: "caller-session", agent: "general", title: "me", time: { busy: 1 } },
    { id: "reviewer-child", agent: "reviewer", title: "Review: x", time: { busy: 1 } },
  ]
  const busy: string[] = []
  for (const child of children) {
    if (!child?.id || child.id === callerSessionID) continue
    if (isReviewChild(child)) continue
    if (busySessions.has(child.id) || isBusyInfo(child)) busy.push(child.id)
  }
  // worker-1: still in registry AND busy timestamps -> blocks.
  // worker-2: left the registry and is idle -> does not block.
  assert.deepEqual(busy, ["worker-1"])
})
