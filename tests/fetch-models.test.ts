// fetchModels integration tests against a FAKE OpenAI-compatible server.
// HARD RULE: the fake server binds to 127.0.0.1 on an ephemeral port only —
// these tests never touch a real server.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { fetchModels } from "../logic.ts"
import { SERVER_MODELS } from "./fixtures.ts"

const ORIGINAL_KEY = process.env.OPENCODE_REVIEWER_API_KEY

type Mode = "data" | "models" | "empty" | "error"
let mode: Mode = "data"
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

test("abort signal is honored", async () => {
  mode = "data"
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(fetchModels(baseURL, ac.signal))
})
