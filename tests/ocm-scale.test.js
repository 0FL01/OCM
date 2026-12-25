import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ColdArchive } from "../src/ocm-archive.js"
import { atomic, ContextStore } from "../src/ocm.js"

const model = { providerID: "fixture", id: "model" }
const session = { id: "ses_" + "s".repeat(26), model }
const messageID = (i) => "msg_" + String(i).padStart(26, "0")
const assistant = (id) => ({
  id,
  type: "assistant",
  model,
  time: { completed: 1 },
  finish: "stop",
  content: [{ type: "text", text: "done" }],
})
const message = (id, role = "assistant") => ({ id, role, content: [{ type: "text", text: id }] })
const history = (count) => {
  const ids = Array.from({ length: count }, (_, i) => messageID(i))
  return {
    ids,
    rows: [{ id: "task", type: "user", text: "task" }, ...ids.map(assistant)],
    messages: [message("task", "user"), ...ids.map((id) => message(id))],
  }
}
const prepare = (rows, messages, kind = "primary") => store.prepare(session, rows, { messages, model }, kind)
const prettyV020 = (v) => JSON.stringify(v, null, 2) + "\n"
// Python json.dumps(indent=4, ensure_ascii=True) escapes both halves of a surrogate pair.
const pythonJSON = (v) =>
  JSON.stringify(v, null, 4).replace(
    /[\x7f-\uffff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  )
const memory = () => JSON.parse(readFileSync(draft, "utf8"))
const expectMemory = (ids, notes) => {
  const view = memory()
  expect(view.version).toBe(1)
  expect(view.sessionID).toBe(session.id)
  expect(view.exclude).toHaveLength(ids.length)
  expect(view.exclude.every((id, i) => id === ids[i])).toBe(true)
  expect(view.notes === notes).toBe(true)
  return view
}

let root, draft, store, coverage
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocm-scale-"))
  draft = join(root, session.id, "memory.json")
  store = new ContextStore(root)
  // Model an already archived history without publishing one cold file per row.
  coverage = spyOn(ColdArchive.prototype, "covered")
})
afterEach(() => {
  coverage.mockRestore()
  rmSync(root, { recursive: true, force: true })
})

test("a compact edit that v0.2.0 expanded to 526992 bytes survives eight continuations", () => {
  const { ids, rows, messages } = history(13368)
  coverage.mockImplementation(() => new Set(ids))
  prepare(rows, messages)
  const notes = "line\n".repeat(33).padEnd(18769, "x")
  const edit = { ...memory(), exclude: ids, notes }
  const compact = JSON.stringify(edit)
  const legacy = prettyV020(edit)
  expect(Buffer.byteLength(notes)).toBe(18769)
  expect(Buffer.byteLength(compact)).toBeLessThan(512 * 1024)
  expect(Buffer.byteLength(legacy)).toBe(526992)
  atomic(draft, compact, true)
  const hidden = prepare(rows, messages)
  expect(hidden.status).toBe("ready")
  expect(hidden.messages).toHaveLength(2)
  const accepted = expectMemory(ids, notes)
  // Simulate the old writer's publication, not just a large edit from outside.
  const published = prettyV020(accepted)
  expect(Buffer.byteLength(published)).toBe(526992)
  atomic(draft, published, true)
  for (let i = 0; i < 8; i++) {
    const id = messageID(ids.length + i)
    rows.push(assistant(id))
    messages.push(message(id))
    store.finish(session, rows)
    store = new ContextStore(root)
    const next = prepare(rows, messages)
    expect(next.status).toBe("ready")
    expect(next.messages.slice(0, 2)).toEqual(hidden.messages)
    expect(next.messages.slice(2)).toEqual(messages.slice(ids.length + 1))
    const view = expectMemory(ids, notes)
    expect(view.baseRevision).toBe(accepted.baseRevision)
    expect(view.anchor).toBe(id)
    expect(readFileSync(draft, "utf8").trim() === JSON.stringify(view)).toBe(true)
  }
}, 15000)

test("Python-indented ASCII escapes round-trip Unicode notes beyond 64 KiB", () => {
  const { rows, messages } = history(1)
  prepare(rows, messages)
  const notes = '雪🌌 "\\"\n' + "я".repeat(90000)
  const edit = pythonJSON({ ...memory(), notes })
  expect(Buffer.byteLength(notes)).toBeGreaterThan(64 * 1024)
  expect(Buffer.byteLength(edit)).toBeGreaterThan(512 * 1024)
  atomic(draft, edit, true)
  expect(prepare(rows, messages).status).toBe("ready")
  store = new ContextStore(root)
  const next = prepare([...rows, assistant("ok")], [...messages, message("ok")])
  expect(next.status).toBe("accepted")
  expect(next.messages.some((m) => m.content[0].text.endsWith(notes))).toBe(true)
  expectMemory([], notes)
})

for (const status of ["ready", "accepted", "rolled-back"]) {
  test(`oversized v1 journal from v0.2.0 reconciles after upgrade: ${status}`, () => {
    // All but one accepted ID are dormant under the new provider's lowering.
    const ids = Array.from({ length: 56000 }, (_, i) => messageID(i))
    const rows = ids.map(assistant)
    const messages = [message(ids[0])]
    const anchor = ids.at(-1)
    const good = { revision: "good", anchor, exclude: ids, notes: "accepted 雪" }
    const candidate = { revision: "pending", anchor, exclude: ids.slice(1), notes: "pending 🌌" }
    const current = status === "ready" ? good : candidate
    const state = {
      version: 1,
      sessionID: session.id,
      epoch: null,
      good,
      view: { revision: current.revision, anchor, eligible: ids },
      pending:
        current === good ? null : { value: candidate, after: anchor, model: '["fixture","model",null]' },
      compaction: null,
    }
    const journal = prettyV020(state)
    expect(Buffer.byteLength(journal)).toBeGreaterThan(4 * 1024 * 1024)
    mkdirSync(join(root, session.id))
    atomic(join(root, session.id, "last-good.json"), journal, true)
    atomic(
      draft,
      prettyV020({
        version: 1,
        sessionID: session.id,
        baseRevision: current.revision,
        anchor,
        exclude: current.exclude,
        notes: current.notes,
      }),
      true,
    )
    if (status === "accepted") rows.push(assistant("ok"))
    const expected = status === "accepted" ? candidate : good
    for (const outcome of [status, "ready"]) {
      store = new ContextStore(root)
      const p = prepare(rows, messages)
      expect(p.status).toBe(outcome)
      expect(p.messages.some((m) => m.id === ids[0])).toBe(expected === candidate)
      expect(p.messages.some((m) => m.content[0].text.endsWith(expected.notes))).toBe(true)
      expectMemory(expected.exclude, expected.notes)
    }
  })
}

const stress = process.env.OCM_STRESS === "1" ? test : test.skip
stress(
  "100k eligible: hide 99999, append, restore, checkpoint and restart",
  () => {
    const { ids, rows, messages } = history(100000)
    coverage.mockImplementation(() => new Set(ids))
    prepare(rows, messages)
    const excluded = ids.slice(0, -1)
    const notes = "Начало 🌌\n".repeat(6000)
    atomic(draft, pythonJSON({ ...memory(), exclude: excluded, notes }), true)
    const hidden = prepare(rows, messages)
    expect(hidden.status).toBe("ready")
    expect(hidden.messages.filter((m) => m.id).map((m) => m.id)).toEqual(["task", ids.at(-1)])
    const confirm = (id) => {
      rows.push(assistant(id))
      messages.push(message(id))
      store = new ContextStore(root)
      store.finish(session, rows)
    }
    confirm("hidden")
    const appended = notes + "完成 ✅"
    atomic(draft, pythonJSON({ ...expectMemory(excluded, notes), notes: appended }), true)
    expect(prepare(rows, messages).status).toBe("ready")
    confirm("appended")
    const restored = excluded.slice(1)
    atomic(draft, JSON.stringify({ ...expectMemory(excluded, appended), exclude: restored }), true)
    const visible = prepare(rows, messages)
    expect(visible.status).toBe("ready")
    expect(visible.messages.filter((m) => m.id).map((m) => m.id)).toEqual([
      "task",
      ids[0],
      ids.at(-1),
      "hidden",
      "appended",
    ])
    confirm("restored")
    const marker = { type: "compaction", id: "checkpoint", status: "running" }
    const compacting = prepare([...rows, marker], messages, "compaction")
    expect(compacting.status).toBe("ready")
    expect(compacting.messages.slice(0, visible.messages.length)).toEqual(visible.messages)
    const fragments = compacting.messages.filter((m) => !m.id).map((m) => m.content[0].text)
    expect(fragments.map((text) => text.slice(text.indexOf("\n") + 1)).join("")).toBe(appended)
    expectMemory(restored, appended)
    store = new ContextStore(root)
    const completed = [{ ...marker, status: "completed" }]
    const summary = [message(marker.id, "user")]
    expect(prepare(completed, summary).status).toBe("checkpoint")
    store = new ContextStore(root)
    expect(prepare(completed, summary).status).toBe("ready")
    expectMemory([], appended)
  },
  90000,
)

stress(
  "105k eligible with one exclusion do not grow the journal with the whole index",
  () => {
    const { ids, rows, messages } = history(105000)
    prepare(rows, messages)
    const journal = () => readFileSync(join(root, session.id, "last-good.json"), "utf8")
    expect(Buffer.byteLength(journal())).toBeLessThan(4096)
    atomic(draft, { ...memory(), exclude: [ids[0]], notes: "keep" })
    expect(prepare(rows, messages).messages.some((m) => m.id === ids[0])).toBe(false)
    expect(Buffer.byteLength(journal())).toBeLessThan(4096)
    store = new ContextStore(root)
    store.finish(session, [...rows, assistant("confirm")])
    expect(JSON.parse(journal()).good.exclude).toEqual([ids[0]])
    expect(readFileSync(join(root, session.id, "archive/blocks", ids[0] + ".txt"), "utf8")).toContain("done")
  },
  60000,
)
