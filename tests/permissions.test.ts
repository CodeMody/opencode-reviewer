// READ_ONLY_PERMISSIONS tests: deny-first allow-list structure plus a
// last-match-wins simulator (OpenCode's evaluation semantics) to pin the
// effective behavior of the rule list. Posture: read/glob/grep inside the
// project only (no external_directory), credential/secret files denied.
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
})

test("external_directory is NOT allowed (reviewer stays inside the project)", () => {
  assert.ok(
    !rules.some((r) => r.action === "external_directory" && r.effect === "allow"),
    "no external_directory allow rule may exist",
  )
  // The review task supplies the file list; the reviewer works inside the
  // project, so out-of-workspace access falls through to the deny-first default.
  assert.equal(decide("external_directory", "/etc/hosts"), "deny")
  assert.equal(decide("external_directory", "/home/user"), "deny")
})

test("secret deny rules come AFTER the broad allows; .env.example allow is LAST", () => {
  const iAllowRead = rules.findIndex((r) => r.action === "read" && r.resource === "*" && r.effect === "allow")
  const iDenyEnv = rules.findIndex((r) => r.action === "read" && r.resource === "*.env" && r.effect === "deny")
  const iDenyEnvDot = rules.findIndex((r) => r.action === "read" && r.resource === "*.env.*" && r.effect === "deny")
  const iAllowExample = rules.findLastIndex((r) => r.action === "read" && r.resource === "*.env.example" && r.effect === "allow")
  assert.ok(iAllowRead >= 0, "allow read * rule exists")
  assert.ok(iDenyEnv > iAllowRead, ".env deny must follow allow read *")
  assert.ok(iDenyEnvDot > iDenyEnv, "*.env.* deny must follow *.env deny")
  assert.equal(iAllowExample, rules.length - 1, "*.env.example allow must be the last rule (last-match-wins)")
  // Every specific deny rule (other than the deny-first wildcard) sits after
  // the broad allows, so last-match-wins keeps it effective.
  for (const [index, rule] of rules.entries()) {
    if (rule.effect === "deny" && rule.resource !== "*") {
      assert.ok(index > iAllowRead, `deny rule ${rule.resource} must follow allow read *`)
    }
  }
})

test("effective behavior: normal reads allowed, mutations denied", () => {
  assert.equal(decide("read", "/proj/src/app.ts"), "allow")
  assert.equal(decide("read", "/proj/package.json"), "allow")
  assert.equal(decide("read", "/proj/README.md"), "allow")
  assert.equal(decide("read", "/proj/src/identifier.rs"), "allow") // not an SSH key name
  assert.equal(decide("glob", "/proj/**"), "allow")
  assert.equal(decide("grep", "/proj"), "allow")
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

test("effective behavior: credential and secret files are denied", () => {
  // Private keys and key material.
  assert.equal(decide("read", "/proj/certs/server.pem"), "deny")
  assert.equal(decide("read", "/proj/certs/signing.key"), "deny")
  // SSH material.
  assert.equal(decide("read", "/home/user/.ssh/id_rsa"), "deny")
  assert.equal(decide("read", "/home/user/.ssh/id_ed25519"), "deny")
  assert.equal(decide("read", "/home/user/.ssh/config"), "deny")
  assert.equal(decide("read", "/proj/.ssh/known_hosts"), "deny")
  // Cloud credentials and GPG state.
  assert.equal(decide("read", "/home/user/.aws/credentials"), "deny")
  assert.equal(decide("read", "/home/user/.aws/config"), "deny")
  assert.equal(decide("read", "/home/user/.gnupg/secring.gpg"), "deny")
  // Files named like credential stores.
  assert.equal(decide("read", "/proj/src/credentials.ts"), "deny")
  assert.equal(decide("read", "/proj/credentials.json"), "deny")
})

test("effective behavior: the broad allow read * does NOT re-allow secrets", () => {
  // Last-match-wins: every deny pattern sits after allow read *.
  assert.equal(decide("read", "/proj/.env"), "deny")
  assert.equal(decide("read", "/proj/.env.example"), "allow")
  assert.equal(decide("read", "/home/user/.ssh/id_rsa"), "deny")
  assert.equal(decide("read", "/proj/src/app.ts"), "allow")
})

test("grep and glob mirror every secret deny and retain the example exception", () => {
  const readDenies = rules
    .filter((r) => r.action === "read" && r.effect === "deny" && r.resource !== "*")
    .map((r) => r.resource)
  for (const action of ["grep", "glob"]) {
    assert.deepEqual(
      rules.filter((r) => r.action === action && r.effect === "deny" && r.resource !== "*").map((r) => r.resource),
      readDenies,
      `${action} must mirror the read secret patterns`,
    )
    assert.equal(decide(action, "/proj/.env"), "deny")
    assert.equal(decide(action, "/proj/.env.local"), "deny")
    assert.equal(decide(action, "/proj/certs/server.pem"), "deny")
    assert.equal(decide(action, "/home/user/.ssh/id_rsa"), "deny")
    assert.equal(decide(action, "/proj/credentials.json"), "deny")
    assert.equal(decide(action, "/proj/.env.example"), "allow")
    assert.equal(decide(action, "/proj/src/.env.example"), "allow")
    assert.equal(decide(action, "/proj/src/app.ts"), "allow")
  }
})