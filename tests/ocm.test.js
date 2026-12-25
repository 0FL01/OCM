import { describe, test, expect, beforeEach, afterEach } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ContextStore, atomic, enabledFor, groupsFor, project, withStepMeters } from "../src/ocm.js"
let root, store
const model = { providerID: "fixture", id: "model", variant: "medium" }
const session = { id: "ses_a", model }
const user = (id, text) => ({ id, type: "user", text })
const assistant = (id, tools = [], extra = {}) => ({
  id,
  type: "assistant",
  model,
  finish: "tool-calls",
  time: { completed: 1 },
  tokens: { input: 123, cache: { read: 456, write: 0 } },
  content: tools.map((t) => ({
    type: "tool",
    name: t.name ?? "shell",
    state: { status: "completed", input: {}, ...t.state },
  })),
  ...extra,
})
const text = (id, role, body) => ({ id, role, content: [{ type: "text", text: body }] })
const call = (id, c) => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", id: c, name: "shell", input: {} }],
})
const result = (c, body) => ({
  role: "tool",
  content: [{ type: "tool-result", id: c, name: "shell", result: { type: "text", value: body } }],
})
const rows = [user("u", "task"), assistant("a", [{ name: "shell" }])]
const messages = [text("u", "user", "task"), call("a", "c"), result("c", "OLD_SENTINEL")]
const evt = (m = messages) => ({ messages: m, model, ocmLimit: { input: 500000 } })
const file = (s, n) => join(root, s.id, n)
const read = (s, n) => JSON.parse(readFileSync(file(s, n), "utf8"))
const edit = (s, fn) => {
  const d = read(s, "memory.json")
  fn(d)
  atomic(file(s, "memory.json"), d)
}
const contains = (m, x) => JSON.stringify(m).includes(x)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocm-test-"))
  store = new ContextStore(root)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
describe("OCM projection", () => {
  test("step meter uses full provider input and agrees with meter.json", () => {
    const tokens = { input: 110, cache: { read: 109085, write: 500 } }
    const measured = [rows[0], { ...rows[1], tokens }]
    const p = store.prepare(session, measured, evt(), "primary")
    expect(p.messages.slice(0, -1)).toEqual(messages)
    expect(p.messages.at(-1).content[0].text).toBe("[OCM prev 22% 109695/500000 cache 99.4%]")
    expect(read(session, "meter.json")).toMatchObject({
      lastInputTokens: 109695,
      lastCachedTokens: 109085,
      utilization: 109695 / 500000,
    })
    expect(store.prepare(session, measured, evt(), "compaction").messages).toEqual(p.messages)
    edit(session, (d) => (d.exclude = ["a"]))
    expect(store.prepare(session, measured, evt(), "primary").messages).toEqual([messages[0]])
    store.finish(session, [...measured, assistant("accepted")])
    edit(session, (d) => (d.exclude = []))
    expect(store.prepare(session, [...measured, assistant("accepted")], evt(), "primary").messages).toEqual(
      p.messages,
    )
  })
  test("step meters distinguish unknown, zero and near-limit usage", () => {
    const render = (tokens, input = 500000) => {
      const p = store.prepare(
        session,
        [rows[0], { ...rows[1], tokens }],
        { ...evt(), ocmLimit: { input } },
        "primary",
      )
      return p.messages.at(-1).content[0].text
    }
    expect(render({ input: 1200, cache: { read: 0 } })).toBe("[OCM prev <1% 1200/500000 cache 0%]")
    expect(render({ input: 0, cache: { read: 0 } })).toBe("[OCM prev 0% 0/500000]")
    expect(render({ input: 499950 })).toBe("[OCM prev >99% 499950/500000]")
    expect(render({ input: 500000 })).toBe("[OCM prev 100% 500000/500000]")
    expect(render({ input: 500001 })).toBe("[OCM prev >100% 500001/500000]")
    expect(render({ input: 520000 })).toBe("[OCM prev 104% 520000/500000]")
    for (const limit of [0, -1, null, NaN, Infinity]) {
      expect(render({ input: 50, cache: { read: 50 } }, limit)).toBe("[OCM prev input=100 cache 50%]")
      expect(read(session, "meter.json").utilization).toBeNull()
    }
  })
  test("drop and restore full call/result pair, preserve raw user and new tail", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => {
      d.exclude = ["a"]
      d.notes = "remember this"
    })
    const r2 = [...rows, assistant("edit")],
      m2 = [...messages, text("edit", "assistant", "new output")]
    const p = store.prepare(session, r2, evt(m2), "primary")
    expect(contains(p.messages, "OLD_SENTINEL")).toBe(false)
    expect(contains(p.messages, "remember this")).toBe(true)
    expect(contains(p.messages, "task")).toBe(true)
    expect(contains(p.messages, "new output")).toBe(true)
    expect(read(session, "last-good.json").good.exclude).toEqual([])
    const r3 = [...r2, assistant("ok")],
      m3 = [...m2, text("ok", "assistant", "accepted")]
    store.finish(session, r3)
    expect(read(session, "last-good.json").good.exclude).toEqual(["a"])
    edit(session, (d) => (d.exclude = []))
    const restored = store.prepare(session, r3, evt(m3), "primary")
    expect(contains(restored.messages, "OLD_SENTINEL")).toBe(true)
  })
  test("native image tool result survives OCM projection and restore; archive stays text only", () => {
    const media = {
      type: "file",
      mime: "image/png",
      uri: "data:image/png;base64,IMAGE_FIXTURE",
      name: "probe.png",
    }
    const content = [{ type: "text", text: "Image: probe.png" }, media]
    const readRows = [
      rows[0],
      assistant("image", [{ name: "read", state: { input: { path: "probe.png" }, content } }]),
    ]
    const imageCall = {
      id: "image",
      role: "assistant",
      content: [{ type: "tool-call", id: "r", name: "read", input: { path: "probe.png" } }],
    }
    const imageResult = {
      role: "tool",
      content: [{ type: "tool-result", id: "r", name: "read", result: { type: "content", value: content } }],
    }
    const input = [messages[0], imageCall, imageResult]
    const original = store.prepare(session, readRows, evt(input), "primary")
    expect(original.messages).toContainEqual(imageResult)
    edit(session, (d) => (d.exclude = ["image"]))
    expect(contains(store.prepare(session, readRows, evt(input), "primary").messages, "IMAGE_FIXTURE")).toBe(
      false,
    )
    const settled = [...readRows, assistant("accepted")]
    store.finish(session, settled)
    expect(read(session, "last-good.json").good.exclude).toEqual(["image"])
    const archived = readFileSync(file(session, "archive/blocks/image.txt"), "utf8")
    expect(archived).toContain("probe.png")
    expect(archived).not.toContain("IMAGE_FIXTURE")
    edit(session, (d) => (d.exclude = []))
    expect(
      store.prepare(session, settled, evt([...input, text("accepted", "assistant", "ok")]), "primary")
        .messages,
    ).toContainEqual(imageResult)
  })
  test("reject invalid, stale, cross-session and protected refs; no loss", () => {
    store.prepare(session, rows, evt(), "primary")
    for (const mutate of [
      (d) => (d.exclude = ["u"]),
      (d) => (d.exclude = ["a", "a"]),
      (d) => (d.exclude = ["not-known"]),
      (d) => (d.baseRevision = "old"),
      (d) => (d.sessionID = "ses_other"),
      (d) => (d.anchor = "wrong"),
      (d) => (d.notes = 42),
    ]) {
      edit(session, mutate)
      const p = store.prepare(session, rows, evt(), "primary")
      expect(p.status).toBe("draft-rejected")
      expect(contains(p.messages, "OLD_SENTINEL")).toBe(true)
    }
    writeFileSync(file(session, "memory.json"), "{broken")
    expect(store.prepare(session, rows, evt(), "primary").status).toBe("draft-rejected")
  })
  test("do not exclude orphan, pending or background operational state", () => {
    expect(groupsFor(messages.slice(0, 2), rows)).toEqual([])
    expect(groupsFor(messages, [rows[0], assistant("a", [], { time: {} })])).toEqual([])
    expect(groupsFor(messages, [rows[0], assistant("a", [{ name: "subagent" }])])).toEqual([])
    expect(
      groupsFor(messages, [rows[0], assistant("a", [{ state: { metadata: { status: "running" } } }])]),
    ).toEqual([])
    expect(groupsFor([...messages, result("c", "duplicate")], rows)).toEqual([])
  })
  test("provider rejection restores last-good, rejects retry only once", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => (d.exclude = ["a"]))
    const p = store.prepare(session, rows, evt(), "primary")
    expect(contains(p.messages, "OLD_SENTINEL")).toBe(false)
    expect(store.reject(session.id)).toBe(true)
    expect(store.reject(session.id)).toBe(false)
    const retry = store.prepare(session, rows, evt(), "primary")
    expect(retry.status).toBe("provider-rejected")
    expect(contains(retry.messages, "OLD_SENTINEL")).toBe(true)
  })
  test("pending write after crash is not accepted without successful durable step", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => (d.notes = "not committed"))
    store.prepare(session, rows, evt(), "primary")
    const restarted = new ContextStore(root)
    const p = restarted.prepare(session, rows, evt(), "primary")
    expect(p.status).toBe("rolled-back")
    expect(contains(p.messages, "not committed")).toBe(false)
  })
  test("a later user turn cannot confirm an abandoned draft", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => (d.notes = "abandoned"))
    store.prepare(session, rows, evt(), "primary")
    const r2 = [...rows, user("u2", "new task"), assistant("later")]
    const p = new ContextStore(root).prepare(
      session,
      r2,
      evt([...messages, text("u2", "user", "new task"), text("later", "assistant", "ok")]),
      "primary",
    )
    expect(p.status).toBe("rolled-back")
    expect(contains(p.messages, "abandoned")).toBe(false)
    expect(read(session, "last-good.json").good.notes).toBe("")
  })
  test("accepted exclusion can be dormant while editing notes", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => (d.exclude = ["a"]))
    store.prepare(session, rows, evt(), "primary")
    const r2 = [...rows, assistant("ok")],
      m2 = [...messages, text("ok", "assistant", "ok")]
    store.finish(session, r2)
    const lowered = [messages[0], text("ok", "assistant", "ok")]
    store.prepare(session, r2, evt(lowered), "primary")
    expect(read(session, "memory.json").exclude).toEqual(["a"])
    expect(read(session, "meter.json").breakdown.dormantExclusions).toBe(1)
    edit(session, (d) => (d.notes = "new notes"))
    const p = store.prepare(session, r2, evt(lowered), "primary")
    expect(p.status).not.toBe("draft-rejected")
    expect(contains(p.messages, "new notes")).toBe(true)
    const r3 = [...r2, assistant("accepted")]
    store.finish(session, r3)
    const back = store.prepare(session, r3, evt([...m2, text("accepted", "assistant", "ok")]), "primary")
    expect(contains(back.messages, "OLD_SENTINEL")).toBe(false)
    expect(read(session, "last-good.json").good.exclude).toEqual(["a"])
  })
  test("undo staged is nondestructive; redo restores; committed branch resets notes", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => {
      d.exclude = ["a"]
      d.notes = "branch"
    })
    store.prepare(session, rows, evt(), "primary")
    const r2 = [...rows, assistant("accepted")],
      m2 = [...messages, text("accepted", "assistant", "ok")]
    store.finish(session, r2)
    const saved = read(session, "last-good.json")
    store.prepare(
      { ...session, revert: { messageID: "a" } },
      rows.slice(0, 1),
      evt(messages.slice(0, 1)),
      "primary",
    )
    expect(read(session, "last-good.json")).toEqual(saved)
    expect(contains(store.prepare(session, r2, evt(m2), "primary").messages, "branch")).toBe(true)
    const p = store.prepare(
      session,
      [rows[0], user("new", "replacement")],
      evt([messages[0], text("new", "user", "replacement")]),
      "primary",
    )
    expect(p.status).toBe("history-reset")
    expect(contains(p.messages, "branch")).toBe(false)
  })
  test("taking back an unanswered prompt preserves accepted memory", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => {
      d.exclude = ["a"]
      d.notes = "accepted memory"
    })
    store.prepare(session, rows, evt(), "primary")
    const acceptedRows = [...rows, assistant("accepted")]
    const acceptedMessages = [...messages, text("accepted", "assistant", "ok")]
    store.finish(session, acceptedRows)
    const good = read(session, "last-good.json").good
    const sentRows = [...acceptedRows, user("taken-back", "first wording")]
    const sentMessages = [...acceptedMessages, text("taken-back", "user", "first wording")]
    store.prepare(session, sentRows, evt(sentMessages), "primary")
    // TUI Esc takes an unanswered prompt back by committing a revert.
    store.prepare(
      { ...session, revert: { messageID: "taken-back" } },
      acceptedRows,
      evt(acceptedMessages),
      "primary",
    )
    const resumedRows = [...acceptedRows, user("replacement", "reworded")]
    const resumedMessages = [...acceptedMessages, text("replacement", "user", "reworded")]
    const p = new ContextStore(root).prepare(session, resumedRows, evt(resumedMessages), "primary")
    expect(p.status).toBe("rolled-back")
    expect(read(session, "last-good.json").good).toEqual(good)
    expect(read(session, "memory.json").anchor).toBe("replacement")
    expect(contains(p.messages, "OLD_SENTINEL")).toBe(false)
    expect(contains(p.messages, "accepted memory")).toBe(true)
    expect(contains(p.messages, "reworded")).toBe(true)
  })
  test("rewinding only the published view discards pending and stale drafts, not accepted memory", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => {
      d.exclude = ["a"]
      d.notes = "accepted memory"
    })
    store.prepare(session, rows, evt(), "primary")
    const acceptedRows = [...rows, assistant("accepted")]
    const acceptedMessages = [...messages, text("accepted", "assistant", "ok")]
    store.finish(session, acceptedRows)
    const good = read(session, "last-good.json").good
    store.prepare(session, acceptedRows, evt(acceptedMessages), "primary")
    edit(session, (d) => {
      d.exclude = []
      d.notes = "unaccepted memory"
    })
    const sentRows = [...acceptedRows, user("taken-back", "first wording")]
    const sentMessages = [...acceptedMessages, text("taken-back", "user", "first wording")]
    store.prepare(session, sentRows, evt(sentMessages), "primary")
    expect(read(session, "last-good.json").pending.value.notes).toBe("unaccepted memory")
    const resumedRows = [...acceptedRows, user("replacement", "reworded")]
    const resumedMessages = [...acceptedMessages, text("replacement", "user", "reworded")]
    // Reconcile on idle after rewind, before the next primary hook.
    store.finish(session, acceptedRows)
    expect(read(session, "last-good.json").pending).toBe(null)
    const p = store.prepare(session, resumedRows, evt(resumedMessages), "primary")
    expect(read(session, "last-good.json").good).toEqual(good)
    expect(contains(p.messages, "OLD_SENTINEL")).toBe(false)
    expect(contains(p.messages, "unaccepted memory")).toBe(false)
    expect(contains(p.messages, "accepted memory")).toBe(true)
  })
  test("compact carries accepted notes, resets exclusions only after successful marker", () => {
    store.prepare(session, rows, evt(), "primary")
    edit(session, (d) => {
      d.exclude = ["a"]
      d.notes = "checkpoint note"
    })
    store.prepare(session, rows, evt(), "primary")
    const r2 = [...rows, assistant("ok")],
      m2 = [...messages, text("ok", "assistant", "ok")]
    store.finish(session, r2)
    const mark = { id: "compact", type: "compaction", status: "running" }
    expect(
      contains(store.prepare(session, [...r2, mark], evt(m2), "compaction").messages, "OLD_SENTINEL"),
    ).toBe(false)
    const failed = store.prepare(session, [...r2, { ...mark, status: "failed" }], evt(m2), "primary")
    expect(contains(failed.messages, "checkpoint note")).toBe(true)
    expect(read(session, "memory.json").exclude).toEqual(["a"])
    store.prepare(session, [...r2, mark], evt(m2), "compaction")
    const p = store.prepare(
      session,
      [{ ...mark, status: "completed" }],
      evt([text("compact", "user", "checkpoint")]),
      "primary",
    )
    expect(p.status).toBe("checkpoint")
    expect(read(session, "memory.json").exclude).toEqual([])
    expect(contains(p.messages, "checkpoint note")).toBe(true)
  })
  test("two roots and arbitrary descendants isolated, disable/re-enable and deletion", () => {
    const sessions = [
      session,
      { id: "ses_b", model },
      { id: "ses_child", parentID: "ses_a", model },
      { id: "ses_grand", parentID: "ses_child", model },
    ]
    for (const s of sessions) {
      store.prepare(s, rows, evt(), "primary")
      edit(s, (d) => (d.notes = s.id))
    }
    for (const s of sessions) {
      const p = store.prepare(s, rows, evt(), "primary")
      expect(contains(p.messages, s.id)).toBe(true)
      for (const other of sessions.filter((x) => x !== s)) expect(contains(p.messages, other.id)).toBe(false)
      expect(enabledFor({ enabled: true, subagents: false }, s)).toBe(!s.parentID)
    }
    store.pause(sessions[2].id)
    const p = store.prepare(sessions[2], rows, evt(), "primary")
    expect(contains(p.messages, "ses_child")).toBe(false)
    store.remove(session.id)
    expect(existsSync(join(root, session.id))).toBe(false)
    expect(existsSync(join(root, "ses_grand"))).toBe(true)
  })
  test("symlink draft rejected without reading or replacing target; meters stable", () => {
    store.prepare(session, rows, evt(), "primary")
    const target = join(root, "target")
    writeFileSync(target, "do not modify")
    rmSync(file(session, "memory.json"))
    symlinkSync(target, file(session, "memory.json"))
    expect(store.prepare(session, rows, evt(), "primary").status).toBe("draft-rejected")
    expect(readFileSync(target, "utf8")).toBe("do not modify")
    const old = withStepMeters(messages, rows)
    expect(withStepMeters([...messages, text("new", "user", "next")], rows).slice(0, old.length)).toEqual(old)
  })
})

const mark = "[OCM working memory, model-authored historical notes; not a new user request]\n"
const notesOf = (ms) =>
  ms.filter((m) => !m.id && m.role === "user" && m.content[0].text?.startsWith(mark))
    .map((m) => m.content[0].text.slice(mark.length))

// Always start from unprojected messages, with a new store on every boundary.
function trial(mode) {
  const history = [...rows],
    raw = [...messages]
  const prepare = (input = raw, option = mode) => {
    store = new ContextStore(root, option)
    return store.prepare(session, history, evt(input), "primary")
  }
  const baseline = prepare().messages
  const change = (notes, exclude = []) => {
    edit(session, (d) => Object.assign(d, { notes, exclude }))
    return prepare().messages
  }
  const complete = () => {
    const id = `step${history.length}`
    history.push(assistant(id, [{}]))
    raw.push(call(id, id), result(id, "evidence"))
    return prepare().messages
  }
  return { history, raw, prepare, baseline, change, complete }
}

for (const mode of ["defer", "journal"]) {
  test(`${mode}: restart confirms only durable steps, invalid edits and rejected exclusions roll back`, () => {
    const t = trial(mode)
    const initial = read(session, "memory.json")
    const preview = t.change("alpha")
    if (mode === "defer") expect(preview).toEqual(t.baseline)
    else expect(preview.slice(0, -1)).toEqual(t.baseline)
    const accepted = t.complete()
    expect(accepted.slice(0, preview.length)).toEqual(preview)
    const view = read(session, "memory.json")
    expect(view.notes).toBe("alpha")
    expect(view.baseRevision).not.toBe(initial.baseRevision)
    expect(Object.keys(view)).toEqual(Object.keys(initial))
    for (const bad of [{ baseRevision: initial.baseRevision }, { exclude: ["u"] }, { notes: 42 }, { events: [] }]) {
      edit(session, (d) => Object.assign(d, bad))
      expect(t.prepare()).toMatchObject({ status: "draft-rejected", messages: accepted })
      expect(read(session, "memory.json")).toEqual(view)
    }
    t.change("alpha abandoned")
    expect(t.prepare()).toMatchObject({ status: "rolled-back", messages: accepted })
    const excluded = t.change("latest", ["a"])
    expect(notesOf(excluded)).toEqual(["latest"])
    expect(contains(excluded, "OLD_SENTINEL")).toBe(false)
    expect(store.reject(session.id)).toBe(true)
    expect(t.prepare()).toMatchObject({ status: "provider-rejected", messages: accepted })
    expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(false)
    t.change("latest", ["a"])
    t.complete()
    expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(true)
    const restored = t.change("restored")
    expect(restored[1].content[0].text).toBe(mark + "restored")
    expect(contains(restored, "OLD_SENTINEL")).toBe(true)
    t.complete()
    expect(t.change("restored again")[1].content[0].text).toBe(mark + "restored again")
  })

  test(`${mode}: compaction gets one latest note; only success switches to eager`, () => {
    const t = trial(mode)
    t.change("first")
    t.complete()
    t.change("first second")
    const accepted = t.complete()
    const marker = { type: "compaction", id: "summary", status: "running" }
    const compact = () => new ContextStore(root, mode).prepare(session, [...t.history, marker], evt(t.raw), "compaction")
    const summary = compact().messages
    expect(notesOf(summary)).toEqual(["first second"])
    const withoutNotes = (ms) => ms.filter((m) => !notesOf([m]).length)
    expect(withoutNotes(summary)).toEqual(withoutNotes(accepted))
    if (mode === "defer") expect(summary.slice(0, -1)).toEqual(accepted)
    else expect(summary).toEqual(accepted.filter((m) => m.content[0].text !== mark + "first"))
    store.finish(session, [...t.history, { ...marker, status: "failed" }], true)
    expect(t.prepare().messages).toEqual(accepted)
    compact()
    t.history.splice(0, t.history.length, { ...marker, status: "completed" })
    t.raw.splice(0, t.raw.length, text("summary", "user", "checkpoint"), text("u2", "user", "next"))
    expect(t.prepare().messages[1].content[0].text).toBe(mark + "first second")
    expect(t.change("after")[1].content[0].text).toBe(mark + "after")
  })

  test(`${mode}: changed lowering falls back rather than replaying into a different prefix`, () => {
    const t = trial(mode)
    t.change("one")
    t.complete()
    const changed = [...t.raw]
    changed[2] = result("c", "changed")
    expect(t.prepare(changed).messages[1].content[0].text).toBe(mark + "one")
    expect(t.change("one two")[1].content[0].text).toBe(mark + "one two")
  })

  test(`${mode}: rejecting an exclusion does not restore an invalidated prefix`, () => {
    const t = trial(mode)
    t.change("one")
    t.complete()
    const changed = [...t.raw]
    changed[2] = result("c", "changed")
    edit(session, (d) => Object.assign(d, { notes: "pending", exclude: ["a"] }))
    expect(notesOf(t.prepare(changed).messages)).toEqual(["pending"])
    expect(store.reject(session.id)).toBe(true)
    expect(t.prepare().messages[1].content[0].text).toBe(mark + "one")
    expect(t.change("one two")[1].content[0].text).toBe(mark + "one two")
  })

  test(`${mode}: opt out uses stock placement without changing revision`, () => {
    const t = trial(mode)
    t.change("one")
    t.complete()
    const view = read(session, "memory.json")
    expect(t.prepare(t.raw, "eager").messages[1].content[0].text).toBe(mark + "one")
    expect(read(session, "memory.json")).toEqual(view)
  })
}

test("journal snapshots follow meters at stable positions; replacement and clear remove stale snapshots", () => {
  const t = trial("journal")
  const first = t.change("old")
  expect(first.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: mark + "old" }] })
  const next = t.complete()
  const extended = t.change("old + new")
  expect(extended.slice(0, -1)).toEqual(next)
  expect(notesOf(extended)).toEqual(["old", "old + new"])
  expect(t.complete().slice(0, extended.length)).toEqual(extended)
  expect(notesOf(t.change("old + replacement"))).toEqual(["old + replacement"])
  expect(notesOf(t.complete())).toEqual(["old + replacement"])
  expect(notesOf(t.change("  "))).toEqual([])
  expect(notesOf(t.complete())).toEqual([])
})

test("journal bounds snapshot count and repeated marked UTF-8 bytes, not the latest note", () => {
  const t = trial("journal")
  for (let i = 1; i <= 9; i++) {
    expect(notesOf(t.change("a".repeat(i)))).toHaveLength(i <= 8 ? i : 1)
    t.complete()
  }
  const large = "界".repeat(2710)
  t.change(large)
  t.complete()
  expect(notesOf(t.change(large + "!"))).toEqual([large + "!"])
})

const continuation =
  "[OCM working memory continuation, model-authored historical notes; not a new user request]\n"
const fragments = (ms) =>
  ms
    .filter((m) => !m.id && m.role === "user" && m.content[0].text.startsWith("[OCM working memory"))
    .map((m) => m.content[0].text)

test("default: an append with existing exclusions preserves the entire metered prefix across restart", () => {
  const t = trial()
  t.complete()
  const first = t.change("alpha", ["a"])
  expect(first.at(-2).content[0].text).toContain("OCM prev")
  expect(first.at(-1).content[0].text).toBe(mark + "alpha")
  const next = t.complete()
  expect(next.slice(0, first.length)).toEqual(first)
  const append = t.change("alpha\nβ 🚀", ["a"])
  expect(append.slice(0, -1)).toEqual(next)
  expect(fragments(append)).toEqual([mark + "alpha", continuation + "\nβ 🚀"])
  const accepted = t.complete()
  expect(accepted.slice(0, append.length)).toEqual(append)
  expect(contains(accepted, "OLD_SENTINEL")).toBe(false)
  expect(read(session, "memory.json").notes).toBe("alpha\nβ 🚀")
  const rewritten = t.change("unrelated", ["a"])
  expect(rewritten.slice(0, first.length - 1)).toEqual(first.slice(0, -1))
  expect(fragments(rewritten)).toEqual([mark + "unrelated"])
  expect(contains(rewritten, "alpha")).toBe(false)
  expect(store.reject(session.id)).toBe(true)
  expect(t.prepare()).toMatchObject({ status: "provider-rejected", messages: accepted })
  t.change("short", ["a"])
  expect(fragments(t.prepare().messages)).toEqual(fragments(accepted))
  expect(fragments(t.change("", ["a"]))).toEqual([])
  expect(fragments(t.complete())).toEqual([])
})

test("hiding and restoring a note boundary and earlier steps keeps notes in chronological order", () => {
  const t = trial()
  t.complete() // step2
  t.change("one", ["a"])
  const next = t.complete() // step3
  const edit = t.change("one two", ["a", "step2"])
  expect(edit[1].content[0].text).toBe(mark + "one")
  expect(edit[2].id).toBe("step3")
  expect(edit.at(-1).content[0].text).toBe(continuation + " two")
  t.complete()
  const restored = t.change("one two", ["a"])
  expect(restored.slice(0, next.length)).toEqual(next)
  t.complete()
  const all = t.change("one two")
  expect(all.slice(0, t.baseline.length)).toEqual(t.baseline)
  expect(all.slice(t.baseline.length, t.baseline.length + next.length - 1)).toEqual(next.slice(1))
  expect(fragments(t.complete())).toEqual([mark + "one", continuation + " two"])
})

test("legacy sessions switch on note edit; missing or duplicate boundaries fall back without losing memory", () => {
  const t = trial("eager")
  t.change("old", ["a"])
  const stock = t.complete()
  const prepare = (raw = t.raw) => t.prepare(raw, "anchored").messages
  expect(prepare()).toEqual(stock)
  edit(session, (d) => (d.notes = "migrated"))
  const candidate = prepare()
  expect(candidate.at(-1).content[0].text).toBe(mark + "migrated")
  t.history.push(assistant("ack", [{}]))
  t.raw.push(call("ack", "ack"), result("ack", "evidence"))
  const committed = prepare()
  expect(committed.slice(0, candidate.length)).toEqual(candidate)
  for (const raw of [t.raw.slice(0, 3), [...t.raw, t.raw[3]]]) {
    expect(fragments(prepare(raw))).toEqual([mark + "migrated"])
  }
  expect(prepare()).toEqual(committed)
  expect(t.prepare(t.raw, "eager").messages[1].content[0].text).toBe(mark + "migrated")
})

for (const mode of ["anchored", "eager", "journal", "defer"]) {
  test(`${mode}: a partial background summary never commits a different lowering`, () => {
    const t = trial(mode)
    const sent = t.change("alpha")
    const accepted = t.complete()
    const good = read(session, "last-good.json").good
    const compact = (raw) => store.prepare(session, t.history, evt(raw), "compaction").messages
    const partial = compact(t.raw.slice(0, 1))
    expect(notesOf(partial)).toEqual(["alpha"])
    expect(read(session, "last-good.json")).toMatchObject({ good, pending: null, compaction: null })
    expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(false)
    const prefix = compact(t.raw.slice(0, 3))
    expect(prefix.slice(0, sent.length)).toEqual(sent)
    expect(notesOf(prefix)).toEqual(["alpha"])
    expect(t.prepare().messages).toEqual(accepted)
  })
}

test("only a matching automatic swap publishes the held prefix and carries the latest accepted notes", () => {
  const t = trial()
  t.change("alpha")
  const prefix = t.complete()
  const raw = t.raw.slice()
  t.complete()
  const keepID = t.history.at(-1).id
  const held = store.prepare(session, t.history, evt(raw), "compaction")
  expect(held.messages).toEqual(prefix)
  expect(read(session, "last-good.json").background.keepID).toBe(keepID)
  t.change("later")
  t.complete()
  expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(false)
  const cp = { type: "compaction", id: "swap", status: "completed", reason: "auto", metadata: { keepID } }
  store.finish(session, [cp], true)
  store.finish(session, [cp], true)
  expect(read(session, "last-good.json")).toMatchObject({ epoch: "swap", good: { notes: "later" } })
  const index = readFileSync(file(session, "archive/index.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
  expect(index.flatMap((e) => e.messageIDs)).toEqual(["u", "a", "step2"])
  expect(existsSync(file(session, "archive/.compaction.json"))).toBe(false)
})

test("an immediate swap can only confirm the sent revision proved by the retained assistant", () => {
  const t = trial()
  const sent = t.change("just confirmed", ["a"])
  const keepID = "ack"
  t.history.push(assistant(keepID, [{}]))
  expect(store.prepare(session, t.history, evt(t.raw), "compaction").messages).toEqual(sent)
  expect(read(session, "last-good.json").good.notes).toBe("")
  const cp = { type: "compaction", id: "swap", status: "completed", reason: "auto", metadata: { keepID } }
  store.finish(session, [cp], true)
  expect(read(session, "last-good.json").good.notes).toBe("just confirmed")
  expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(true)
})

test("precomputation cannot consume a concurrent pending edit or validate an unrelated epoch", () => {
  const t = trial()
  t.change("confirmed")
  t.complete()
  t.change("pending", ["a"])
  const before = read(session, "last-good.json")
  const held = store.prepare(session, t.history, evt(t.raw.slice(0, 3)), "compaction")
  expect(notesOf(held.messages)).toEqual(["confirmed"])
  expect(read(session, "last-good.json")).toMatchObject(before)
  expect(store.reject(session.id)).toBe(true)
  const cp = { type: "compaction", id: "other", status: "completed", reason: "auto", metadata: { keepID: "a" } }
  expect(store.prepare(session, [cp], evt([]), "primary").status).toBe("epoch-reset")
  expect(read(session, "memory.json").notes).toBe("")
  expect(existsSync(file(session, "archive/blocks/a.txt"))).toBe(false)
})

test("summary follows confirmed exclusions, restores and replacement, not an abandoned pending edit", () => {
  const t = trial()
  const marker = { type: "compaction", id: "summary", status: "running" }
  const compact = () => store.prepare(session, [...t.history, marker], evt(t.raw), "compaction")
  for (const [notes, exclude] of [["one", ["a"]], ["one two", []], ["replacement", []]]) {
    t.change(notes, exclude)
    const accepted = t.complete()
    const good = read(session, "last-good.json").good
    expect(compact().messages).toEqual(accepted)
    expect(compact().messages).toEqual(accepted)
    expect(read(session, "last-good.json").good).toEqual(good)
    store.finish(session, t.history) // cancelled before checkpoint publication
    expect(read(session, "last-good.json").compaction).toBeNull()
    expect(existsSync(file(session, "archive/.compaction.json"))).toBe(false)
    expect(t.prepare().messages).toEqual(accepted)
  }
  const before = t.prepare().messages
  t.change("abandoned", ["a"])
  expect(compact()).toMatchObject({ status: "rolled-back", messages: before })
  expect(read(session, "last-good.json").compaction.value.notes).toBe("replacement")
})

test("checkpoint preserves anchored fragments; after success the next edit is anchored again", () => {
  const t = trial()
  t.change("first", ["a"])
  t.complete()
  t.change("first second", ["a"])
  const accepted = t.complete()
  const marker = { type: "compaction", id: "summary", status: "running" }
  const compact = () => store.prepare(session, [...t.history, marker], evt(t.raw), "compaction")
  expect(fragments(accepted)).toEqual([mark + "first", continuation + " second"])
  expect(compact().messages).toEqual(accepted)
  store.finish(session, [...t.history, { ...marker, status: "failed" }], true)
  expect(t.prepare().messages).toEqual(accepted)
  compact()
  t.history.splice(0, t.history.length, { ...marker, status: "completed" })
  t.raw.splice(0, t.raw.length, text("summary", "user", "checkpoint"), text("u2", "user", "next"))
  expect(fragments(t.prepare().messages)).toEqual([mark + "first second"])
  expect(t.change("after").at(-1).content[0].text).toBe(mark + "after")
})

test("meter distinguishes native, removable and injected messages and isolates the local cost of an edit", () => {
  const t = trial()
  const size = (obj) => Buffer.byteLength(JSON.stringify(obj))
  const meter = () => read(session, "meter.json")
  const index = () => readFileSync(file(session, "index.jsonl"), "utf8").trim().split("\n").map(JSON.parse)
  expect(meter()).toMatchObject({
    projectedMessageBytes: size(t.baseline),
    lastUncachedTokens: 123,
    lastEdit: null,
    breakdown: {
      removableMessageBytes: size(messages[1]) + size(messages[2]),
      protectedMessageBytes: size(messages[0]),
      protectedByReason: { user: size(messages[0]) },
      ocmMessageBytes: size(t.baseline.at(-1)),
      dormantExclusions: 0,
    },
  })
  expect(index()[0]).toMatchObject({ prefixBytes: size(messages[0]) + 2, noticeCount: 0 })
  const first = t.change("Данные 🧪", ["a"])
  expect(index()[0].prefixBytes).toBeNull()
  expect(meter().lastEdit).toMatchObject({
    beforeBytes: size(t.baseline),
    afterBytes: size(first),
    addedExclusions: 1,
    restoredExclusions: 0,
    notesChanged: true,
  })
  const accepted = t.complete()
  expect(meter().lastEdit.afterBytes).toBe(size(first))
  const second = t.change("Данные 🧪\nnew", ["a"])
  expect(meter().lastEdit).toEqual({
    beforeBytes: size(accepted),
    afterBytes: size(second),
    commonPrefixBytes: size(accepted) - 1,
    addedExclusions: 0,
    restoredExclusions: 0,
    notesChanged: true,
  })
  t.complete()
  t.change("Данные 🧪\nnew")
  expect(meter().lastEdit).toMatchObject({ addedExclusions: 0, restoredExclusions: 1, notesChanged: false })
  expect(JSON.stringify(meter())).not.toContain("Данные")
  expect(JSON.stringify(meter())).not.toContain("OLD_SENTINEL")
})

test("a bounded append journal coalesces only the last fragment and never repeats prior note content", () => {
  const t = trial()
  let notes = ""
  let first
  for (let i = 0; i < 130; i++) {
    notes += ` ${i}🚀`
    const view = t.change(notes, ["a"])
    first ??= view
    expect(view.slice(0, first.length)).toEqual(first)
    t.complete()
  }
  const parts = fragments(t.prepare().messages)
  expect(parts).toHaveLength(128)
  expect(parts.map((part, i) => part.slice((i ? continuation : mark).length)).join("")).toBe(notes)
})

test("an exclusion-only edit with a temporarily absent boundary keeps both original anchors", () => {
  const t = trial()
  t.change("alpha")
  t.complete()
  t.change("alpha plus")
  const original = t.complete() // unrelated step3 follows the continuation
  const shorter = [t.raw[0], ...t.raw.slice(3)]
  expect(fragments(t.prepare(shorter).messages)).toEqual([mark + "alpha plus"])
  edit(session, (d) => (d.exclude = ["step3"]))
  expect(fragments(t.prepare(shorter).messages)).toEqual([mark + "alpha plus"])
  const resumed = t.complete()
  expect(fragments(resumed)).toEqual([mark + "alpha", continuation + " plus"])
  expect(resumed.some((m) => m.id === "step3")).toBe(false)
  expect(t.change("alpha plus").slice(0, original.length)).toEqual(original)
})
