import { test, expect } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ContextStore,
  atomic,
  checkpointRecords,
  groupIndices,
  groupsFor,
  project,
  withStepMeters,
} from "../src/ocm.js"
import { ColdArchive } from "../src/ocm-archive.js"

const model = { providerID: "fixture", id: "model", variant: "medium" }
const session = { id: "ses_fixture", model }
const user = { id: "u", type: "user", text: "user intent" }
const text = (id, body, role = "user") => ({ id, role, content: [{ type: "text", text: body }] })
const launch = (id, name, metadata, input = {}) => ({
  id,
  type: "assistant",
  time: { completed: 1 },
  finish: "tool-calls",
  model,
  tokens: { input: 123, cache: { read: 456 } },
  content: [{ type: "tool", id: id + "-call", name, state: { status: "completed", metadata, input } }],
})
const shellStart = (id = "a", shellID = "sh_fixture", background = true) =>
  launch(id, "shell", { status: "running", shellID }, { background })
const together = (first, ...others) => ({
  ...first,
  content: [first, ...others].flatMap((r) => r.content),
})
const childStart = (id = "a", followup = false) =>
  launch(
    id,
    "subagent",
    { status: "running", sessionID: "ses_child" },
    followup ? { sessionID: "ses_child" } : {},
  )
const shellNotice = (id = "n", state = "completed", shellID = "sh_fixture") => ({
  id,
  type: "synthetic",
  metadata: { source: "shell", shellID, jobID: "job_fixture", state },
  text: `<background-result kind="shell" id="job_fixture" state="${state}" command="echo > file; echo 'a'">\nSHELL_RESULT_${id}\n</background-result>`,
})
const childNotice = (id = "n", state = "completed", headerState = state) => ({
  id,
  type: "synthetic",
  metadata: { source: "subagent", childID: "ses_child", state },
  text: `<background-result kind="subagent" sessionID="ses_child" state="${headerState}" description="child">\nCHILD_RESULT_${id}\n</background-result>`,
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
                result: { type: "text", value: "LAUNCH_" + r.id },
              },
            ],
          })),
        ]
      : [text(r.id, r.text)],
  )
const eligible = (rows) => groupsFor(lower(rows), rows)
const hide = (rows, ids) => project(lower(rows), eligible(rows), { exclude: ids, notes: "" })
const has = (x, s) => JSON.stringify(x).includes(s)

test("completed shell retires its complete pair and separate notification, not intervening user messages", () => {
  const rows = [user, shellStart(), { id: "u2", type: "user", text: "USER_2" }, shellNotice()]
  const g = eligible(rows)
  expect(g.map((x) => x.id)).toEqual(["a"])
  expect(g[0].notices).toEqual([4])
  expect(g[0].bytes).toBe(Buffer.byteLength(JSON.stringify([...lower(rows).slice(1, 3), lower(rows)[4]])))
  expect(hide(rows, ["a"])).toEqual([text("u", "user intent"), text("u2", "USER_2")])
  expect(hide(rows, [])).toEqual(lower(rows))
})

const batch = () =>
  together(
    shellStart(),
    launch("fg", "shell", { status: "completed" }, { command: "echo foreground" }),
    shellStart("timeout", "sh_timeout", false),
  )
const timeoutNotice = () => shellNotice("timeout-result", "cancelled", "sh_timeout")

test("parallel shells retire atomically in delivery order, preserving interleaved groups and users", () => {
  const u2 = { id: "u2", type: "user", text: "keep this" }
  const other = shellStart("other", "sh_other")
  const done = shellNotice("other-result", "completed", "sh_other")
  const rows = [user, batch(), other, timeoutNotice(), u2, done, shellNotice("n", "error")]
  const messages = lower(rows)
  const groups = eligible(rows)
  expect(groups.map(groupIndices)).toEqual([
    [1, 2, 3, 4, 7, 10],
    [5, 6, 9],
  ])
  expect(groups[0].notices).toEqual([7, 10])
  expect(groups[0].bytes).toBe(Buffer.byteLength(JSON.stringify(lower([rows[1], rows[3], rows[6]]))))
  expect(hide(rows, ["a"])).toEqual(lower([user, other, u2, done]))
  expect(hide(rows, ["other"])).toEqual(lower([user, rows[1], rows[3], u2, rows[6]]))
  expect(hide(rows, ["a", "other"])).toEqual(lower([user, u2]))
  expect(hide(rows, [])).toEqual(messages)
  expect(withStepMeters(messages, rows)).toEqual(messages)
  const partial = rows.slice(0, -1)
  expect(eligible(partial).map((g) => g.id)).toEqual(["other"])
  expect(hide(partial, ["a"])).toEqual(lower(partial))
  expect(withStepMeters(lower(partial), partial)).toEqual(lower(partial))
})

test("duplicate launches or notices anywhere invalidate even a previously matched shell", () => {
  const malformed = shellNotice("bad")
  malformed.text = "malformed"
  const running = shellStart("still-running")
  running.content[0].state.status = "running"
  for (const history of [
    [shellStart(), shellNotice(), shellNotice("second")],
    [shellNotice("prior"), shellStart(), shellNotice()],
    [shellStart(), shellNotice(), malformed],
    [shellStart(), malformed, shellNotice()],
    [shellStart(), shellNotice(), shellStart("again")],
    [shellStart(), shellNotice(), shellStart("again"), shellNotice("second")],
    [running, shellStart(), shellNotice()],
    [shellStart(), shellNotice(), launch("other", "unknown", { shellID: "sh_fixture" })],
    [together(shellStart(), shellStart("again")), shellNotice()],
    [batch(), shellNotice(), timeoutNotice(), shellNotice("late", "error", "sh_timeout")],
  ]) {
    const rows = [user, ...history]
    expect(eligible(rows)).toEqual([])
    expect(hide(rows, ["a", "again"])).toEqual(lower(rows))
    expect(checkpointRecords(null, rows).map((r) => r.entry.messageIDs)).toEqual(rows.map((r) => [r.id]))
  }
  // Duplicate evidence in canonical history is enough even if only one copy is lowered.
  const rows = [user, shellStart(), shellNotice()]
  for (const duplicate of [shellNotice(), shellNotice("second"), shellStart(), shellStart("again")])
    expect(groupsFor(lower(rows), [...rows, duplicate])).toEqual([])
})

test("unproven or mixed operations fail closed; child reports stay independent", () => {
  for (const extra of [
    childStart("child"),
    launch("remote", "remote", {}, { background: true }),
    launch("unknown", "shell", { status: "running" }),
    launch("unknown", "shell", { status: "unknown" }),
    launch("unknown", "shell", { background: true }),
    shellStart("unknown", "sh_unknown"),
  ]) {
    const rows = [user, together(shellStart(), extra), shellNotice(), childNotice("report")]
    const blocked = new Map()
    const groups = groupsFor(lower(rows), rows, { blocked, accepted: new Set(["a"]) })
    expect(groups.map((g) => g.id)).toEqual(["report"])
    expect(["unsupported-operation", "unverified-shell-notice", "missing-shell-notice"]).toContain(
      blocked.get(1),
    )
  }
  for (const change of [
    (r) => (r[1].error = { message: "failure" }),
    (r) => (r[1].content[1].state.status = "running"),
    (r) => (r[1].content[0].state.input.background = "invalid"),
    (r) => (r[1].content[2].state.status = "error"),
    (r) => (r[2].metadata.state = "running"),
    (r) => (r[2].text = "truncated"),
    (r) => (r[2].id = r[3].id),
    (r) => (r[2].metadata.shellID = "other"),
    (r) => (r[2].metadata.shellID = r[1].content[2].state.metadata.shellID = ""),
    (r) => r.splice(1, 0, ...r.splice(2, 1)),
  ]) {
    const rows = [user, batch(), timeoutNotice(), shellNotice()]
    change(rows)
    expect(eligible(rows)).toEqual([])
    expect(hide(rows, ["a"])).toEqual(lower(rows))
  }
})

test("every lowered pair and delivery must be unique, complete and attributable to the batch", () => {
  const rows = [user, batch(), timeoutNotice(), shellNotice()]
  for (const change of [
    (m) => m.splice(3, 1),
    (m) => {
      m[1].content.splice(1, 1)
      m.splice(3, 1)
    },
    (m) => (m[1].content[1].id = m[3].content[0].id = "wrong"),
    (m) => delete m[3].content[0].result,
    (m) => delete m[1].content[1].input,
    (m) => (m[3].content[0].name = "other"),
    (m) => (m[1].content[1].name = "other"),
    (m) => m[1].content.push(...m.splice(3, 1)[0].content),
    (m) => m.push(m[3]),
    (m) => m[3].content.push({ type: "text", text: "keep" }),
  ]) {
    const messages = lower(rows)
    change(messages)
    const blocked = new Map()
    expect(groupsFor(messages, rows, { blocked })).toEqual([])
    expect([...blocked]).toEqual([[1, "incomplete-pairs"]])
  }
  for (const change of [
    (m) => m.splice(5, 1),
    (m) => m.push(m[5]),
    (m) => (m[5].content[0].text = "altered"),
    (m) => (m[5].role = "system"),
    (m) => m.splice(1, 0, ...m.splice(5, 1)),
  ]) {
    const messages = lower(rows)
    change(messages)
    const blocked = new Map()
    expect(groupsFor(messages, rows, { blocked })).toEqual([])
    expect(blocked.get(messages.findIndex((m) => m.id === "a"))).toBe("invalid-shell-delivery")
  }
})

test("active, moved-to-background and uncorrelated shell jobs remain protected until terminal delivery", () => {
  expect(eligible([user, shellStart()])).toEqual([])
  expect(eligible([user, shellStart(), shellNotice("other", "completed", "sh_other")])).toEqual([])
  const moved = shellStart("a", "sh_fixture", false)
  expect(eligible([user, moved])).toEqual([])
  expect(eligible([user, moved, shellNotice()]).length).toBe(1)
  const n = shellNotice()
  delete n.metadata.jobID
  n.text = "The following shell command was executed by the user:\n" + n.text
  expect(eligible([user, shellStart(), n])).toEqual([])
})

test("native terminal errors/cancellations qualify but user and unrelated synthetic text do not", () => {
  for (const state of ["error", "cancelled"]) {
    expect(eligible([user, shellStart(), shellNotice("n", state)]).length).toBe(1)
    expect(eligible([user, childStart(), childNotice("n", state)]).map((g) => g.id)).toEqual(["n"])
  }
  for (const state of ["error", "cancelled"]) {
    const n = childNotice("partial-error", state)
    n.text = n.text.replace(
      "\n</background-result>",
      "\n\nBackground work still running:\n- shell (sh_live): running\n</background-result>",
    )
    expect(eligible([user, childStart(), n])).toEqual([])
    expect(eligible([user, childStart(), n, childNotice("later")]).map((g) => g.id)).toEqual(["later"])
  }
  const n = shellNotice()
  n.text = "arbitrary synthetic output"
  expect(eligible([user, shellStart(), n])).toEqual([])
  const x = shellNotice()
  x.type = "user"
  expect(eligible([user, shellStart(), x])).toEqual([])
  const incomplete = shellNotice()
  incomplete.text = incomplete.text.replace("\n</background-result>", "")
  expect(eligible([user, shellStart(), incomplete])).toEqual([])
})

test("child reports are independent; old report exclusion never hides a launch or later report", () => {
  const rows = [user, childStart("a"), childNotice("n1"), childStart("b", true), childNotice("n2")]
  expect(eligible(rows).map((g) => g.id)).toEqual(["n1", "n2"])
  expect(has(hide(rows, ["n1"]), "CHILD_RESULT_n1")).toBe(false)
  expect(has(hide(rows, ["n1"]), "CHILD_RESULT_n2")).toBe(true)
  expect(has(hide(rows, ["a", "b", "n1"]), "LAUNCH_a")).toBe(true)
  expect(has(hide(rows, ["a", "b", "n1"]), "LAUNCH_b")).toBe(true)
  expect(eligible(rows.slice(0, -1)).map((g) => g.id)).toEqual(["n1"])
})

test("quiet cancellation, direct child turns, overlapping follow-ups and partial reports never retire launches", () => {
  const cancel = launch("cancel", "cancel", {}, { ids: ["ses_child"] })
  const direct = [user, childStart(), cancel, childNotice("direct-turn")]
  expect(eligible(direct).map((g) => g.id)).toEqual(["cancel", "direct-turn"])
  expect(has(hide(direct, ["a"]), "CHILD_RESULT_direct-turn")).toBe(true)
  expect(has(hide(direct, ["a", "direct-turn"]), "LAUNCH_a")).toBe(true)
  const overlap = [user, childStart(), childStart("b", true), childNotice()]
  expect(eligible(overlap).map((g) => g.id)).toEqual(["n"])
  const partial = [user, childStart(), childNotice("p", "completed", "running")]
  expect(eligible(partial)).toEqual([])
  expect(eligible([...partial, childNotice("n")]).map((g) => g.id)).toEqual(["n"])
  expect(has(hide([...partial, childNotice("n")], ["a", "p", "n"]), "CHILD_RESULT_p")).toBe(true)
  const unknown = [user, childNotice("prior"), childStart("b", true), childNotice("n")]
  expect(eligible(unknown).map((g) => g.id)).toEqual(["prior", "n"])
  // The original launch may have been undone, or a child resumed directly.
  expect(eligible([user, childNotice("direct")]).map((g) => g.id)).toEqual(["direct"])
})

test("new eligibility alone neither changes the projection nor inserts retroactive meters", () => {
  const rows = [user, shellStart(), shellNotice()]
  const messages = lower(rows)
  expect(withStepMeters(messages, rows)).toEqual(messages)
  const childRows = [user, childStart(), childNotice()]
  expect(withStepMeters(lower(childRows), childRows)).toEqual(lower(childRows))
  expect(withStepMeters(messages.slice(0, -1), rows.slice(0, -1))).toEqual(messages.slice(0, -1))
})

test("missing, duplicate or changed lowered messages, wrong call IDs, mixed and failed launches fail closed", () => {
  const rows = [user, shellStart(), shellNotice()],
    m = lower(rows)
  expect(groupsFor(m.slice(0, -1), rows)).toEqual([])
  expect(groupsFor([...m, m.at(-1)], rows)).toEqual([])
  expect(groupsFor([...m.slice(0, -1), text("n", "changed")], rows)).toEqual([])
  expect(
    groupsFor(
      m.filter((x) => x.role !== "tool"),
      rows,
    ),
  ).toEqual([])
  const wrong = structuredClone(m)
  wrong[1].content[0].id = wrong[2].content[0].id = "wrong-call"
  expect(groupsFor(wrong, rows)).toEqual([])
  expect(groupsFor([m[0], text("a", "not a launch", "assistant"), m.at(-1)], rows)).toEqual([])
  const childRows = [user, childStart(), childNotice()]
  const cm = lower(childRows)
  expect(groupsFor([...cm, cm.at(-1)], childRows)).toEqual([])
  expect(groupsFor([...cm.slice(0, -1), text("n", "changed")], childRows)).toEqual([])
  const foreground = together(shellStart(), launch("other", "shell"))
  expect(eligible([user, foreground, shellNotice()]).map((g) => g.id)).toEqual(["a"])
  const mixed = together(shellStart(), launch("other", "unsupported", { status: "running" }))
  expect(eligible([user, mixed, shellNotice()])).toEqual([])
  const failed = shellStart()
  failed.content[0].state.status = "error"
  expect(eligible([user, failed, shellNotice()])).toEqual([])
})

test("both acceptance paths archive all notices once; a stale exclusion cannot split the batch", () => {
  const root = mkdtempSync(join(tmpdir(), "ocm-batch-test-"))
  try {
    const u2 = { id: "u2", type: "user", text: "intervening user" }
    const rows = [user, batch(), timeoutNotice(), u2, shellNotice()]
    const ids = ["a", "timeout-result", "n"]
    const members = lower([rows[1], rows[2], rows[4]])
    const size = Buffer.byteLength(JSON.stringify(members))
    const event = (rs) => ({ model, messages: lower(rs) })
    const store = new ContextStore(root)
    const dir = join(root, session.id)
    const read = (file) => JSON.parse(readFileSync(join(dir, file), "utf8"))
    const edit = (exclude) => atomic(join(dir, "memory.json"), { ...read("memory.json"), exclude })
    const prepare = (rs) => store.prepare(session, rs, event(rs), "primary").messages
    prepare(rows.slice(0, -1))
    expect(read("meter.json").breakdown.protectedByReason["missing-shell-notice"]).toBeGreaterThan(0)
    expect(prepare(rows)).toEqual(lower(rows))
    expect(read("index.jsonl")).toMatchObject({ id: "a", bytes: size, noticeCount: 2 })
    expect(read("meter.json").breakdown.removableMessageBytes).toBe(
      members.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0),
    )
    edit(["a"])
    expect(prepare(rows)).toEqual(lower([user, u2]))
    expect(read("meter.json").excludedMessageBytes).toBe(size)
    expect(new ColdArchive(dir).entries.size).toBe(0)
    const answer = { id: "ok", type: "assistant", model, time: { completed: 2 }, finish: "stop", content: [] }
    const accepted = [...rows, answer]
    store.finish(session, accepted)
    const archive = new ColdArchive(dir)
    expect([...archive.entries.values()].map((e) => e.messageIDs)).toEqual([ids])
    const content = readFileSync(join(archive.blocks, "a.txt"), "utf8")
    expect(content).toContain("echo foreground")
    expect(content).toContain("SHELL_RESULT_timeout-result")
    expect(content).toContain("SHELL_RESULT_n")
    expect(content).not.toContain(u2.text)
    expect(checkpointRecords(null, rows, archive.covered()).map((r) => r.entry.messageIDs)).toEqual([
      ["u"],
      ["u2"],
    ])
    // A conflicting delivery after acceptance makes the entire exclusion dormant.
    const ambiguous = [...accepted, shellNotice("duplicate")]
    expect(prepare(ambiguous)).toEqual(lower(ambiguous))
    expect(read("meter.json").breakdown.protectedByReason["ambiguous-shell"]).toBeGreaterThan(0)
    expect(read("meter.json").excludedMessageBytes).toBe(0)
    expect(prepare(accepted)).toEqual(lower([user, u2, answer]))
    edit([])
    expect(prepare(accepted)).toEqual(lower(accepted))

    // Native compaction archives the same canonical members without a primary edit,
    // even if the request sent to the summarizer did not include those messages.
    const other = { ...session, id: "ses_checkpoint" }
    const marker = { id: "cp", type: "compaction", status: "running" }
    store.prepare(other, [...rows, marker], event([user]), "compaction")
    store.finish(other, [{ ...marker, status: "completed", summary: "checkpoint" }], true)
    const cp = new ColdArchive(join(root, other.id))
    expect([...cp.entries.values()].map((e) => e.messageIDs)).toEqual([["u"], ids, ["u2"]])
    expect(readFileSync(join(cp.blocks, "a.txt"), "utf8")).toBe(content)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("accepted operational exclusion survives new store, rollback, staged undo/redo and compaction boundaries", () => {
  const root = mkdtempSync(join(tmpdir(), "ocm-retire-test-"))
  try {
    let store = new ContextStore(root)
    const dir = join(root, session.id)
    const read = (n) => JSON.parse(readFileSync(join(dir, n), "utf8"))
    const edit = (fn) => {
      const d = read("memory.json")
      fn(d)
      atomic(join(dir, "memory.json"), d)
    }
    const evt = (rows) => ({ messages: lower(rows), model })
    const rows = [user, shellStart(), shellNotice()]
    store.prepare(session, rows, evt(rows), "primary")
    edit((d) => {
      d.exclude = ["a"]
      d.notes = "remember"
    })
    expect(has(store.prepare(session, rows, evt(rows), "primary").messages, "SHELL_RESULT")).toBe(false)
    // A provider rejects the draft; the complete original cycle is visible.
    expect(store.reject(session.id)).toBe(true)
    const retry = store.prepare(session, rows, evt(rows), "primary")
    expect(retry.status).toBe("provider-rejected")
    expect(has(retry.messages, "SHELL_RESULT")).toBe(true)
    edit((d) => {
      d.exclude = ["a"]
      d.notes = "remember"
    })
    store.prepare(session, rows, evt(rows), "primary")
    const accepted = [
      ...rows,
      { id: "ok", type: "assistant", model, time: { completed: 2 }, finish: "stop", content: [] },
    ]
    store.finish(session, accepted)
    expect(read("last-good.json").good.exclude).toEqual(["a"])
    store = new ContextStore(root)
    expect(has(store.prepare(session, accepted, evt(accepted), "primary").messages, "SHELL_RESULT")).toBe(
      false,
    )
    const saved = read("last-good.json")
    store.prepare({ ...session, revert: { messageID: "a" } }, [user], evt([user]), "primary")
    expect(read("last-good.json")).toEqual(saved)
    expect(has(store.prepare(session, accepted, evt(accepted), "primary").messages, "SHELL_RESULT")).toBe(
      false,
    )
    const mark = { id: "checkpoint", type: "compaction", status: "running", text: "" }
    expect(
      has(store.prepare(session, [...accepted, mark], evt(accepted), "compaction").messages, "SHELL_RESULT"),
    ).toBe(false)
    const p = store.prepare(
      session,
      [{ ...mark, status: "completed", text: "summary" }],
      { messages: [text("checkpoint", "summary")], model },
      "primary",
    )
    expect(p.status).toBe("checkpoint")
    expect(read("memory.json").exclude).toEqual([])
    expect(has(p.messages, "remember")).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
