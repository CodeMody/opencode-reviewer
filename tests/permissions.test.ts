// READ_ONLY_PERMISSIONS tests: deny-first allow-list structure plus a
// last-match-wins simulator (OpenCode's evaluation semantics) to pin the
// effective behavior of the rule list.
import { test } from "node:test"
import assert from "node:assert/strict"
import { READ_ONLY_PERMISSIONS } from "../logic.ts"

type Rule = { action: string; resource: string; effect: "allow" | "deny" }
const rules = READ_ONLY_PERMISSIONS as unknown as Rule[]

// Minimal glob: "*" matches any run of characters, everything else literal.
function matches(resource: string, pattern: string): boolean {
  if (pattern === "*") return true
  const re = new RegExp(
    "^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, (m) => (m === "*" ? ".*" : `\\${m}`)) + "$",
  )
  return re.test(resource)
}

// OpenCode evaluates rules last-match-wins; with no match the action is denied.
function decide(action: string, resource: string): "allow" | "deny" {
  let effect: "allow" | "deny" | undefined
  for (const r of rules) {
    if ((r.action === "*" || r.action === action) && matches(resource, r.resource)) effect = r.effect
  }
  return effect ?? "deny"
}

test("rule 0 denies everything (deny-first)", () => {
  assert.deepEqual(rules[0], { action: "*", resource: "*", effect: "deny" })
})

test("read-only actions are allowed on any resource", () => {
  const allowed = rules.filter((r) => r.effect === "allow" && r.resource === "*").map((r) => r.action)
  assert.ok(allowed.includes("read"))
  assert.ok(allowed.includes("glob"))
  assert.ok(allowed.includes("grep"))
  assert.ok(allowed.includes("external_directory"))
})

test(".env deny trio comes AFTER the broad allows; .env.example allow is LAST", () => {
  const iAllowRead = rules.findIndex((r) => r.action === "read" && r.resource === "*" && r.effect === "allow")
  const iDenyEnv = rules.findIndex((r) => r.action === "read" && r.resource === "*.env" && r.effect === "deny")
  const iDenyEnvDot = rules.findIndex((r) => r.action === "read" && r.resource === "*.env.*" && r.effect === "deny")
  const iAllowExample = rules.findLastIndex((r) => r.action === "read" && r.resource === "*.env.example" && r.effect === "allow")
  assert.ok(iAllowRead >= 0, "allow read * rule exists")
  assert.ok(iDenyEnv > iAllowRead, ".env deny must follow allow read *")
  assert.ok(iDenyEnvDot > iDenyEnv, "*.env.* deny must follow *.env deny")
  assert.equal(iAllowExample, rules.length - 1, "*.env.example allow must be the last rule (last-match-wins)")
})

test("effective behavior: normal reads allowed, mutations denied", () => {
  assert.equal(decide("read", "/proj/src/app.ts"), "allow")
  assert.equal(decide("glob", "/proj/**"), "allow")
  assert.equal(decide("grep", "/proj"), "allow")
  assert.equal(decide("external_directory", "/etc/hosts"), "allow")
  assert.equal(decide("write", "/proj/src/app.ts"), "deny")
  assert.equal(decide("edit", "/proj/src/app.ts"), "deny")
  assert.equal(decide("execute", "/bin/sh"), "deny")
  assert.equal(decide("bash", "ls"), "deny")
  assert.equal(decide("patch", "/proj"), "deny")
})

test("effective behavior: .env secrets denied, .env.example allowed", () => {
  assert.equal(decide("read", "/proj/.env"), "deny")
  assert.equal(decide("read", "/home/user/.config/.env"), "deny")
  assert.equal(decide("read", "/proj/.env.local"), "deny")
  assert.equal(decide("read", "/proj/.env.production"), "deny")
  assert.equal(decide("read", "/proj/.env.example"), "allow")
  assert.equal(decide("read", "/proj/src/.env.example"), "allow")
})

test("effective behavior: the broad allow read * does NOT re-allow .env files", () => {
  // Last-match-wins: deny *.env / *.env.* sit after allow read *.
  assert.equal(decide("read", "/proj/.env"), "deny")
  assert.equal(decide("read", "/proj/.env.example"), "allow")
})
