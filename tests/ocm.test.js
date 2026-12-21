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
    expect(store.prepare(session, measured, evt(), "compaction").messages).toEqual(messages)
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
