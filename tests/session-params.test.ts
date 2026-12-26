// Reviewer-session creation payload tests ("fallback creation"): both the
// first attempt and the transient-failure retry must use the SAME explicit
// payload — reviewer agent, explicit catalog model, read-only permissions.
// Never inherit the caller's model/agent.
import { test } from "node:test"
import assert from "node:assert/strict"
import { reviewSessionParams, READ_ONLY_PERMISSIONS } from "../logic.ts"

test("reviewSessionParams: explicit reviewer payload", () => {
  const params = reviewSessionParams("Beta-13B-Chat", "beta-13b", "local", "sess-parent")
  assert.deepEqual(params, {
    title: "Review: Beta-13B-Chat",
    parentID: "sess-parent",
    agent: "reviewer",
    model: { providerID: "local", id: "beta-13b" },
    permissions: READ_ONLY_PERMISSIONS,
  })
})

test("reviewSessionParams: permissions are the read-only allow-list (same reference)", () => {
  const params = reviewSessionParams("X", "x", "local", "p")
  assert.equal(params.permissions, READ_ONLY_PERMISSIONS)
  assert.equal(params.permissions[0].action, "*")
  assert.equal(params.permissions[0].effect, "deny")
})

test("reviewSessionParams: retry produces an identical payload (fail-closed fallback)", () => {
  // The plugin retries session.create once after a transient failure; the
  // retry must not silently fall back to the caller's model/agent.
  const first = reviewSessionParams("Alpha-7B-Instruct", "alpha-7b", "local", "sess-caller")
  const retry = reviewSessionParams("Alpha-7B-Instruct", "alpha-7b", "local", "sess-caller")
  assert.deepEqual(retry, first)
  assert.equal(retry.model.id, "alpha-7b") // explicit catalog id, NOT the caller's model
  assert.equal(retry.agent, "reviewer") // reviewer agent, NOT the caller's agent
})
