// Work-digest tests: text/file helpers, extractLastAssistantText, and the REAL
// buildWorkDigest + buildReviewTask pipeline (logic.ts) against a MOCKED session
// API — no OpenCode APIs touched.
import { test } from "node:test"
import assert from "node:assert/strict"
import {
  collectUserTexts,
  collectSnapshotFiles,
  collectChangedFiles,
  extractLastAssistantText,
  buildWorkDigest,
  buildReviewTask,
  REVIEW_COMMAND_MARKER,
} from "../logic.ts"

// ---------------------------------------------------------------------------
// collectUserTexts
// ---------------------------------------------------------------------------

test("collectUserTexts: collects user texts, normalized and trimmed", () => {
  const out = collectUserTexts(
    [
      { type: "user", text: "  fix   the\n  bug  " },
      { type: "assistant", text: "assistant text is not work" },
      { type: "user", text: "second request" },
    ],
    6000,
    400,
  )
  assert.deepEqual(out, ["fix the bug", "second request"])
})

test("collectUserTexts: skips non-user, non-string, empty and whitespace-only", () => {
  const out = collectUserTexts(
    [
      { type: "user", text: 42 },
      { type: "user", text: "" },
      { type: "user", text: "   \n  " },
      null,
      { type: "user" },
      { type: "user", text: "real work" },
    ],
    6000,
    400,
  )
  assert.deepEqual(out, ["real work"])
})

test("collectUserTexts: filters only actual review commands and command metadata", () => {
  const out = collectUserTexts(
    [
      { type: "user", text: "please run the review tool on this project" },
      { type: "user", text: "please run the /review on this project" },
      { type: "user", text: `${REVIEW_COMMAND_MARKER} src` },
      { type: "user", text: "expanded review template", metadata: { command: "review" } },
      { type: "user", text: "expanded review template", metadata: { command: { name: "/review" } } },
      { type: "user", text: "expanded review template", metadata: { type: "command", name: "review" } },
      { type: "user", text: "expanded review template", metadata: { displayText: "/review src" } },
      { type: "user", text: `${REVIEW_COMMAND_MARKER}er is a different command` },
      { type: "user", text: "actual work request" },
    ],
    6000,
    400,
  )
  assert.deepEqual(out, [
    "please run the review tool on this project",
    "please run the /review on this project",
    "/reviewer is a different command",
    "actual work request",
  ])
  assert.equal(REVIEW_COMMAND_MARKER, "/review")
})

test("collectUserTexts: per-message truncation with ellipsis", () => {
  const long = "a".repeat(25)
  const out = collectUserTexts([{ type: "user", text: long }], 6000, 10)
  assert.deepEqual(out, [`${"a".repeat(10)}…`])
  assert.equal(out[0].length, 11) // 10 chars + ellipsis
})

test("collectUserTexts: text exactly perMsg long is NOT truncated", () => {
  const exact = "b".repeat(10)
  const out = collectUserTexts([{ type: "user", text: exact }], 6000, 10)
  assert.deepEqual(out, [exact])
})

test("collectUserTexts: maxTotal cap stops collecting", () => {
  // 3 x 60-char messages, maxTotal 100: after the 2nd (total 120 >= 100) it stops.
  const msgs = Array.from({ length: 3 }, () => ({ type: "user", text: "b".repeat(60) }))
  const out = collectUserTexts(msgs, 100, 1000)
  assert.equal(out.length, 2)
  assert.ok(out.every((t) => t.length === 60))
})

test("collectUserTexts: empty input -> []", () => {
  assert.deepEqual(collectUserTexts([], 6000, 400), [])
})

// ---------------------------------------------------------------------------
// collectSnapshotFiles
// ---------------------------------------------------------------------------

test("collectSnapshotFiles: assistant snapshot.files only", () => {
  const into = new Set<string>()
  collectSnapshotFiles(
    [
      { type: "user", snapshot: { files: ["user-file.ts"] } },
      { type: "assistant", snapshot: { files: ["src/a.ts", "src/b.ts"] } },
      { type: "assistant" },
      { type: "assistant", snapshot: {} },
      { type: "assistant", snapshot: { files: "not-an-array" } },
      { type: "assistant", snapshot: { files: ["ok.ts", "", 42, null] } },
      null,
    ],
    into,
  )
  assert.deepEqual([...into].sort(), ["ok.ts", "src/a.ts", "src/b.ts"])
})

test("collectSnapshotFiles: deduplicates across messages", () => {
  const into = new Set<string>()
  collectSnapshotFiles(
    [
      { type: "assistant", snapshot: { files: ["same.ts"] } },
      { type: "assistant", snapshot: { files: ["same.ts", "other.ts"] } },
    ],
    into,
  )
  assert.deepEqual([...into].sort(), ["other.ts", "same.ts"])
})

test("collectChangedFiles: keeps additional metadata files without duplicate path aliases", () => {
  const into = new Set<string>()
  collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "patch",
            state: {
              status: "completed",
              input: { path: "/project/src/a.ts" },
              metadata: { files: [{ file: "src/a.ts" }, { file: "src/b.ts" }] },
            },
          },
        ],
      },
    ],
    into,
  )
  assert.deepEqual([...into].sort(), ["src/a.ts", "src/b.ts"])
})

test("collectChangedFiles: collects write paths and edit metadata, not reads or failures", () => {
  const into = new Set<string>()
  collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "write",
            state: { status: "completed", input: { path: "/project/new.ts" } },
          },
          {
            type: "tool",
            name: "edit",
            state: {
              status: "completed",
              input: { path: "/project/src/edited.ts" },
              metadata: { files: [{ file: "src/edited.ts", status: "modified" }] },
            },
          },
          {
            type: "tool",
            name: "read",
            state: {
              status: "completed",
              input: { path: "/project/read-only.ts" },
              metadata: { files: [{ file: "read-only-metadata.ts" }] },
            },
          },
          {
            type: "tool",
            name: "edit",
            state: { status: "error", input: { path: "/project/failed.ts" } },
          },
        ],
      },
    ],
    into,
  )
  assert.deepEqual([...into].sort(), ["/project/new.ts", "src/edited.ts"])
})

// ---------------------------------------------------------------------------
// extractLastAssistantText
// ---------------------------------------------------------------------------

test("extractLastAssistantText: joins text parts of the LAST assistant message", () => {
  const msgs = [
    { type: "assistant", content: [{ type: "text", text: "older" }] },
    {
      type: "assistant",
      content: [
        { type: "text", text: "first" },
        { type: "reasoning", text: "hidden" },
        { type: "text", text: "second" },
      ],
    },
  ]
  assert.equal(extractLastAssistantText(msgs), "first\n\nsecond")
})

test("extractLastAssistantText: skips assistants without usable text", () => {
  const msgs = [
    { type: "assistant", content: [{ type: "text", text: "the answer" }] },
    { type: "assistant", content: [{ type: "tool", text: "tool output" }] },
    { type: "assistant", content: [{ type: "text", text: "   " }] },
    { type: "user", text: "ignored" },
  ]
  assert.equal(extractLastAssistantText(msgs), "the answer")
})

test("extractLastAssistantText: no assistant / empty input -> ''", () => {
  assert.equal(extractLastAssistantText([]), "")
  assert.equal(extractLastAssistantText([{ type: "user", text: "hi" }]), "")
  assert.equal(extractLastAssistantText([{ type: "assistant", content: "not-array" }]), "")
})

// ---------------------------------------------------------------------------
// buildWorkDigest (real pipeline from logic.ts, mocked session API)
// ---------------------------------------------------------------------------

function mockSessionApi(
  sessions: Record<string, any[]>,
  children: any[],
  opts: { listError?: boolean; infos?: Record<string, any> } = {},
) {
  const api: any = {
    context: async ({ sessionID }: { sessionID: string }) => {
      if (!(sessionID in sessions)) throw new Error(`no context for ${sessionID}`)
      return sessions[sessionID]
    },
    list: async ({ parentID }: { parentID?: string; limit: number }) => {
      if (opts.listError) throw new Error("list failed")
      if (parentID !== "caller") return { data: [] }
      return { data: children }
    },
  }
  if (opts.infos) {
    api.get = async ({ sessionID }: { sessionID: string }) => opts.infos?.[sessionID]
  }
  return api
}

test("buildWorkDigest: caller requests + snapshot files", async () => {
  const api = mockSessionApi(
    {
      caller: [
        { type: "user", text: "Fix the bug in auth.ts" },
        { type: "assistant", snapshot: { files: ["auth.ts", "util.ts"] } },
      ],
    },
    [],
  )
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.requests, ["Fix the bug in auth.ts"])
  assert.deepEqual(digest.tasks, [])
  assert.deepEqual(digest.files.sort(), ["auth.ts", "util.ts"])
})

test("buildWorkDigest: subagent tasks collected, review children skipped", async () => {
  const api = mockSessionApi(
    {
      caller: [{ type: "user", text: "delegate some work" }],
      c1: [{ type: "user", text: "investigate the flaky test" }],
      c3: [
        { type: "user", text: "review-titled but real work" },
        { type: "assistant", snapshot: { files: ["review-titled.ts"] } },
      ],
      c4: [
        { type: "user", text: "add tests for the digest" },
        { type: "assistant", snapshot: { files: ["digest.test.ts"] } },
      ],
    },
    [
      { id: "c1", agent: "general", title: "Fix bug" },
      { id: "c2", agent: "reviewer", title: "anything" }, // skipped: reviewer agent
      // A "Review:" title alone does NOT classify a session: a normal work
      // agent with that title is regular work and stays in the digest.
      { id: "c3", agent: "general", title: "Review: Alpha-7B" },
      { id: "c4", agent: "general", title: "Add tests" },
      { agent: "general" }, // no id -> skipped
    ],
  )
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.tasks, ["investigate the flaky test", "review-titled but real work", "add tests for the digest"])
  assert.ok(digest.files.includes("digest.test.ts"))
  assert.ok(digest.files.includes("review-titled.ts"))
  const sessionIDs = digest.sessions?.map((session) => session.sessionID)
  assert.ok(sessionIDs?.includes("c3"), "review-titled work session counts")
  assert.ok(!sessionIDs?.includes("c2"), "reviewer-agent session is skipped")
})

test("buildWorkDigest: reviewerAgent parameter selects which agent is a review child", async () => {
  const api = mockSessionApi(
    {
      caller: [{ type: "user", text: "parent work" }],
      custom: [{ type: "assistant", snapshot: { files: ["custom-work.ts"] } }],
      plain: [{ type: "assistant", snapshot: { files: ["plain-work.ts"] } }],
    },
    [
      { id: "custom", agent: "custom-reviewer", title: "Review-ish" },
      { id: "plain", agent: "reviewer", title: "Review: x" },
    ],
  )
  const digest = await buildWorkDigest(api, "caller", "custom-reviewer")
  // "custom-reviewer" is the review child here; the default "reviewer" agent
  // is ordinary work in this configuration.
  assert.deepEqual(digest.sessions?.map((session) => session.sessionID).sort(), ["caller", "plain"])
  assert.ok(digest.files.includes("plain-work.ts"))
  assert.ok(!digest.files.includes("custom-work.ts"))
})

test("buildWorkDigest: attributes complete files and metadata to each session", async () => {
  const followUp = "irrelevant follow-up request"
  const spawnPrompt = "You are a subagent spawned by another session. Do not include this prompt."
  const api = mockSessionApi(
    {
      caller: [
        { type: "user", text: "origin work" },
        { type: "user", text: followUp },
        { type: "assistant", snapshot: { files: ["origin.ts"] } },
      ],
      child: [
        { type: "user", text: spawnPrompt },
        { type: "assistant", snapshot: { files: ["child.ts"] } },
      ],
      second: [{ type: "assistant", snapshot: { files: ["second.ts"] } }],
    },
    [
      {
        id: "child",
        parentID: "caller",
        agent: "general",
        title: "Child implementation",
        location: { directory: "/work/child", workspaceID: "workspace-child" },
        subpath: "src",
      },
      { id: "second", agent: "explore", title: "Second worker", location: { directory: "/work/second" } },
      { id: "review-child", agent: "reviewer", title: "Review: old" },
    ],
    {
      infos: {
        caller: {
          id: "caller",
          agent: "build",
          title: "Originating work",
          location: { directory: "/work" },
        },
      },
    },
  )
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.sessions, [
    {
      sessionID: "caller",
      kind: "origin",
      agent: "build",
      title: "Originating work",
      location: "/work",
      files: ["origin.ts"],
    },
    {
      sessionID: "child",
      kind: "subagent",
      parentID: "caller",
      agent: "general",
      title: "Child implementation",
      location: "/work/child",
      workspaceID: "workspace-child",
      subpath: "src",
      files: ["child.ts"],
    },
    {
      sessionID: "second",
      kind: "subagent",
      parentID: "caller",
      agent: "explore",
      title: "Second worker",
      location: "/work/second",
      files: ["second.ts"],
    },
  ])
  assert.deepEqual(new Set(digest.files), new Set(["origin.ts", "child.ts", "second.ts"]))
  const task = buildReviewTask("caller", digest)
  for (const expected of [
    "originating session caller",
    "Subagent session child",
    "Subagent session second",
    "Agent: general",
    "Title: Child implementation",
    "Location: /work/child",
    "Workspace ID: workspace-child",
    "Subpath: src",
    "    - child.ts",
    "    - second.ts",
  ]) {
    assert.ok(task.includes(expected), expected)
  }
  assert.ok(!task.includes(followUp))
  assert.ok(!task.includes(spawnPrompt))
  assert.ok(!task.includes("review-child"))
})

test("buildWorkDigest: caller context failure -> EMPTY digest (review not started)", async () => {
  const api = mockSessionApi({}, [])
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest, { requests: [], tasks: [], files: [] })
})

test("buildWorkDigest: child list failure is best-effort", async () => {
  const api = mockSessionApi({ caller: [{ type: "user", text: "real request" }] }, [], { listError: true })
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.requests, ["real request"])
  assert.deepEqual(digest.tasks, [])
})

test("buildWorkDigest: child context failure is best-effort", async () => {
  const api = mockSessionApi(
    { caller: [{ type: "user", text: "real request" }] },
    [{ id: "gone", agent: "general", title: "t" }],
  )
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.requests, ["real request"])
  assert.deepEqual(digest.tasks, [])
})

test("buildWorkDigest: no work anywhere -> empty digest", async () => {
  const api = mockSessionApi({ caller: [{ type: "user", text: REVIEW_COMMAND_MARKER }] }, [])
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest, { requests: [], tasks: [], files: [] })
})

test("buildWorkDigest: complete file list is not capped", async () => {
  const many = Array.from({ length: 160 }, (_, i) => `file-${String(i).padStart(3, "0")}.ts`)
  const api = mockSessionApi({ caller: [{ type: "assistant", snapshot: { files: many } }] }, [])
  const digest = await buildWorkDigest(api, "caller")
  assert.equal(digest.files.length, 160)
  assert.equal(digest.files[0], "file-000.ts")
  assert.equal(digest.files.at(-1), "file-159.ts")
})

test("buildWorkDigest: collects nested and paginated child file changes", async () => {
  const sessions: Record<string, any[]> = {
    caller: [{ type: "user", text: "parent history is not review scope" }],
    child: [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "write",
            state: { status: "completed", input: { path: "/project/child.ts" } },
          },
        ],
      },
    ],
    grandchild: [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "edit",
            state: {
              status: "completed",
              input: { path: "/project/src/grandchild.ts" },
              metadata: { files: [{ file: "src/grandchild.ts" }] },
            },
          },
        ],
      },
    ],
    second: [{ type: "assistant", snapshot: { files: ["second.ts"] } }],
  }
  const api = {
    context: async ({ sessionID }: { sessionID: string }) => {
      if (!(sessionID in sessions)) throw new Error(`no context for ${sessionID}`)
      return sessions[sessionID]
    },
    list: async ({ parentID, cursor }: { parentID?: string; cursor?: string; limit: number }) => {
      if (cursor === "page-2") return { data: [{ id: "second", agent: "general" }], cursor: { next: null } }
      if (parentID === "caller") {
        return { data: [{ id: "child", agent: "general" }], cursor: { next: "page-2" } }
      }
      if (parentID === "child") {
        return { data: [{ id: "grandchild", agent: "general" }], cursor: { next: null } }
      }
      return { data: [], cursor: { next: null } }
    },
  }
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(new Set(digest.files), new Set(["/project/child.ts", "src/grandchild.ts", "second.ts"]))
  const task = buildReviewTask("caller", digest)
  assert.ok(!task.includes("parent history is not review scope"))
})

test("buildWorkDigest: pagination retains the parentID filter on every page", async () => {
  const listCalls: Array<{ parentID?: string; cursor?: string; limit: number }> = []
  const sessions: Record<string, any[]> = {
    caller: [{ type: "user", text: "parent work" }],
    child: [{ type: "assistant", snapshot: { files: ["child.ts"] } }],
    second: [{ type: "assistant", snapshot: { files: ["second.ts"] } }],
  }
  const api: any = {
    context: async ({ sessionID }: { sessionID: string }) => {
      if (!(sessionID in sessions)) throw new Error(`no context for ${sessionID}`)
      return sessions[sessionID]
    },
    list: async (arg: { parentID?: string; cursor?: string; limit: number }) => {
      listCalls.push(arg)
      // A realistic server scopes results by parentID: a continuation page
      // that dropped the filter cannot be scoped and returns unrelated
      // sessions.
      if (arg.parentID === undefined) {
        return { data: [{ id: "unrelated", agent: "general" }], cursor: { next: null } }
      }
      if (arg.parentID === "caller") {
        if (arg.cursor === undefined) {
          return { data: [{ id: "child", agent: "general" }], cursor: { next: "page-2" } }
        }
        return { data: [{ id: "second", agent: "general" }], cursor: { next: null } }
      }
      return { data: [], cursor: { next: null } }
    },
  }
  const digest = await buildWorkDigest(api, "caller")
  assert.ok(listCalls.length >= 2, "the mock must exercise at least one continuation page")
  assert.ok(
    listCalls.every((call) => call.parentID !== undefined),
    "every page request must carry the same filters as the first page",
  )
  const continuationPages = listCalls.filter((call) => call.cursor !== undefined)
  assert.ok(continuationPages.length >= 1)
  assert.ok(
    continuationPages.every((call) => call.parentID === "caller"),
    "continuation pages must retain the first page's parentID filter",
  )
  const sessionIDs = digest.sessions?.map((session) => session.sessionID)
  assert.ok(!sessionIDs?.includes("unrelated"), "unrelated sessions must never enter the digest")
  assert.deepEqual(new Set(sessionIDs), new Set(["caller", "child", "second"]))
  assert.ok(digest.files.includes("child.ts"))
  assert.ok(digest.files.includes("second.ts"))
})

test("buildWorkDigest: visits non-review descendants below a review child", async () => {
  const sessions: Record<string, any[]> = {
    caller: [{ type: "user", text: "parent work" }],
    oldReview: [{ type: "assistant", snapshot: { files: ["review-only.ts"] } }],
    worker: [{ type: "assistant", snapshot: { files: ["worker.ts"] } }],
  }
  const api = {
    context: async ({ sessionID }: { sessionID: string }) => {
      if (!(sessionID in sessions)) throw new Error(`no context for ${sessionID}`)
      return sessions[sessionID]
    },
    list: async ({ parentID }: { parentID?: string }) => {
      if (parentID === "caller") {
        return { data: [{ id: "oldReview", agent: "reviewer", title: "Review: old" }] }
      }
      if (parentID === "oldReview") {
        return {
          data: [
            {
              id: "worker",
              agent: "general",
              title: "Worker",
              location: { directory: "/work/worker" },
            },
          ],
        }
      }
      return { data: [] }
    },
  }
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.sessions?.map((session) => session.sessionID), ["caller", "worker"])
  assert.deepEqual(new Set(digest.files), new Set(["worker.ts"]))
  const task = buildReviewTask("caller", digest)
  assert.ok(task.includes("Subagent session worker"))
  assert.ok(task.includes("worker.ts"))
  assert.ok(!task.includes("review-only.ts"))
})

test("buildWorkDigest: legacy child task text is complete but excluded from the prompt", async () => {
  const spawnPrompt = "t".repeat(500)
  const api = mockSessionApi(
    {
      caller: [{ type: "user", text: "parent work" }],
      c1: [{ type: "user", text: spawnPrompt }],
    },
    [{ id: "c1", agent: "general", title: "t" }],
  )
  const digest = await buildWorkDigest(api, "caller")
  assert.equal(digest.tasks.length, 1)
  assert.equal(digest.tasks[0], spawnPrompt)
  const task = buildReviewTask("caller", digest)
  assert.ok(!task.includes(spawnPrompt))
  assert.ok(!task.includes("…"))
})

function collectShellCommands(commands: string[]) {
  const into = new Set<string>()
  const messages = commands.map((command) => ({
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "shell",
        state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
      },
    ],
  }))
  const warnings = collectChangedFiles(messages, into, { projectRoot: "/project" })
  return { warnings, files: [...into].sort() }
}

test("collectChangedFiles: live shell records without files ignore reads and temporary output", () => {
  const root = "/home/testuser"
  const plugin = ".config/opencode/plugins/opencode-reviewer"
  const into = new Set<string>()
  const warnings = collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "npm test", workdir: `${root}/${plugin}` },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "ls -la /tmp 2>/dev/null && find /tmp -name '*.json' 2>/dev/null | head -100", workdir: root },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "git status --short 2>&1 || true", workdir: root },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "echo diagnostic &> /tmp/opencode/stderr.log", workdir: root },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "opencode api session.list > /tmp/opencode/live-sessions.json", workdir: root },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "rm -f /tmp/opencode/one.json /tmp/opencode/two.json" },
              metadata: { exit: 0 },
            },
          },
          {
            type: "tool",
            name: "shell",
            state: {
              status: "completed",
              input: { command: "npm install --save-exact @opencode/plugin@2.6.7", workdir: `${root}/${plugin}` },
              metadata: { exit: 0 },
            },
          },
        ],
      },
    ],
    into,
    { projectRoot: root },
  )
  assert.equal(warnings, 0)
  assert.deepEqual([...into].sort(), [
    `${plugin}/package-lock.json`,
    `${plugin}/package.json`,
  ])
})

test("collectChangedFiles: unresolved non-temporary shell mutations warn instead of disappearing", () => {
  const into = new Set<string>()
  const messages = [
    {
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo data > $OUTPUT", workdir: "/project" },
            metadata: { exit: 0 },
          },
        },
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo data > /outside/project-file.txt", workdir: "/project" },
            metadata: { exit: 0 },
          },
        },
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "node -e \"require('fs').writeFileSync(process.argv[1], 'x')\" generated.ts", workdir: "/project" },
            metadata: { exit: 0 },
          },
        },
        {
          type: "tool",
          name: "shell",
          state: {
            status: "completed",
            input: { command: "echo data > src/generated.ts", workdir: "/project" },
            metadata: { exit: 0 },
          },
        },
      ],
    },
  ]
  const warnings = collectChangedFiles(messages, into, { projectRoot: "/project" })
  assert.equal(warnings, 3)
  assert.deepEqual([...into], ["src/generated.ts"])
})

test("collectChangedFiles: common mutating command forms warn instead of being silently ignored", () => {
  const into = new Set<string>()
  const commands = [
    "git apply changes.patch",
    "git checkout -b feature",
    "git switch main",
    "git restore src/a.ts",
    "pip install requests",
    "yarn --silent add lodash", // options before the action: no safe attribution
    "python build.py",
    "python3 tools/deploy.py",
    "node server.js",
    "./script.sh",
    "bash scripts/run.sh",
  ]
  const messages = commands.map((command) => ({
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "shell",
        state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
      },
    ],
  }))
  const warnings = collectChangedFiles(messages, into, { projectRoot: "/project" })
  // Each form is a potential mutation whose changed files cannot be attributed
  // from the command alone — it must surface as a warning, not disappear.
  assert.equal(warnings, commands.length)
  assert.deepEqual([...into], [])
})

test("collectChangedFiles: package-manager installs attribute manifest and lockfile", () => {
  const cases: Array<[string, string[]]> = [
    ["npm install", ["package.json", "package-lock.json"]],
    ["pnpm install", ["package.json", "pnpm-lock.yaml"]],
    ["yarn install", ["package.json", "yarn.lock"]],
    ["bun install", ["package.json", "bun.lock"]],
  ]
  for (const [command, expected] of cases) {
    const into = new Set<string>()
    const warnings = collectChangedFiles(
      [
        {
          type: "assistant",
          content: [
            {
              type: "tool",
              name: "shell",
              state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
            },
          ],
        },
      ],
      into,
      { projectRoot: "/project" },
    )
    assert.equal(warnings, 0, command)
    assert.deepEqual([...into].sort(), [...expected].sort(), command)
  }
})

test("collectChangedFiles: read-only command forms still produce no warnings", () => {
  const into = new Set<string>()
  const commands = [
    "git status",
    "git log --oneline -5",
    "git diff",
    "python --version",
    "node --version",
    "bash -c \"echo hi\"", // inline code, not a script path
    "node -e \"console.log(1)\"",
    "npm test",
    "pip list",
    "ls -la",
  ]
  const messages = commands.map((command) => ({
    type: "assistant",
    content: [
      {
        type: "tool",
        name: "shell",
        state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
      },
    ],
  }))
  const warnings = collectChangedFiles(messages, into, { projectRoot: "/project" })
  assert.equal(warnings, 0)
  assert.deepEqual([...into], [])
})

test("collectChangedFiles: inline interpreter writes are attributed or warned", () => {
  const literal = collectShellCommands([
    `python -c "from pathlib import Path; Path('src/inline.py').write_text('x')"`,
    `node -e "require('fs').writeFileSync('src/inline.js', 'x')"`,
    `ruby -e "File.write('src/inline.rb', 'x')"`,
    `bash -c "echo x > src/inline.sh"`,
    `bash -c "rm src/inline-remove.sh"`,
  ])
  assert.equal(literal.warnings, 0)
  assert.deepEqual(literal.files, [
    "src/inline-remove.sh",
    "src/inline.js",
    "src/inline.py",
    "src/inline.rb",
    "src/inline.sh",
  ])

  const dynamic = collectShellCommands([
    `node -e "require('fs').renameSync('src/a.ts', 'src/b.ts')"`,
    `python -c "import os; os.rename('src/a.py', 'src/b.py')"`,
    `python -c "import os; os.system('echo x > src/system.py')"`,
    `bash -c "echo x > $OUTPUT"`,
    `bash -c "eval 'rm src/eval.sh'"`,
    `find . -delete`,
  ])
  assert.equal(dynamic.warnings, 6)
  assert.deepEqual(dynamic.files, [])
})

test("collectChangedFiles: interpreter module, stdin, and subcommand execution warn", () => {
  const commands = [
    "python script",
    `python3.11 -c "import os; os.rename('src/a.py', 'src/b.py')"`,
    "deno run src/run.ts",
    `node --require ./setup.js -e "console.log(1)"`,
    "python -",
    "bash -s",
    `ruby -r ./setup.rb -e "puts 'hi'"`,
    `perl -MStrict -e "print 'hi'"`,
  ]
  const result = collectShellCommands(commands)
  assert.equal(result.warnings, commands.length)
  assert.deepEqual(result.files, [])
})

test("collectChangedFiles: harmless inline interpreter code stays quiet", () => {
  const result = collectShellCommands([
    `python -c "print('hello')"`,
    `python -c "print(1 > 0)"`,
    `node -e "console.log(1)"`,
    `node -e "if (1 > 0) console.log('ok')"`,
    `ruby -e "puts 'hello'"`,
    `php -r "echo 'hello';"`,
    `bash -c "echo hi"`,
  ])
  assert.equal(result.warnings, 0)
  assert.deepEqual(result.files, [])
})

test("collectChangedFiles: multiline scripts analyze every command", () => {
  const into = new Set<string>()
  const command = [
    "echo start",
    "git status --short",
    "sed -i 's/x/y/' src/patched.ts",
    "rm -f src/deleted.ts",
    "echo done > src/out.txt",
  ].join("\n")
  const warnings = collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "shell",
            state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
          },
        ],
      },
    ],
    into,
    { projectRoot: "/project" },
  )
  assert.equal(warnings, 0)
  assert.deepEqual([...into].sort(), ["src/deleted.ts", "src/out.txt", "src/patched.ts"])
})

test("collectChangedFiles: multiline script warns about an unattributable later command", () => {
  const into = new Set<string>()
  const command = "git status\ngit apply patch.diff\necho ok"
  const warnings = collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "shell",
            state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
          },
        ],
      },
    ],
    into,
    { projectRoot: "/project" },
  )
  assert.equal(warnings, 1)
  assert.deepEqual([...into], [])
})

test("collectChangedFiles: heredoc bodies stay masked in multiline scripts", () => {
  const into = new Set<string>()
  // The here-document body must never be parsed as commands; the line after
  // the delimiter is analyzed normally.
  const command = "cat <<EOF\nrm -rf /should/not/parse\nEOF\nsed -i 's/a/b/' src/real.ts"
  const warnings = collectChangedFiles(
    [
      {
        type: "assistant",
        content: [
          {
            type: "tool",
            name: "shell",
            state: { status: "completed", input: { command, workdir: "/project" }, metadata: { exit: 0 } },
          },
        ],
      },
    ],
    into,
    { projectRoot: "/project" },
  )
  assert.equal(warnings, 0)
  assert.deepEqual([...into], ["src/real.ts"])
})

test("buildWorkDigest: full export restores live edit and shell records omitted by compacted context", async () => {
  const root = "/home/testuser"
  const plugin = ".config/opencode/plugins/opencode-reviewer"
  const spawnPrompt = "subagent spawn message must stay out of the reviewer prompt"
  const exported: Record<string, any> = {
    caller: {
      data: {
        messages: [
          { id: "caller-user", type: "user", text: "origin request" },
          {
            type: "assistant",
            content: [
              {
                type: "tool",
                name: "shell",
                state: {
                  status: "completed",
                  input: { command: "opencode api session.list > /tmp/opencode/origin.json", workdir: root },
                  metadata: { exit: 0 },
                },
              },
            ],
          },
        ],
      },
    },
    worker: {
      data: {
        messages: [
          { id: "worker-user", type: "user", text: spawnPrompt },
          {
            type: "assistant",
            content: [
              {
                type: "tool",
                name: "shell",
                state: {
                  status: "completed",
                  input: { command: "npm install --save-exact @opencode/plugin@2.6.7", workdir: `${root}/${plugin}` },
                  metadata: { exit: 0 },
                },
              },
              {
                type: "tool",
                name: "edit",
                state: {
                  status: "completed",
                  input: { path: `${root}/${plugin}/tests/matching.test.ts` },
                  metadata: {
                    files: [{ file: `${plugin}/tests/matching.test.ts`, status: "modified" }],
                    truncated: false,
                  },
                },
              },
              {
                type: "tool",
                name: "edit",
                state: {
                  status: "completed",
                  input: { path: `${root}/${plugin}/tests/effort.test.ts` },
                  metadata: {
                    files: [{ file: `${plugin}/tests/effort.test.ts`, status: "modified" }],
                    truncated: false,
                  },
                },
              },
            ],
          },
        ],
      },
    },
  }
  const compacted: Record<string, any[]> = {
    caller: [{ type: "user", text: "origin request" }],
    worker: [{ type: "assistant", snapshot: { files: ["compacted-only.ts"] } }],
  }
  const exportCalls: string[] = []
  const api: any = {
    export: async ({ sessionID }: { sessionID: string }) => {
      exportCalls.push(sessionID)
      return exported[sessionID]
    },
    context: async ({ sessionID }: { sessionID: string }) => compacted[sessionID],
    list: async ({ parentID }: { parentID?: string }) => ({
      data: parentID === "caller" ? [{ id: "worker", agent: "general", location: { directory: root } }] : [],
    }),
    get: async () => ({ id: "caller", agent: "build", location: { directory: root } }),
    diff: async () => ({ data: [] }),
  }
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(exportCalls.sort(), ["caller", "worker"])
  const worker = digest.sessions?.find((session) => session.sessionID === "worker")
  assert.deepEqual(worker?.files.sort(), [
    `${plugin}/package-lock.json`,
    `${plugin}/package.json`,
    `${plugin}/tests/effort.test.ts`,
    `${plugin}/tests/matching.test.ts`,
  ])
  assert.equal(worker?.shellWarnings, undefined)
  assert.ok(!digest.files.includes("compacted-only.ts"))
  const task = buildReviewTask("caller", digest)
  assert.ok(task.includes("Subagent session worker"))
  assert.ok(task.includes(`${plugin}/tests/matching.test.ts`))
  assert.ok(task.includes(`${plugin}/tests/effort.test.ts`))
  assert.ok(task.includes(`${plugin}/package.json`))
  assert.ok(!task.includes(spawnPrompt))
  assert.ok(!task.includes("/tmp/opencode"))
})

test("buildWorkDigest: export failure falls back to context", async () => {
  const api: any = {
    export: async () => {
      throw new Error("export unavailable")
    },
    context: async () => [{ type: "user", text: "context request" }],
    list: async () => ({ data: [] }),
  }
  const digest = await buildWorkDigest(api, "caller")
  assert.deepEqual(digest.requests, ["context request"])
})

// ---------------------------------------------------------------------------
// buildReviewTask
// ---------------------------------------------------------------------------

test("buildReviewTask: names the originating session and excludes history and spawn prompts", () => {
  const followUp = "an irrelevant follow-up request"
  const spawnPrompt = "You are a subagent spawned by another session. Do not include this prompt."
  const task = buildReviewTask(
    "sess-origin",
    {
      requests: [followUp],
      tasks: [spawnPrompt],
      files: ["src/a.ts", "src/b.ts"],
    },
    "focus on audio",
  )
  assert.ok(task.includes("originating session sess-origin"))
  assert.ok(task.includes("all files added or edited"))
  assert.ok(task.includes("Complete set of files added/edited"))
  assert.ok(task.includes("- src/a.ts"))
  assert.ok(task.includes("- src/b.ts"))
  assert.ok(task.includes("Review focus: focus on audio"))
  assert.ok(!task.includes(followUp))
  assert.ok(!task.includes(spawnPrompt))
  assert.ok(!task.includes("What the session was asked to do"))
  assert.ok(!task.includes("Subagent tasks performed"))
})

test("buildReviewTask: includes long paths and every file without truncation", () => {
  const longPath = `src/${"x".repeat(500)}.ts`
  const files = [
    ...Array.from({ length: 160 }, (_, i) => `file-${String(i).padStart(3, "0")}.ts`),
    longPath,
  ]
  const task = buildReviewTask("sess-origin", { files })
  assert.ok(task.includes(longPath))
  assert.ok(task.includes("- file-159.ts"))
  assert.ok(!task.includes("…"))
})
