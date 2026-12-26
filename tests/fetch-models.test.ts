// fetchModels integration tests against a FAKE OpenAI-compatible server.
// HARD RULE: the fake server binds to 127.0.0.1 on an ephemeral port only —
// these tests never touch a real server.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { fetchModels } from "../logic.ts"
import { SERVER_MODELS } from "./fixtures.ts"

const ORIGINAL_KEY = process.env.OPENCODE_REVIEWER_API_KEY

type Mode = "data" | "models" | "empty" | "error" | "malformed"
let mode: Mode = "data"
// Body served while mode === "malformed"; tests set it per case.
let malformedBody: unknown = { data: "not-an-array" }
const requests: Array<{ url?: string; authorization?: string }> = []

const server = http.createServer((req, res) => {
  requests.push({ url: req.url, authorization: req.headers.authorization })
  if (req.url !== "/v1/models") {
    res.writeHead(404, { "content-type": "text/plain" })
    res.end("not found")
    return
  }
  if (mode === "error") {
    res.writeHead(500, { "content-type": "text/plain" })
    res.end("boom")
    return
  }
  if (mode === "malformed") {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(typeof malformedBody === "string" ? malformedBody : JSON.stringify(malformedBody))
    return
  }
  const body = mode === "data" ? { data: SERVER_MODELS } : mode === "models" ? { models: SERVER_MODELS } : {}
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
})

await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const address = server.address()
if (address === null || typeof address === "string") throw new Error("fake server did not bind")
const baseURL = `http://127.0.0.1:${address.port}`

after(() => {
  server.close()
  if (ORIGINAL_KEY === undefined) delete process.env.OPENCODE_REVIEWER_API_KEY
  else process.env.OPENCODE_REVIEWER_API_KEY = ORIGINAL_KEY
})

test("success path: {data:[...]} response shape", async () => {
  mode = "data"
  const models = await fetchModels(baseURL)
  assert.deepEqual(models, SERVER_MODELS)
  // Live-server shape survived the round trip.
  const beta = models.find((m) => m.id === "Beta-13B-Chat")!
  assert.equal(beta.status?.value, "unloaded")
  assert.deepEqual(beta.reasoning?.supported_efforts, ["low", "medium", "high", "max", "xhigh"])
  assert.equal(requests.at(-1)?.url, "/v1/models")
})

test("success path: {models:[...]} response shape", async () => {
  mode = "models"
  const models = await fetchModels(baseURL)
  assert.deepEqual(models, SERVER_MODELS)
})

test("success path: neither data nor models -> []", async () => {
  mode = "empty"
  const models = await fetchModels(baseURL)
  assert.deepEqual(models, [])
})

test("non-OK status throws with the HTTP code", async () => {
  mode = "error"
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned HTTP 500/)
})

test("malformed payload: non-array data/models -> descriptive error", async () => {
  mode = "malformed"
  malformedBody = { data: "nope" }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = { models: { 0: { id: "x" } } }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
})

test("malformed payload: array of non-objects -> descriptive error", async () => {
  mode = "malformed"
  malformedBody = { data: [1, 2, 3] }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = { data: [null, "Beta-13B-Chat"] }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = { models: ["Alpha-7B-Instruct"] }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
})

test("malformed payload: model entry without a string id -> descriptive error", async () => {
  mode = "malformed"
  malformedBody = { data: [{ id: 42 }] }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = { data: [{ name: "no id field" }] }
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
})

test("malformed payload: non-object payload -> descriptive error", async () => {
  mode = "malformed"
  malformedBody = [1, 2] // bare array: not an object with data/models
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = null
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
  malformedBody = '"Beta-13B-Chat"' // JSON string payload, not an object
  await assert.rejects(fetchModels(baseURL), /server \/v1\/models returned a malformed payload/)
})

test("valid payload with extra fields still succeeds", async () => {
  mode = "malformed"
  malformedBody = { object: "list", data: [{ id: "Beta-13B-Chat", owned_by: "local" }] }
  const models = await fetchModels(baseURL)
  assert.deepEqual(models, [{ id: "Beta-13B-Chat", owned_by: "local" }])
})

test("Authorization header present when OPENCODE_REVIEWER_API_KEY is set", async () => {
  mode = "data"
  process.env.OPENCODE_REVIEWER_API_KEY = "test-key-123"
  try {
    await fetchModels(baseURL)
    assert.equal(requests.at(-1)?.authorization, "Bearer test-key-123")
  } finally {
    delete process.env.OPENCODE_REVIEWER_API_KEY
  }
})

test("no Authorization header when OPENCODE_REVIEWER_API_KEY is unset", async () => {
  mode = "data"
  delete process.env.OPENCODE_REVIEWER_API_KEY
  await fetchModels(baseURL)
  assert.equal(requests.at(-1)?.authorization, undefined)
})

test("explicit apiKey param sends the header even when the env var is unset", async () => {
  mode = "data"
  delete process.env.OPENCODE_REVIEWER_API_KEY
  await fetchModels(baseURL, undefined, "param-key-456")
  assert.equal(requests.at(-1)?.authorization, "Bearer param-key-456")
})

test("explicit apiKey param takes precedence over the env var", async () => {
  mode = "data"
  process.env.OPENCODE_REVIEWER_API_KEY = "env-key-789"
  try {
    await fetchModels(baseURL, undefined, "param-key-456")
    assert.equal(requests.at(-1)?.authorization, "Bearer param-key-456")
  } finally {
    delete process.env.OPENCODE_REVIEWER_API_KEY
  }
})

test("abort signal is honored", async () => {
  mode = "data"
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(fetchModels(baseURL, ac.signal))
})
