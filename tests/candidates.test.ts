// Candidate-building tests: buildCandidates propagates the OpenCode providerID
// from matched catalog entries, and leaves server-only candidates without one
// (so the review flow can resolve the provider from the match or the option).
// Also covers describeCandidate's status-only rendering (no server slots).
import { test } from "node:test"
import assert from "node:assert/strict"
import { buildCandidates, matchCandidates, describeCandidate } from "../logic.ts"
import { SERVER_MODELS, LOCAL_CATALOG, CATALOG } from "./fixtures.ts"

test("buildCandidates: catalog-backed candidates propagate providerID from the entry", () => {
  const candidates = buildCandidates(SERVER_MODELS, LOCAL_CATALOG)
  const alpha = candidates.find((c) => c.server.id === "Alpha-7B-Instruct")!
  assert.equal(alpha.catalogId, "alpha-7b")
  assert.equal(alpha.catalogName, "Alpha 7B Instruct")
  assert.equal(alpha.providerID, "local")
  const beta = candidates.find((c) => c.server.id === "Beta-13B-Chat")!
  assert.equal(beta.catalogId, "beta-13b")
  assert.equal(beta.providerID, "local")
})

test("buildCandidates: server-only candidates carry no providerID", () => {
  const candidates = buildCandidates(SERVER_MODELS, LOCAL_CATALOG)
  const ghost = candidates.find((c) => c.server.id === "Ghost-Model-X")!
  assert.equal(ghost.catalogId, undefined)
  assert.equal(ghost.providerID, undefined)
  assert.ok(!("providerID" in ghost) || ghost.providerID === undefined)
})

test("buildCandidates: providerID follows the matched entry across the full catalog", () => {
  // With the FULL catalog (multiple providers), each candidate still reflects
  // the providerID of the specific entry it matched.
  const candidates = buildCandidates(SERVER_MODELS, CATALOG)
  const flash = candidates.find((c) => c.server.id === "Flash-Next")!
  assert.equal(flash.catalogId, "flash-next")
  assert.equal(flash.providerID, "local")
  // Every catalog-backed candidate has a providerID; server-only ones do not.
  for (const c of candidates) {
    if (c.catalogId) assert.equal(typeof c.providerID, "string", `${c.server.id} should carry a providerID`)
    else assert.equal(c.providerID, undefined, `${c.server.id} is server-only`)
  }
})

test("buildCandidates: a shared wire id yields one candidate per catalog entry", () => {
  // Two catalog entries can share a wire id; each becomes its own candidate so
  // matching reports ambiguity instead of silently picking one.
  const serverModels = [{ id: "Shared-Model", status: { value: "unloaded" } }]
  const catalog = [
    { id: "shared-a", modelID: "Shared-Model", providerID: "local", name: "Shared A" },
    { id: "shared-b", modelID: "Shared-Model", providerID: "other", name: "Shared B" },
  ]
  const candidates = buildCandidates(serverModels, catalog)
  assert.equal(candidates.length, 2)
  assert.deepEqual(
    candidates.map((c) => c.providerID).sort(),
    ["local", "other"],
  )
})

test("describeCandidate: renders status only (no server slots)", () => {
  const candidates = buildCandidates(SERVER_MODELS, LOCAL_CATALOG)
  const alpha = candidates.find((c) => c.server.id === "Alpha-7B-Instruct")!
  assert.equal(describeCandidate(alpha), "Alpha-7B-Instruct (opencode: alpha-7b) [loaded]")
  const ghost = candidates.find((c) => c.server.id === "Ghost-Model-X")!
  assert.equal(describeCandidate(ghost), "Ghost-Model-X (not configured) [unloaded]")
  assert.ok(!describeCandidate(alpha).includes("slots"))
})

test("matchCandidates: still resolves a unique match after providerID propagation", () => {
  const candidates = buildCandidates(SERVER_MODELS, LOCAL_CATALOG)
  const matches = matchCandidates(candidates, "beta-13b")
  assert.equal(matches.length, 1)
  assert.equal(matches[0].catalogId, "beta-13b")
  assert.equal(matches[0].providerID, "local")
})
