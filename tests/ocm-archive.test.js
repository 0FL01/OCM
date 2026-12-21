import { test, expect } from "bun:test"
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { archiveRecord, ColdArchive } from "../src/ocm-archive.js"

const row = (id, content = []) => ({ id, type: "assistant", content })
const tool = (input, text) => ({
  type: "tool",
  name: "shell",
  state: { status: "completed", input, content: [{ type: "text", text }] },
})
const text = (text) => ({ type: "text", text })
const fixture = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "ocm-archive-"))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("archive retains multiline visible evidence and matched terminal notices, not reasoning or native payloads", () => {
  const r = archiveRecord(null, [
    row("a", [
      { type: "reasoning", text: "PRIVATE_REASONING" },
      { ...text("finding"), native: { payload: "PRIVATE_NATIVE" } },
      tool({ command: "git log" }, "first\nsecond"),
      { type: "file", url: "PRIVATE_ATTACHMENT" },
    ]),
    { id: "notice", type: "synthetic", text: "TERMINAL_RESULT" },
  ])
  expect(r.entry.messageIDs).toEqual(["a", "notice"])
  expect(r.entry.tools).toEqual(["shell"])
  expect(r.entry.bytes).toBe(Buffer.byteLength(r.content))
  expect(r.content).toContain("first\nsecond")
  expect(r.content).toContain("TERMINAL_RESULT")
  expect(r.content).toContain("git log")
  expect(r.content).not.toContain("PRIVATE_")
})

test("archive omits obvious credential-bearing inputs and outputs without losing message pointers", () => {
  for (const part of [
    tool({ command: "cat ~/.config/opencode/secrets.env" }, "CREDENTIAL_SENTINEL"),
    tool({ headers: { Authorization: "Bearer CREDENTIAL_SENTINEL" } }, "CREDENTIAL_SENTINEL"),
    tool({ command: "inspect" }, "password=CREDENTIAL_SENTINEL"),
  ]) {
    const r = archiveRecord("checkpoint", [row("a", [part])])
    expect(r.content).not.toContain("CREDENTIAL_SENTINEL")
    expect(r.content).toContain("[omitted:")
    expect(r.content).toContain("Message: a")
  }
})

test("staging is invisible, acceptance is idempotent, and index plus files are private", () =>
  fixture((dir) => {
    const r = archiveRecord(null, [row("a", [text("witness")])])
    let a = new ColdArchive(dir)
    a.stage("primary", "rev", [r])
    expect(readdirSync(a.blocks)).toEqual([])
    expect(readFileSync(a.index, "utf8")).toBe("")
    a = new ColdArchive(dir)
    a.accept("primary", "rev")
    a.verify([r])
    a.publish([r])
    a.accept("primary", "rev")
    expect(readdirSync(a.blocks)).toEqual(["a.txt"])
    expect(readFileSync(a.index, "utf8").trim().split("\n").length).toBe(1)
    expect(lstatSync(a.dir).mode & 0o777).toBe(0o700)
    expect(lstatSync(a.index).mode & 0o777).toBe(0o600)
    expect(lstatSync(join(a.blocks, "a.txt")).mode & 0o777).toBe(0o600)
    expect(existsSync(a.slot("primary"))).toBe(false)
  }))

test("rejected and mismatched staging never publishes; prune preserves previous epochs", () =>
  fixture((dir) => {
    const a = new ColdArchive(dir)
    const old = archiveRecord(null, [row("old")])
    const kept = archiveRecord("cp", [row("kept")])
    const dropped = archiveRecord("cp", [row("drop"), { id: "notice", type: "synthetic", text: "terminal" }])
    a.stage("primary", "old", [old])
    a.discard("primary")
    a.stage("compaction", "wrong", [old])
    a.accept("compaction", "other")
    expect(readdirSync(a.blocks)).toEqual([])
    a.publish([old, kept, dropped])
    a.prune("cp", new Set(["kept", "drop"]))
    expect(readdirSync(a.blocks).sort()).toEqual(["kept.txt", "old.txt"])
    a.prune(null, new Set(), true)
    expect(readdirSync(a.blocks)).toEqual([])
  }))

test("archive rejects symlink directories and invalid file identifiers", () =>
  fixture((dir) => {
    expect(() => archiveRecord(null, [row("../escape")])).toThrow()
    const a = new ColdArchive(dir)
    rmSync(a.blocks, { recursive: true })
    symlinkSync(dir, a.blocks)
    expect(() => new ColdArchive(dir)).toThrow()
  }))

import { ContextStore, atomic, checkpointRecords } from "../src/ocm.js"

const model = { providerID: "fixture", id: "model" }
const session = { id: "ses_archive", model }
const assistant = (id, content = [text(id)]) => ({
  ...row(id, content),
  model,
  finish: "stop",
  time: { completed: 1 },
})
const user = { id: "u", type: "user", text: "task" }
const lower = (rows) =>
  rows.map((r) => ({
    id: r.id,
    role: r.type === "assistant" ? "assistant" : "user",
    content: [{ type: "text", text: r.text ?? r.content?.[0]?.text ?? r.id }],
  }))
const harness = (root) => {
  let store = new ContextStore(root)
  const dir = join(root, session.id)
  const archive = () => new ColdArchive(dir)
  const prepare = (rows, kind = "primary", messages = lower(rows)) =>
    store.prepare(session, rows, { model, messages }, kind)
  const edit = (exclude, notes = "") => {
    const path = join(dir, "memory.json")
    const draft = JSON.parse(readFileSync(path, "utf8"))
    atomic(path, { ...draft, exclude, notes })
  }
  return {
    dir,
    archive,
    prepare,
    edit,
    finish: (rows, terminalOnly = false) => store.finish(session, rows, terminalOnly),
    reject: () => store.reject(session.id),
    restart: () => {
      store = new ContextStore(root)
    },
    remove: () => store.remove(session.id),
  }
}

test("runtime publishes only accepted exclusions; restore and repeated exclusion do not duplicate", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a", [text("EVIDENCE")])]
    h.prepare(rows)
    h.edit(["a"])
    expect(JSON.stringify(h.prepare(rows).messages)).not.toContain("EVIDENCE")
    expect(h.archive().has("a")).toBe(false)
    expect(h.reject()).toBe(true)
    expect(JSON.stringify(h.prepare(rows).messages)).toContain("EVIDENCE")
    expect(h.archive().has("a")).toBe(false)
    h.edit(["a"])
    h.prepare(rows)
    h.restart()
    const accepted = [...rows, assistant("accepted")]
    h.finish(accepted)
    expect(h.archive().has("a")).toBe(true)
    expect(readFileSync(join(h.archive().blocks, "a.txt"), "utf8")).toContain("EVIDENCE")
    h.prepare(accepted)
    h.edit([])
    expect(JSON.stringify(h.prepare(accepted).messages)).toContain("EVIDENCE")
    const restored = [...accepted, assistant("restored")]
    h.finish(restored)
    h.prepare(restored)
    h.edit(["a"])
    h.prepare(restored)
    h.finish([...restored, assistant("reexcluded")])
    expect(h.archive().entries.size).toBe(1)
  }))

test("runtime archives a compaction-only edit after successful checkpoint, even without notes", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a", [text("CHECKPOINT_EVIDENCE")])]
    const running = { id: "cp", type: "compaction", status: "running" }
    h.prepare(rows)
    h.edit(["a"])
    h.prepare([...rows, running], "compaction", lower(rows))
    expect(h.archive().has("a")).toBe(false)
    h.prepare([...rows, { ...running, status: "failed" }], "primary", lower(rows))
    expect(h.archive().has("a")).toBe(false)
    // The failed checkpoint's draft may be tried by the next primary call.
    // Discard that unconfirmed primary attempt before starting a fresh edit.
    h.prepare(rows)
    h.edit(["a"])
    h.prepare([...rows, running], "compaction", lower(rows))
    h.restart()
    const cp = { ...running, status: "completed", text: "summary" }
    h.prepare([cp])
    expect(h.archive().has("a")).toBe(true)
    expect(readFileSync(join(h.archive().blocks, "a.txt"), "utf8")).toContain("CHECKPOINT_EVIDENCE")
    expect(JSON.parse(readFileSync(join(h.dir, "memory.json"), "utf8")).exclude).toEqual([])
    // A rewind across the checkpoint deliberately discards cold copies.
    h.prepare(rows)
    expect(h.archive().entries.size).toBe(0)
  }))

test("runtime keeps old epochs and removes only discarded current-epoch records", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a")]
    h.prepare(rows)
    h.edit(["a"])
    h.prepare(rows)
    const accepted = [...rows, assistant("ok")]
    h.finish(accepted)
    const cp = { id: "cp", type: "compaction", status: "running" }
    h.prepare([...accepted, cp], "compaction", lower(accepted))
    const next = [{ ...cp, status: "completed" }, assistant("b")]
    h.prepare(next)
    h.edit(["b"])
    h.prepare(next)
    h.finish([...next, assistant("ok2")])
    expect([...h.archive().entries.keys()]).toEqual(["a", "u", "ok", "b"])
    h.prepare([next[0], { ...user, id: "new" }])
    expect([...h.archive().entries.keys()]).toEqual(["a", "u", "ok"])
    h.remove()
    expect(existsSync(h.dir)).toBe(false)
  }))

test("archive I/O failure never prevents projection or acceptance", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a", [text("HIDE_ME")])]
    h.prepare(rows)
    rmSync(join(h.dir, "archive"), { recursive: true })
    symlinkSync(root, join(h.dir, "archive"))
    h.edit(["a"], "preserved")
    const p = h.prepare(rows)
    expect(p.active).toBe(true)
    expect(JSON.stringify(p.messages)).not.toContain("HIDE_ME")
    h.finish([...rows, assistant("ok")])
    const s = JSON.parse(readFileSync(join(h.dir, "last-good.json"), "utf8"))
    expect(s.good.exclude).toEqual(["a"])
    expect(s.good.notes).toBe("preserved")
  }))

test("ordinary native compaction archives the entire preceding visible epoch without pruning", () =>
  fixture((root) => {
    const h = harness(root)
    const rows = [
      { ...user, text: "USER_WITNESS", files: [{ data: "PRIVATE_ATTACHMENT" }] },
      assistant("a", [
        text("ASSISTANT_WITNESS"),
        { type: "reasoning", text: "PRIVATE_REASONING" },
        tool({ command: "echo evidence" }, "RESULT_WITNESS"),
      ]),
      { id: "notice", type: "synthetic", text: "REPORT_WITNESS" },
      { id: "skill", type: "skill", text: "SKILL_WITNESS" },
      {
        id: "shell",
        type: "shell",
        status: "exited",
        command: "echo shell",
        output: { output: "SHELL_WITNESS" },
      },
      { id: "system", type: "system", text: "PRIVATE_SYSTEM" },
      { id: "idle", type: "idle" },
    ]
    h.prepare(rows)
    const cp = { id: "cp", type: "compaction", status: "running", reason: "manual" }
    const later = assistant("later", [text("POST_BOUNDARY")])
    // Native provider lowering need not expose every canonical row.
    const messages = lower(rows.slice(0, 2))
    const projected = h.prepare([...rows, cp, later], "compaction", messages)
    expect(projected.messages).toEqual(messages)
    expect(h.archive().entries.size).toBe(0)
    expect(existsSync(h.archive().slot("compaction"))).toBe(true)
    h.finish([{ ...cp, status: "completed", summary: "summary" }, later], true)
    const a = h.archive()
    expect([...a.entries.keys()]).toEqual(["u", "a", "notice", "skill", "shell"])
    const output = readdirSync(a.blocks)
      .map((f) => readFileSync(join(a.blocks, f), "utf8"))
      .join("\n")
    for (const witness of ["USER", "ASSISTANT", "RESULT", "REPORT", "SKILL", "SHELL"])
      expect(output).toContain(witness + "_WITNESS")
    expect(output).not.toContain("PRIVATE_")
    expect(output).not.toContain("POST_BOUNDARY")
    expect(existsSync(a.slot("compaction"))).toBe(false)
    const state = JSON.parse(readFileSync(join(h.dir, "last-good.json"), "utf8"))
    expect(state.epoch).toBe("cp")
    expect(state.good.exclude).toEqual([])
  }))

test("automatic and failed checkpoints use identical archive semantics; previous summaries persist", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a")]
    h.prepare(rows)
    const cp = { id: "cp", type: "compaction", status: "running", reason: "auto" }
    h.prepare([...rows, cp], "compaction", lower(rows))
    h.finish([...rows, { ...cp, status: "failed" }], true)
    expect(h.archive().entries.size).toBe(0)
    expect(existsSync(h.archive().slot("compaction"))).toBe(false)
    const cp2 = { ...cp, id: "cp2" }
    h.prepare([...rows, cp2], "compaction", lower(rows))
    h.finish(
      [{ ...cp2, status: "completed", summary: "PREVIOUS_SUMMARY", native: { secret: "PRIVATE_NATIVE" } }],
      true,
    )
    const next = [{ ...cp2, status: "completed", summary: "PREVIOUS_SUMMARY" }, assistant("b")]
    h.prepare(next)
    const cp3 = { ...cp, id: "cp3" }
    h.prepare([...next, cp3], "compaction", lower(next))
    h.finish([{ ...cp3, status: "completed", summary: "new summary" }], true)
    expect([...h.archive().entries.keys()]).toEqual(["u", "a", "cp2", "b"])
    expect(readFileSync(join(h.archive().blocks, "cp2.txt"), "utf8")).toContain("PREVIOUS_SUMMARY")
  }))

test("compaction deduplicates all message IDs, including grouped terminal results", () =>
  fixture((root) => {
    const h = harness(root),
      a = h.archive
    // Build records with a shell notice already present in an accepted group.
    h.prepare([user, assistant("launch")])
    const launch = assistant("launch"),
      notice = { id: "notice", type: "synthetic", text: "old result" }
    a().publish([archiveRecord(null, [launch, notice])])
    const records = checkpointRecords(null, [user, launch, notice, assistant("new")], a().covered())
    expect(records.map((r) => r.entry.messageIDs)).toEqual([["u"], ["new"]])
  }))

test("late terminal notification cannot roll back a newer primary edit", () =>
  fixture((root) => {
    const h = harness(root),
      rows = [user, assistant("a")]
    h.prepare(rows)
    const cp = { id: "cp", type: "compaction", status: "running" }
    h.prepare([...rows, cp], "compaction", lower(rows))
    const next = [{ ...cp, status: "completed", summary: "summary" }, assistant("b")]
    h.prepare(next)
    h.edit(["b"], "new draft")
    h.prepare(next)
    const file = join(h.dir, "last-good.json")
    const before = readFileSync(file, "utf8")
    expect(JSON.parse(before).pending).not.toBeNull()
    h.finish(next, true)
    expect(readFileSync(file, "utf8")).toBe(before)
    h.finish([...next, assistant("accepted")])
    expect(h.archive().has("b")).toBe(true)
  }))

test("new historical row types redact credentials and ignore attached or opaque fields", () => {
  const records = checkpointRecords(null, [
    { id: "user", type: "user", text: "password=PRIVATE_SECRET", files: [{ data: "PRIVATE_FILE" }] },
    { id: "skill", type: "skill", text: "ordinary text", native: { data: "PRIVATE_NATIVE" } },
    {
      id: "shell",
      type: "shell",
      command: "cat ~/.config/opencode/secrets.env",
      output: { output: "PRIVATE_SECRET" },
    },
    {
      id: "assistant",
      type: "assistant",
      content: [
        {
          type: "tool",
          name: "shell",
          state: { status: "error", input: { command: "false" }, error: { message: "FAILED_WITNESS" } },
        },
      ],
    },
  ])
  const output = records.map((r) => r.content).join("\n")
  expect(output).not.toContain("PRIVATE_")
  expect(output).toContain("FAILED_WITNESS")
})
