import { test, expect, spyOn, beforeEach, afterEach } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ContextStore, atomic } from "../src/ocm.js"

const model = { providerID: "test", id: "model" }
const session = { id: "ses_storage", model }
const step = (id) => ({
  id,
  type: "assistant",
  model,
  finish: "stop",
  time: { completed: 1 },
  content: [{ type: "text", text: id }],
})
const user = { id: "user", type: "user", text: "task" }
let root, dir, store, rows
const path = (name) => join(dir, name)
const read = (file) => JSON.parse(fs.readFileSync(path(file), "utf8"))
const edit = (notes, exclude = ["a"]) =>
  atomic(path("memory.json"), { ...read("memory.json"), exclude, notes })
const request = (kind = "primary", m = model) =>
  store.prepare(
    session,
    rows,
    {
      model: m,
      messages: rows
        .filter((r) => r.type !== "compaction" && !r.retry)
        .map((r) => ({ role: r.type, id: r.id, content: r.content ?? [{ type: "text", text: r.text }] })),
    },
    kind,
  )
const recovery = (prefix) => fs.readdirSync(dir).filter((x) => x.startsWith(prefix + ".recovery-"))
const fails = (method, name, code, run) => {
  const real = fs[method]
  let calls = 0
  const hook = spyOn(fs, method).mockImplementation((p, ...args) => {
    if (p === path(name) || p.startsWith(path(name) + ".")) {
      calls++
      throw Object.assign(new Error(code), { code })
    }
    return real(p, ...args)
  })
  try {
    const value = run()
    expect(calls).toBeGreaterThan(0)
    return value
  } finally {
    hook.mockRestore()
  }
}
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "ocm-storage-"))
  dir = join(root, session.id)
  store = new ContextStore(root)
  rows = [user, step("a"), step("b")]
  request()
  edit("accepted")
  request()
  rows.push(step("ack"))
  store.finish(session, rows)
  request()
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

for (const name of ["index.jsonl", "memory.json", "meter.json", "last-good.json"]) {
  test(`ENOSPC on ${name} never exposes an accepted exclusion`, () => {
    edit("candidate", ["a", "b"])
    const p = fails("writeFileSync", name, "ENOSPC", () => request())
    const critical = ["memory.json", "last-good.json"].includes(name)
    expect(p.messages.some((m) => m.id === "a")).toBe(false)
    expect(p.messages.some((m) => m.id === "b")).toBe(critical)
    expect(JSON.stringify(p.messages)).toContain(critical ? "accepted" : "candidate")
    expect(!!read("last-good.json").pending).toBe(!critical)
    expect(read("last-good.json").good.exclude).toEqual(["a"])
    if (critical) expect(read("memory.json").notes).toBe("candidate")
  })
}

test("journal I/O failure uses only a confirmed snapshot; the current draft and journal are untouched", () => {
  edit("not confirmed", ["b"])
  const saved = read("last-good.json")
  const p = fails("openSync", "last-good.json", "EIO", () => request())
  expect(p.status).toBe("storage-error")
  expect(JSON.stringify(p.messages)).toContain("accepted")
  expect(p.messages.some((m) => m.id === "a")).toBe(false)
  expect(read("last-good.json")).toEqual(saved)
  expect(read("memory.json").notes).toBe("not confirmed")
  expect(read("meter.json").storage.failure).toBe("EIO")
  expect(request().status).toBe("ready")
  expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(true)
  expect(recovery("archive")).toHaveLength(0)
})

for (const hook of ["prepare", "finish", "reject"])
  for (const damage of ["missing", "broken", "invalid"]) {
    test(`${hook}: ${damage} journal quarantines rather than deletes archive and recovers confirmed memory`, () => {
      const journal = path("last-good.json")
      edit("abandoned", ["b"])
      request()
      if (damage === "missing") fs.unlinkSync(journal)
      else fs.writeFileSync(journal, damage === "broken" ? "{bad" : "{}")
      if (hook === "finish") store.finish(session, rows)
      if (hook === "reject") expect(store.reject(session.id)).toBe(false)
      store = new ContextStore(root)
      const p = request()
      expect(p.status).toBe("state-recovered")
      expect(p.messages.some((m) => m.id === "a")).toBe(false)
      expect(JSON.stringify(p.messages)).not.toContain("abandoned")
      expect(read("memory.json").notes).toBe("accepted")
      expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(false)
      const saved = recovery("archive")
      expect(saved).toHaveLength(1)
      expect(fs.existsSync(join(dir, saved[0], "blocks/a.txt"))).toBe(true)
      expect(fs.existsSync(join(dir, saved[0], "blocks/b.txt"))).toBe(false)
    })
  }

test("rejected draft is preserved with a durable reason, not injected into subsequent history", () => {
  const prev = request().messages
  edit("unsaved", ["a", "unknown"])
  const p = request()
  expect(p.status).toBe("draft-rejected")
  expect(p.messages).toEqual(prev)
  const rejection = read("meter.json").lastRejection
  expect(rejection.reason).toBe("unknown-or-protected")
  expect(read(rejection.file).notes).toBe("unsaved")
  expect(request().status).toBe("ready")
  expect(read("meter.json").lastRejection).toEqual(rejection)
  expect(recovery("memory.json")).toHaveLength(1)
})

test("an unpublished ID cannot be hidden by forging the index; a restore needs no index", () => {
  rows.push(step("c"))
  edit("candidate", ["a", "c"])
  fs.appendFileSync(path("index.jsonl"), '{"id":"c"}\n')
  expect(request().status).toBe("draft-rejected")
  fs.unlinkSync(path("index.jsonl"))
  edit("restored", [])
  expect(request().messages.some((m) => m.id === "a")).toBe(true)
})

test("rewind of confirmation keeps surviving groups hidden, not notes from the abandoned branch", () => {
  rows.pop()
  const p = request()
  expect(p.status).toBe("history-reset")
  expect(p.messages.some((m) => m.id === "a")).toBe(false)
  expect(read("memory.json").notes).toBe("")
  expect(read(recovery("last-good.json")[0]).good.notes).toBe("accepted")
})

test("failure to publish checkpoint receipt retains accepted notes, not an unsaved draft", () => {
  edit("unsaved", [])
  const cp = { type: "compaction", id: "cp", status: "running" }
  rows.push(cp)
  const p = fails("writeFileSync", "last-good.json", "ENOSPC", () => request("compaction"))
  expect(p.messages.some((m) => m.id === "a")).toBe(false)
  rows = [{ ...cp, status: "completed" }]
  store.finish(session, rows, true)
  expect(read("last-good.json").good.notes).toBe("accepted")
  expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(true)
})

test("unrecognized epoch isolates both the old journal and archive without replaying abandoned notes", () => {
  rows = [{ type: "compaction", id: "cp", status: "completed" }]
  expect(request().status).toBe("epoch-reset")
  expect(read("memory.json").notes).toBe("")
  expect(read(recovery("last-good.json")[0]).good.notes).toBe("accepted")
  expect(fs.existsSync(join(dir, recovery("archive")[0], "blocks/a.txt"))).toBe(true)
})

test("durable pre-output retries survive restart, not model switches or user turns", () => {
  edit("retry", ["a", "b"])
  const first = request()
  rows.push({ ...step("attempt"), time: {}, finish: undefined, content: [], retry: { attempt: 2 } })
  store = new ContextStore(root)
  expect(request()).toMatchObject({ status: "retrying", messages: first.messages })
  expect(read("last-good.json").good.notes).toBe("accepted")
  expect(request("primary", { ...model, id: "switched" }).status).toBe("rolled-back")
  expect(read("memory.json").notes).toBe("accepted")
})

test("meter reports actual UTF-8 bytes and the first rejection above the file guard is recoverable", () => {
  const size = (name) => fs.statSync(path(name)).size
  const budget = read("meter.json").storage
  expect(budget.draftBytes).toBe(size("memory.json"))
  expect(budget.journalBytes).toBe(size("last-good.json"))
  expect(budget.draftRemainingBytes).toBe(budget.draftLimitBytes - budget.draftBytes)
  // Sparse oversized user input should never be allocated by readJSON.
  fs.truncateSync(path("memory.json"), budget.draftLimitBytes + 1)
  expect(request().status).toBe("draft-rejected")
  const error = read("meter.json").lastRejection
  expect(error.reason).toBe("too-large")
  expect(size(error.file)).toBe(budget.draftLimitBytes + 1)
  expect(read("memory.json").exclude).toEqual(["a"])
  edit("исправлено 🌌", [])
  expect(request().status).toBe("ready")
  rows.push(step("restored"))
  store.finish(session, rows)
  expect(read("meter.json").storage.notesBytes).toBe(Buffer.byteLength("исправлено 🌌"))
  expect(read("meter.json").storage.journalBytes).toBe(size("last-good.json"))
  expect(read("last-good.json").good.exclude).toEqual([])
})

test("oversized internal journal is not replaced or parsed as a first start", () => {
  const n = read("meter.json").storage.journalLimitBytes + 1
  fs.truncateSync(path("last-good.json"), n)
  const p = request()
  expect(p.status).toBe("storage-error")
  expect(p.messages.some((m) => m.id === "a")).toBe(false)
  expect(fs.statSync(path("last-good.json")).size).toBe(n)
  expect(read("meter.json").storage.failure).toBe("too-large")
  expect(recovery("archive")).toHaveLength(0)
})

test("an unfinished retry followed by a new user turn cannot confirm the old draft", () => {
  edit("retry", ["a", "b"])
  request()
  rows.push(
    { ...step("attempt"), time: {}, finish: undefined, content: [], retry: { attempt: 2 } },
    { ...user, id: "new-user" },
  )
  expect(request().status).toBe("rolled-back")
  expect(read("memory.json").notes).toBe("accepted")
  expect(fs.existsSync(path("archive/blocks/b.txt"))).toBe(false)
})

test("temporary descriptor exhaustion uses the in-flight confirmed snapshot, never quarantines the archive", () => {
  edit("not confirmed", ["b"])
  request()
  const real = fs.openSync
  const hook = spyOn(fs, "openSync").mockImplementation((p, ...args) => {
    if (p === path("last-good.json") || p === path("accepted.json"))
      throw Object.assign(new Error(), { code: "EMFILE" })
    return real(p, ...args)
  })
  try {
    const p = request()
    expect(p.status).toBe("storage-error")
    expect(p.messages.some((m) => m.id === "a")).toBe(false)
    expect(JSON.stringify(p.messages)).not.toContain("not confirmed")
    expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(true)
  } finally {
    hook.mockRestore()
  }
})

for (const [operation, name, code] of [
  ["writeFileSync", "last-good.json", "ENOSPC"],
  ["openSync", "memory.json", "EIO"],
  ["openSync", "last-good.json", "EIO"],
]) {
  test(`compaction ${code} on ${name} carries exactly the confirmed projection`, () => {
    edit("just confirmed", ["a", "b"])
    request()
    rows.push(step("next"))
    const cp = { type: "compaction", id: "cp", status: "running" }
    rows.push(cp)
    const p = fails(operation, name, code, () => request("compaction"))
    const expected = "just confirmed"
    expect(JSON.stringify(p.messages)).toContain(expected)
    rows = [{ ...cp, status: "completed" }]
    store.finish(session, rows, true)
    expect(read("last-good.json").good.notes).toBe(expected)
    expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(true)
    expect(fs.existsSync(path("archive/blocks/b.txt"))).toBe(true)
  })
}

test("edit first staged during retry can be retried again and confirmed by the same assistant", () => {
  edit("late", ["a", "b"])
  expect(fails("writeFileSync", "last-good.json", "ENOSPC", () => request()).status).toBe("storage-error")
  rows.push({ ...step("retry"), time: {}, finish: undefined, content: [], retry: { attempt: 2 } })
  const p = request()
  expect(JSON.stringify(p.messages)).toContain("late")
  rows.at(-1).retry.attempt++
  expect(request()).toMatchObject({ status: "retrying", messages: p.messages })
  rows[rows.length - 1] = step("retry")
  store.finish(session, rows)
  expect(read("last-good.json").good.notes).toBe("late")
  expect(fs.existsSync(path("archive/blocks/b.txt"))).toBe(true)
})

test("a 400 after a failed confirmation write cannot reject a previously successful draft", () => {
  edit("just confirmed", ["a", "b"])
  request()
  rows.push(step("next"))
  const p = fails("writeFileSync", "last-good.json", "ENOSPC", () => request())
  expect(JSON.stringify(p.messages)).toContain("just confirmed")
  expect(store.reject(session.id)).toBe(false)
  expect(request().status).toBe("accepted")
  expect(read("last-good.json").good.notes).toBe("just confirmed")
})

test("a failed snapshot write is retried and an unsupported hardlink does not stall recovery", () => {
  edit("changed")
  request()
  rows.push(step("confirm"))
  fails("writeFileSync", "accepted.json", "ENOSPC", () => store.finish(session, rows))
  expect(read("accepted.json").good.notes).toBe("accepted")
  request()
  expect(read("accepted.json").good.notes).toBe("changed")
  edit("rejected", ["unknown"])
  const p = fails("linkSync", "memory.json", "EPERM", () => request())
  expect(p.status).toBe("draft-rejected")
  expect(read(read("meter.json").lastRejection.file).notes).toBe("rejected")
  expect(request().status).toBe("ready")
})

test("manual compaction after idle, both journals unavailable, then storage returns", () => {
  store.finish(session, rows)
  const cp = { type: "compaction", id: "manual", status: "running" }
  rows.push(cp)
  const real = fs.openSync
  const hook = spyOn(fs, "openSync").mockImplementation((p, ...args) => {
    if (p === path("last-good.json") || p === path("accepted.json"))
      throw Object.assign(new Error(), { code: "EMFILE" })
    return real(p, ...args)
  })
  try {
    expect(request("compaction").status).toBe("storage-error")
  } finally {
    hook.mockRestore()
  }
  rows = [{ ...cp, status: "completed" }]
  store.finish(session, rows, true)
  request()
  expect(read("memory.json").notes).toBe("accepted")
  expect(fs.existsSync(path("archive/blocks/a.txt"))).toBe(true)
  expect(recovery("archive")).toHaveLength(0)
})

test("rejection immediately before checkpoint saves the rejected file and reason", () => {
  edit("not lost", ["invalid-id"])
  const cp = { type: "compaction", id: "summary", status: "running" }
  rows.push(cp)
  expect(request("compaction").status).toBe("draft-rejected")
  rows = [{ ...cp, status: "completed" }]
  store.finish(session, rows, true)
  request()
  const rejection = read("meter.json").lastRejection
  expect(rejection.reason).toBe("unknown-or-protected")
  expect(read(rejection.file).notes).toBe("not lost")
  expect(read("memory.json").notes).toBe("accepted")
})
