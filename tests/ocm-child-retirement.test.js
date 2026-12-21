import { test, expect } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { groupsFor, project, withStepMeters, ContextStore, atomic } from "../src/ocm.js"

const session = { id: "ses_parent", model: { providerID: "fixture", id: "model" } }
const user = { id: "u", type: "user", text: "goal" }
const call = (id, child = "ses_child", at = 10, input = {}) => ({
  type: "tool",
  id,
  name: "subagent",
  time: { completed: at },
  state: {
    status: "completed",
    metadata: { sessionID: child, status: "running" },
    input,
    content: [{ type: "text", text: "child=" + child }],
  },
})
const step = (id, ...content) => ({
  id,
  type: "assistant",
  model: session.model,
  time: { completed: 1 },
  finish: "tool-calls",
  tokens: { input: 123, cache: { read: 100 } },
  content,
})
const report = (id, child = "ses_child", at = 30, terminal = true) => ({
  id,
  type: "synthetic",
  time: { created: at },
  metadata: { source: "subagent", childID: child, state: "completed" },
  text:
    '<background-result kind="subagent" sessionID="' +
    child +
    '" state="' +
    (terminal ? "completed" : "running") +
    '" description="fixture">\nREPORT_' +
    id +
    (terminal ? "" : "\n\nBackground work still running:\n- shell") +
    "\n</background-result>",
})
const lower = (rows) =>
  rows.flatMap((r) =>
    r.type === "assistant"
      ? [
          {
            id: r.id,
            role: "assistant",
            content: r.content.map((t) => ({
              type: "tool-call",
              id: t.id,
              name: t.name,
              input: t.state.input,
            })),
          },
          ...r.content.map((t) => ({
            role: "tool",
            content: [
              {
                type: "tool-result",
                id: t.id,
                name: t.name,
                result: { type: "text", value: t.state.content?.[0]?.text ?? "result" },
              },
            ],
          })),
        ]
      : [{ id: r.id, role: "user", content: [{ type: "text", text: r.text }] }],
  )
const snapshot = (idle = 20, busy = 1, parentID = session.id) =>
  new Map([
    ["ses_child", { id: "ses_child", parentID, time: { idle, busy } }],
    ["ses_second", { id: "ses_second", parentID, time: { idle, busy } }],
  ])
const groups = (rows, children = snapshot(), accepted = new Set(), messages = lower(rows)) =>
  groupsFor(messages, rows, { parentID: session.id, children, accepted })
const ids = (...args) => groups(...args).map((g) => g.id)

test("independent launch and report; multiple settled children and ordinary tools", () => {
  const ordinary = {
    ...call("z"),
    name: "shell",
    state: {
      status: "completed",
      input: { command: "echo fixture" },
      content: [{ type: "text", text: "done" }],
      metadata: {},
    },
  }
  const rows = [
    user,
    step("a", call("c1"), call("c2", "ses_second"), ordinary),
    report("n1"),
    report("n2", "ses_second"),
  ]
  expect(ids(rows)).toEqual(["a", "n1", "n2"])
  expect(project(lower(rows), groups(rows), { exclude: ["a"], notes: "" }).map((x) => x.id)).toEqual([
    "u",
    "n1",
    "n2",
  ])
  expect(
    project(lower(rows), groups(rows), { exclude: ["n1"], notes: "" })
      .filter((x) => x.role === "assistant")
      .map((x) => x.id),
  ).toEqual(["a"])
  expect(project(lower(rows), groups(rows), { exclude: [], notes: "" })).toEqual(lower(rows))
  expect(withStepMeters(lower(rows), rows, groups(rows))).toEqual(lower(rows))
})

test("active child, partial report, stale report and missing/wrong child stay protected", () => {
  const rows = [user, step("a", call("c1")), report("n")]
  expect(ids(rows, snapshot(20, 25))).toEqual(["n"])
  expect(ids(rows, new Map())).toEqual(["n"])
  expect(ids(rows, snapshot(20, 1, "ses_wrong"))).toEqual(["n"])
  expect(ids([user, step("a", call("c1")), report("p", "ses_child", 30, false)])).toEqual([])
  expect(ids([user, step("a", call("c1")), report("n", "ses_child", 15)], snapshot(20, 1))).toEqual(["n"])
  expect(ids([user, step("a", call("c1", "ses_child", 25)), report("n")])).toEqual(["n"])
  expect(ids([...rows, report("p", "ses_child", 35, false)])).toEqual(["n"])
  const missing = call("c1")
  delete missing.state.metadata
  expect(ids([user, step("a", missing), report("n")])).toEqual(["n"])
  const staged = snapshot()
  staged.get("ses_child").revert = { messageID: "old" }
  expect(ids(rows, staged)).toEqual(["n"])
})

test("resumed child: confirmed older receipt stays excluded, new active receipt does not", () => {
  const rows = [
    user,
    step("a", call("c1")),
    report("n"),
    step("b", call("c2", "ses_child", 50, { sessionID: "ses_child" })),
  ]
  expect(ids(rows, snapshot(20, 40), new Set(["a"]))).toEqual(["a", "n"])
  expect(ids([...rows, report("late", "ses_child", 60)], snapshot(20, 40), new Set(["a"]))).toEqual([
    "a",
    "n",
    "late",
  ])
  expect(ids([...rows, report("late", "ses_child", 60)], snapshot(70, 40), new Set(["a"]))).toEqual([
    "a",
    "n",
    "late",
  ])
  expect(ids([...rows, report("n2", "ses_child", 80)], snapshot(70, 40), new Set(["a"]))).toEqual([
    "a",
    "n",
    "b",
    "n2",
  ])
  expect(ids(rows, new Map(), new Set(["a"]))).toEqual(["a", "n"])
})

test("all tools must be settled, actual lowered pairs and delivered report complete, other async protected", () => {
  const rows = [user, step("a", call("c1"), call("c2", "ses_second")), report("n")]
  expect(ids(rows)).toEqual(["n"])
  const complete = [...rows, report("n2", "ses_second")]
  const m = lower(complete)
  expect(
    ids(
      complete,
      snapshot(),
      new Set(),
      m.filter((_, i) => i !== 2),
    ),
  ).toEqual(["n", "n2"])
  expect(ids(complete, snapshot(), new Set(), [...m, m[2]])).toEqual(["n", "n2"])
  expect(ids(complete, snapshot(), new Set(), m.slice(0, -1))).toEqual(["n"])
  const changed = structuredClone(m)
  changed.at(-1).content[0].text = "altered"
  expect(ids(complete, snapshot(), new Set(), changed)).toEqual(["n"])
  const mixed = [
    user,
    step("a", call("c1"), {
      ...call("s"),
      name: "shell",
      state: {
        status: "completed",
        input: { background: true },
        metadata: { status: "running", shellID: "sh_test" },
      },
    }),
    report("n"),
  ]
  expect(ids(mixed)).toEqual(["n"])
  const wrong = [user, step("a", call("c1", "ses_child", 10, { sessionID: "ses_wrong" })), report("n")]
  expect(ids(wrong)).toEqual(["n"])
})

test("existing state and archive acceptance: independent records, restart and rejected edit", () => {
  const root = mkdtempSync(join(tmpdir(), "ocm-child-fixture-"))
  try {
    const store = new ContextStore(root),
      dir = join(root, session.id)
    const rows = [user, step("a", call("c1")), report("n")]
    const event = (rs, children = snapshot()) => ({
      model: session.model,
      messages: lower(rs),
      ocmChildren: children,
    })
    const edit = (exclude) => {
      const draft = JSON.parse(readFileSync(join(dir, "memory.json"), "utf8"))
      atomic(join(dir, "memory.json"), { ...draft, exclude })
    }
    store.prepare(session, rows, event(rows), "primary")
    edit(["n"])
    store.prepare(session, rows, event(rows), "primary")
    const answer = step("ok")
    answer.finish = "stop"
    const settled = [...rows, answer]
    store.finish(session, settled)
    store.prepare(session, settled, event(settled), "primary")
    edit(["n", "a"])
    store.prepare(session, settled, event(settled), "primary")
    expect(store.reject(session.id)).toBe(true)
    expect(JSON.stringify(store.prepare(session, settled, event(settled), "primary").messages)).toContain(
      '"id":"a"',
    )
    edit(["n", "a"])
    store.prepare(session, settled, event(settled), "primary")
    const accepted = [...settled, { ...answer, id: "ok2" }]
    store.finish(session, accepted)
    const index = readFileSync(join(dir, "archive", "index.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse)
    expect(index.map((e) => e.messageIDs)).toEqual([["n"], ["a"]])
    expect(readFileSync(join(dir, "archive", "blocks", "a.txt"), "utf8")).toContain("ses_child")
    const resumed = [...accepted, step("b", call("c2", "ses_child", 50, { sessionID: "ses_child" }))]
    const restarted = new ContextStore(root)
    const result = restarted.prepare(session, resumed, event(resumed, snapshot(20, 40)), "primary")
    expect(JSON.stringify(result.messages)).not.toContain('"id":"a"')
    expect(JSON.stringify(result.messages)).toContain('"id":"b"')
    edit(["n"])
    const restored = restarted.prepare(session, resumed, event(resumed, snapshot(20, 40)), "primary")
    expect(JSON.stringify(restored.messages)).toContain('"id":"a"')
    expect(
      readFileSync(join(dir, "archive", "index.jsonl"), "utf8")
        .trim()
        .split("\n").length,
    ).toBe(2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
