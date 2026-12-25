import { fileURLToPath } from "node:url"
import { afterAll, expect, mock, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const state = mkdtempSync(join(tmpdir(), "ocm-hooks-"))
const oldState = process.env.XDG_STATE_HOME
process.env.XDG_STATE_HOME = state
const { default: plugin } = await import("../src/index.js")
if (oldState === undefined) delete process.env.XDG_STATE_HOME
else process.env.XDG_STATE_HOME = oldState
afterAll(() => rmSync(state, { recursive: true, force: true }))

const deferred = () => {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}
test("deletion fences an in-flight hook without affecting another session", async () => {
  const root = join(state, "opencode", "context"),
    id = "ses_deleted",
    other = "ses_other"
  mkdirSync(join(root, id), { recursive: true })
  mkdirSync(join(root, other), { recursive: true })
  const hooks = {},
    lookupStarted = deferred(),
    release = deferred(),
    deletion = deferred(),
    delivered = deferred()
  const model = { providerID: "fixture", id: "model", variant: "medium" }
  const dispose = await plugin.setup({
    options: { shellFirst: false, recall: false },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
      get: async ({ sessionID }) => ({ data: { id: sessionID, model } }),
      context: async () => ({ data: [] }),
    },
    permission: { hook: async () => ({ dispose() {} }) },
    shell: { hook: async () => ({ dispose() {} }) },
    model: {
      list: async () => {
        lookupStarted.resolve()
        await release.promise
        return { data: [] }
      },
    },
    event: {
      subscribe: async function* ({ signal }) {
        await deletion.promise
        yield { data: { sessionID: id } }
        delivered.resolve()
        if (!signal.aborted) await new Promise((r) => signal.addEventListener("abort", r, { once: true }))
      },
    },
  })
  const event = { sessionID: id, model, system: [], messages: [] }
  try {
    const pending = hooks.context(event)
    await lookupStarted.promise
    deletion.resolve()
    await delivered.promise
    expect(existsSync(join(root, id))).toBe(false)
    release.resolve()
    await pending
    expect(existsSync(join(root, id))).toBe(false)
    expect(existsSync(join(root, other))).toBe(true)
    expect(event.system).toEqual([])
  } finally {
    release.resolve()
    deletion.resolve()
    await dispose()
  }
})

// A native Effect can interrupt the wait on a Promise hook without cancelling
// the JS callback itself. Hold the history snapshot, not the journal write.
async function lifecycle(id, noteProjection) {
  const model = { providerID: "fixture", id: "model", variant: "high" }
  const session = { id, model }
  const dir = join(state, "opencode", "context", id)
  const hooks = {},
    gates = [],
    notifications = []
  let wake = deferred()
  const emit = (type) => {
    const delivered = deferred()
    notifications.push({ event: { type, data: { sessionID: id } }, delivered })
    wake.resolve()
    return delivered.promise
  }
  const user = (id) => ({ id, type: "user", text: id })
  const assistant = (id) => ({
    id,
    type: "assistant",
    model,
    time: { completed: 1 },
    finish: "stop",
    content: [{ type: "text", text: id }],
  })
  const message = (id, role, body) => ({ id, role, content: [{ type: "text", text: body }] })
  const lower = (rows) =>
    rows.flatMap((r) =>
      r.type === "compaction" && r.status !== "completed"
        ? []
        : [message(r.id, r.type === "assistant" ? "assistant" : "user", r.summary ?? r.text ?? r.id)],
    )
  let rows = [user("u"), assistant("old")]
  const event = () => ({ sessionID: id, model, system: [], messages: lower(rows) })
  const read = () => JSON.parse(readFileSync(join(dir, "last-good.json"), "utf8"))
  const files = () =>
    Object.fromEntries(
      ["last-good.json", "memory.json", "index.jsonl", "meter.json", "archive/index.jsonl"].map((name) => [
        name,
        readFileSync(join(dir, name), "utf8"),
      ]),
    )
  const dispose = await plugin.setup({
    options: { shellFirst: false, recall: false, noteProjection },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
      get: async () => ({ data: session }),
      context: async () => {
        const snapshot = structuredClone(rows),
          gate = gates.shift()
        if (gate) {
          gate.started.resolve()
          await gate.release.promise
        }
        return { data: snapshot }
      },
    },
    permission: { hook: async () => ({ dispose() {} }) },
    shell: { hook: async () => ({ dispose() {} }) },
    model: { list: async () => ({ data: [] }) },
    event: {
      subscribe: async function* ({ signal, types }) {
        expect(types).toContain("session.compaction.ended")
        expect(types).toContain("session.compaction.failed")
        while (!signal.aborted) {
          const next = notifications.shift()
          if (next) {
            yield next.event
            next.delivered.resolve()
            continue
          }
          const gate = (wake = deferred()),
            abort = () => gate.resolve()
          signal.addEventListener("abort", abort, { once: true })
          try {
            await gate.promise
          } finally {
            signal.removeEventListener("abort", abort)
          }
        }
      },
    },
  })
  const held = async (kind = "context") => {
    const gate = { started: deferred(), release: deferred() },
      e = event()
    gates.push(gate)
    const done = hooks[kind](e)
    await gate.started.promise
    return { event: e, release: () => gate.release.resolve(), done }
  }
  await hooks.context(event())
  const draft = JSON.parse(readFileSync(join(dir, "memory.json"), "utf8"))
  if (!noteProjection) draft.exclude = ["old"]
  draft.notes = "KEEP_ACCEPTED_NOTES"
  writeFileSync(join(dir, "memory.json"), JSON.stringify(draft))
  await hooks.context(event())
  rows.push(assistant("accepted"))
  await hooks["experimental.idle"]({ sessionID: id })
  expect(read().good.exclude).toEqual(noteProjection ? [] : ["old"])
  expect(read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
  return {
    hooks,
    event,
    read,
    files,
    held,
    dispose,
    emit,
    dir,
    append: (id) => rows.push(user(id)),
    respond: (id) => rows.push({ ...assistant(id), tokens: { input: 100 } }),
    running: () => rows.push({ id: "checkpoint", type: "compaction", status: "running", summary: "" }),
    complete: (extra) => {
      rows = [{ id: "checkpoint", type: "compaction", status: "completed", summary: "summary", ...extra }]
    },
    fail: () => {
      rows = rows.map((r) => (r.id === "checkpoint" ? { ...r, status: "failed" } : r))
    },
  }
}

test("projection options preserve guidance and fence superseded snapshots", async () => {
  const systems = []
  for (const mode of ["defer", "journal", "unknown"]) {
    const h = await lifecycle(`ses_option_${mode}`, mode)
    const old = await h.held()
    try {
      h.append("new-user")
      const current = h.event()
      await h.hooks.context(current)
      systems.push(current.system)
      const at = current.messages.findIndex((m) => m.content[0].text.includes("KEEP_ACCEPTED_NOTES"))
      expect(at).toBe(mode === "defer" ? -1 : mode === "journal" ? 2 : 1)
      const expected = h.files()
      old.release()
      await old.done
      expect(h.files()).toEqual(expected)
      expect(old.event.system).toEqual([])
    } finally {
      old.release()
      await old.done
      await h.dispose()
    }
  }
  expect(systems[0]).toEqual(systems[2])
  expect(systems[1]).toEqual(systems[2])
})

test("abandoned context callback cannot reset the newer view on resume", async () => {
  const h = await lifecycle("ses_resume_race")
  const old = await h.held()
  try {
    h.append("new-user")
    const current = h.event()
    await h.hooks.context(current)
    const expected = h.files()
    expect(h.read().view.anchor).toBe("new-user")
    expect(JSON.stringify(current.messages)).not.toContain('"id":"old"')
    old.release()
    await old.done
    expect(h.files()).toEqual(expected)
    expect(old.event.system).toEqual([])
    expect(h.read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
    expect(h.read().good.exclude).toEqual(["old"])
  } finally {
    old.release()
    await old.done
    await h.dispose()
  }
})

test("abandoned pre-compaction callback cannot rewind a successful checkpoint epoch", async () => {
  const h = await lifecycle("ses_compact_race")
  const old = await h.held()
  try {
    h.append("new-user")
    await h.hooks.context(h.event())
    h.running()
    await h.hooks.compaction(h.event())
    expect(h.read().compaction.id).toBe("checkpoint")
    h.complete()
    await h.hooks.context(h.event())
    const expected = h.files()
    expect(h.read().epoch).toBe("checkpoint")
    expect(h.read().good.exclude).toEqual([])
    expect(h.read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
    old.release()
    await old.done
    expect(h.files()).toEqual(expected)
    expect(old.event.system).toEqual([])
  } finally {
    old.release()
    await old.done
    await h.dispose()
  }
})

test("abandoned idle callback cannot reconcile against an older history snapshot", async () => {
  const h = await lifecycle("ses_idle_race")
  const old = await h.held("experimental.idle")
  try {
    h.append("new-user")
    await h.hooks.context(h.event())
    const expected = h.files()
    old.release()
    await old.done
    expect(h.files()).toEqual(expected)
    expect(h.read().good.exclude).toEqual(["old"])
  } finally {
    old.release()
    await old.done
    await h.dispose()
  }
})

test("settling a superseded callback never clears the newer in-flight ticket", async () => {
  const h = await lifecycle("ses_ticket_race")
  const a = await h.held()
  h.append("second-user")
  const b = await h.held()
  try {
    a.release()
    await a.done
    expect(a.event.system).toEqual([])
    h.append("third-user")
    await h.hooks.context(h.event())
    const expected = h.files()
    b.release()
    await b.done
    expect(b.event.system).toEqual([])
    expect(h.files()).toEqual(expected)
  } finally {
    a.release()
    b.release()
    await a.done
    await b.done
    await h.dispose()
  }
})

test("project recall shell PATH and permission hook preserve scope and explicit denials", async () => {
  const root = join(state, "opencode", "context"),
    data = mkdtempSync(join(tmpdir(), "ocm-recall-db-"))
  const own = "ses_recall_current",
    peer = "ses_recall_peer",
    foreign = "ses_recall_foreign"
  const previousState = process.env.XDG_STATE_HOME,
    previousData = process.env.XDG_DATA_HOME
  process.env.XDG_STATE_HOME = state
  process.env.XDG_DATA_HOME = data
  mkdirSync(join(data, "opencode"), { recursive: true })
  const db = new Database(join(data, "opencode", "opencode.db"))
  const hooks = {},
    model = { providerID: "fixture", id: "model" }
  let dispose
  try {
    db.exec(
      "CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, directory TEXT, title TEXT, parent_id TEXT, time_updated INTEGER, revert TEXT)",
    )
    const insert = db.prepare("INSERT INTO session_v2 VALUES(?,?,?,?,?,?,?,?)")
    for (const [id, p] of [
      [own, "p"],
      [peer, "p"],
      [foreign, "q"],
    ]) {
      insert.run(id, p, null, "/repo", id, null, 1, null)
      const dir = join(root, id, "archive")
      mkdirSync(join(dir, "blocks"), { recursive: true })
      writeFileSync(join(dir, "index.jsonl"), '{"id":"msg_fixture"}\n')
    }
    dispose = await plugin.setup({
      options: { shellFirst: false },
      session: {
        hook: async () => ({ dispose() {} }),
        get: async ({ sessionID }) => ({ data: { id: sessionID, model } }),
      },
      shell: {
        hook: async (name, fn) => {
          hooks[name] = fn
          return { dispose() {} }
        },
      },
      permission: {
        hook: async (name, fn) => {
          hooks[name] = fn
          return { dispose() {} }
        },
      },
      event: {
        subscribe: async function* ({ signal }) {
          if (!signal.aborted) await new Promise((r) => signal.addEventListener("abort", r, { once: true }))
        },
      },
    })
    const env = { PATH: "/usr/bin" }
    hooks["create.before"]({ env })
    hooks["create.before"]({ env })
    expect(
      env.PATH.split(":").filter((p) => p === fileURLToPath(new URL("../bin", import.meta.url))).length,
    ).toBe(1)
    const remote = {}
    hooks["create.before"]({ env: remote })
    expect(remote.PATH).toBeUndefined()
    const ownDir = join(root, own),
      peerDir = join(root, peer),
      foreignDir = join(root, foreign)
    const check = async (resources, effect = "ask", action = "external_directory") => {
      const e = { sessionID: own, resources, effect, action }
      await hooks.evaluate(e)
      return e.effect
    }
    expect(await check([join(ownDir, "*")])).toBe("allow")
    expect(await check([join(peerDir, "archive", "blocks", "*")])).toBe("allow")
    expect(await check([join(ownDir, "*"), join(peerDir, "archive", "blocks", "*")])).toBe("allow")
    expect(await check([join(peerDir, "archive", "blocks", "*")], "deny")).toBe("deny")
    expect(await check([join(peerDir, "archive", "blocks", "*")], "ask", "edit")).toBe("ask")
    expect(
      await check([join(peerDir, "archive", "blocks", "*"), join(foreignDir, "archive", "blocks", "*")]),
    ).toBe("ask")
    expect(await check([join(peerDir, "archive", "*")])).toBe("ask")
    expect(await check([join(peerDir, "memory.json")])).toBe("ask")
    expect(await check(["*"])).toBe("ask")
  } finally {
    await dispose?.()
    db.close()
    rmSync(data, { recursive: true, force: true })
    if (previousState === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = previousState
    if (previousData === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previousData
  }
})

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return
    await Bun.sleep(2)
  }
  throw new Error("terminal event was not reconciled")
}

test("precomputation and the next primary may overlap in either order", async () => {
  const h = await lifecycle("ses_background_overlap")
  try {
    for (const [first, second] of [["context", "compaction"], ["compaction", "context"]]) {
      const waiting = await h.held(first)
      const other = h.event()
      await h.hooks[second](other)
      waiting.release()
      await waiting.done
      expect(waiting.event.system).toHaveLength(1)
      expect(waiting.event.system).toEqual(other.system)
      expect(waiting.event.messages).toEqual(other.messages)
    }
  } finally {
    await h.dispose()
  }
})

test("a delayed held summary binds its actual prefix; a manual swap carries the next successful edit", async () => {
  const h = await lifecycle("ses_background_swap")
  try {
    const summary = h.event()
    h.respond("retained")
    h.respond("later")
    await h.hooks.compaction(summary)
    expect(h.read().background.keepID).toBe("retained")
    const path = join(h.dir, "memory.json")
    const draft = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({ ...draft, notes: "last successful edit" }))
    await h.hooks.context(h.event())
    h.respond("ack")
    await h.hooks["experimental.model.resolve"]({ sessionID: summary.sessionID, kind: "compaction" })
    h.complete({ reason: "manual", metadata: { keepID: "retained" } })
    await h.hooks.context(h.event())
    expect(h.read().good.notes).toBe("last successful edit")
    expect(h.files()["archive/index.jsonl"]).toContain('"id":"accepted"')
    expect(h.files()["archive/index.jsonl"]).not.toContain('"id":"retained"')
  } finally {
    await h.dispose()
  }
})

test("a delayed background hook cannot hide the primary confirmation before automatic swap", async () => {
  const h = await lifecycle("ses_background_delayed")
  h.respond("retained")
  const held = await h.held("compaction")
  held.event.messages.pop() // the held summary stops immediately before the retained assistant
  try {
    const path = join(h.dir, "memory.json")
    const draft = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({ ...draft, notes: "last successful edit" }))
    await h.hooks.context(h.event())
    h.respond("ack")
    const next = h.hooks["experimental.model.resolve"]({ sessionID: held.event.sessionID, kind: "primary" })
    held.release()
    await Promise.all([held.done, next])
    h.complete({ reason: "auto", metadata: { keepID: "retained" } })
    await h.hooks.context(h.event())
    expect(h.read().good.notes).toBe("last successful edit")
  } finally {
    held.release()
    await held.done
    await h.dispose()
  }
})

test("a background HTTP 400 cannot roll back a pending primary; a later primary 400 still can", async () => {
  const h = await lifecycle("ses_background_retry")
  try {
    await h.hooks.context(h.event())
    const summary = h.event()
    const { sessionID } = summary
    h.respond("retained")
    await h.hooks.compaction(summary)
    const path = join(h.dir, "memory.json")
    const draft = JSON.parse(readFileSync(path, "utf8"))
    writeFileSync(path, JSON.stringify({ ...draft, exclude: ["old", "accepted"] }))
    await h.hooks.context(h.event())
    const sent = h.read().pending
    expect(sent).not.toBeNull()
    const retry = async (kind, status) => {
      await h.hooks["http.response"]({ sessionID, kind, response: { status } })
      const e = { sessionID, error: { type: "provider.invalid-request", status }, decision: { retry: false } }
      await h.hooks.retry(e)
      return e.decision.retry
    }
    expect(await retry("compaction", 400)).toBe(false)
    expect(h.read().pending).toEqual(sent)
    expect(existsSync(join(h.dir, "archive/.primary.json"))).toBe(true)
    expect(await retry("primary", 400)).toBe(true)
    expect(h.read().pending).toBeNull()
    expect(existsSync(join(h.dir, "archive/.primary.json"))).toBe(false)
  } finally {
    await h.dispose()
  }
})

test("active compaction preserves guidance order and historical note roles", async () => {
  const h = await lifecycle("ses_prefix")
  try {
    const event = () => ({ ...h.event(), system: [{ type: "text", text: "agent" }, { type: "text", text: "repo" }] })
    const primary = event()
    await h.hooks.context(primary)
    h.running()
    const summary = event()
    await h.hooks.compaction(summary)
    expect(summary.system).toEqual(primary.system)
    expect(summary.system).toHaveLength(3)
    expect(summary.system.at(-1).text).toContain("memory.json")
    expect(JSON.stringify(summary.system)).not.toContain("KEEP_ACCEPTED_NOTES")
    expect(summary.messages).toEqual(primary.messages)
    expect(summary.messages.find((m) => m.content[0].text.includes("KEEP_ACCEPTED_NOTES")).role).toBe("user")
  } finally {
    await h.dispose()
  }
})

test("native compaction event publishes archive without a later primary or idle hook", async () => {
  const h = await lifecycle("ses_compact_event")
  try {
    h.append("new-user")
    h.running()
    await h.hooks.compaction(h.event())
    expect(existsSync(join(h.dir, "archive", ".compaction.json"))).toBe(true)
    h.complete()
    await h.emit("session.compaction.ended")
    await until(() => h.read().epoch === "checkpoint")
    const index = JSON.parse("[" + h.files()["archive/index.jsonl"].trim().split("\n").join(",") + "]")
    expect(index.flatMap((e) => e.messageIDs)).toContain("new-user")
    expect(index.flatMap((e) => e.messageIDs)).toContain("accepted")
    expect(h.read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
    expect(h.read().good.exclude).toEqual([])
    expect(existsSync(join(h.dir, "archive", ".compaction.json"))).toBe(false)
  } finally {
    await h.dispose()
  }
})

test("failed compaction event discards staging and preserves accepted memory", async () => {
  const h = await lifecycle("ses_failed_event")
  try {
    h.running()
    await h.hooks.compaction(h.event())
    const before = h.files()["archive/index.jsonl"]
    h.fail()
    await h.emit("session.compaction.failed")
    await until(() => h.read().compaction === null)
    expect(h.files()["archive/index.jsonl"]).toBe(before)
    expect(h.read().good.exclude).toEqual(["old"])
    expect(h.read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
    expect(existsSync(join(h.dir, "archive", ".compaction.json"))).toBe(false)
  } finally {
    await h.dispose()
  }
})

test("late compaction event does not supersede the newer primary hook", async () => {
  const h = await lifecycle("ses_compact_event_race")
  h.running()
  await h.hooks.compaction(h.event())
  h.complete()
  const current = await h.held()
  try {
    await h.emit("session.compaction.ended")
    current.release()
    await current.done
    expect(h.read().epoch).toBe("checkpoint")
    expect(h.read().good.notes).toBe("KEEP_ACCEPTED_NOTES")
    expect(current.event.system.length).toBeGreaterThan(0)
    expect(h.files()["archive/index.jsonl"]).toContain('"id":"accepted"')
  } finally {
    current.release()
    await current.done
    await h.dispose()
  }
})

test("native child eligibility uses scoped paginated metadata and fails closed on lookup error", async () => {
  const id = "ses_child_lookup_parent",
    dir = join(state, "opencode", "context", id)
  const model = { providerID: "fixture", id: "model" }
  const child = "ses_child_lookup_peer"
  const row = {
    id: "a",
    type: "assistant",
    model,
    time: { completed: 10 },
    finish: "tool-calls",
    tokens: { input: 1 },
    content: [
      {
        type: "tool",
        id: "c",
        name: "subagent",
        time: { completed: 10 },
        state: {
          status: "completed",
          metadata: { sessionID: child, status: "running" },
          input: {},
          content: [{ type: "text", text: child }],
        },
      },
    ],
  }
  const report = {
    id: "n",
    type: "synthetic",
    metadata: { source: "subagent", childID: child, state: "completed" },
    time: { created: 30 },
    text:
      '<background-result kind="subagent" sessionID="' +
      child +
      '" state="completed" description="fixture">\nDONE\n</background-result>',
  }
  const rows = [row, report]
  const event = () => ({
    sessionID: id,
    model,
    system: [],
    messages: [
      { id: "a", role: "assistant", content: [{ type: "tool-call", id: "c", name: "subagent", input: {} }] },
      {
        role: "tool",
        content: [{ type: "tool-result", id: "c", name: "subagent", result: { type: "text", value: child } }],
      },
      { id: "n", role: "user", content: [{ type: "text", text: report.text }] },
    ],
  })
  const hooks = {},
    queries = []
  let fail = false,
    active = false
  const dispose = await plugin.setup({
    options: { shellFirst: false, recall: false },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
      get: async () => ({ data: { id, model } }),
      context: async () => ({ data: rows }),
      list: async (query) => {
        queries.push(query)
        if (fail) throw new Error("metadata unavailable")
        if (!query.cursor)
          return {
            data: [{ id: "ses_unrelated", parentID: "ses_other", time: { busy: 1, idle: 20 } }],
            cursor: { next: "next" },
          }
        return {
          data: [{ id: child, parentID: id, time: { busy: active ? 40 : 1, idle: 20 } }],
          cursor: { next: "unused" },
        }
      },
    },
    permission: { hook: async () => ({ dispose() {} }) },
    shell: { hook: async () => ({ dispose() {} }) },
    model: { list: async () => ({ data: [] }) },
    event: {
      subscribe: async function* ({ signal }) {
        if (!signal.aborted) await new Promise((r) => signal.addEventListener("abort", r, { once: true }))
      },
    },
  })
  const eligible = () =>
    readFileSync(join(dir, "index.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).id)
  try {
    let e = event()
    await hooks.context(e)
    expect(queries).toEqual([
      { parentID: id, limit: 50 },
      { cursor: "next", limit: 50 },
    ])
    expect(eligible()).toEqual(["a", "n"])
    expect(e.messages).toEqual(event().messages)
    active = true
    e = event()
    await hooks.context(e)
    expect(eligible()).toEqual(["n"])
    fail = true
    e = event()
    await hooks.context(e)
    expect(eligible()).toEqual(["n"])
    expect(e.system.length).toBeGreaterThan(0)
  } finally {
    await dispose()
  }
})

test("step meters follow historical models across switches, not the selected model", async () => {
  const id = "ses_meter_switch",
    hooks = {}
  const a = { providerID: "one", id: "cx/model", variant: "high" },
    b = { providerID: "two", id: a.id }
  const rows = [a, b, { ...a, id: "unknown" }].map((model, i) => ({
    id: `a${i}`,
    type: "assistant",
    model,
    time: { completed: 1 },
    tokens: { input: 100000 },
    content: [{ type: "tool", name: "shell", state: { status: "completed" } }],
  }))
  const messages = rows.flatMap(({ id }) => [
    { id, role: "assistant", content: [{ type: "tool-call", id }] },
    { role: "tool", content: [{ type: "tool-result", id }] },
  ])
  let calls = 0
  const dispose = await plugin.setup({
    options: { shellFirst: false, recall: false },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
      get: async () => ({ data: { id, model: a } }),
      context: async () => ({ data: rows }),
    },
    permission: { hook: async () => ({ dispose() {} }) },
    shell: { hook: async () => ({ dispose() {} }) },
    model: {
      list: async () => {
        if (++calls === 1) throw Error("unavailable")
        return {
          data: [
            { ...a, limit: { input: 500000, context: 628000 } },
            { ...b, limit: { context: 200000 } },
          ],
        }
      },
    },
    event: { subscribe: async function* () {} },
  })
  const run = async (model, hook = "context") => {
    const e = { sessionID: id, model, system: [], messages }
    await hooks[hook](e)
    return e.messages.filter((m) => m.role === "user").map((m) => m.content[0].text)
  }
  try {
    const unknown = "[OCM prev input=100000]"
    expect(await run(a)).toEqual([unknown, unknown, unknown])
    const expected = ["[OCM prev 20% 100000/500000]", "[OCM prev 50% 100000/200000]", unknown]
    expect(await run(b, "compaction")).toEqual(expected)
    for (const model of [a, b, a]) expect(await run(model)).toEqual(expected)
    expect(calls).toBe(2)
    const meter = JSON.parse(readFileSync(join(state, "opencode", "context", id, "meter.json"), "utf8"))
    expect(meter.utilization).toBeNull()
  } finally {
    await dispose()
  }
})

test("default shell-first registration is disposable and disabled options stay inactive", async () => {
  const hooks = {},
    disposeTransform = mock(() => {})
  const ctx = {
    options: { recall: false },
    tool: { transform: mock(async () => ({ dispose: disposeTransform })) },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
      get: async ({ sessionID }) => ({ id: sessionID, parentID: "ses_root" }),
      context: async () => [],
    },
    permission: {
      hook: async (name, fn) => {
        hooks[name] = fn
        return { dispose() {} }
      },
    },
    shell: { hook: mock(() => {}) },
    model: { list: async () => [] },
    event: { subscribe: async function* () {} },
  }
  const id = "ses_options",
    event = () => ({ sessionID: id, system: [], messages: [] })
  const dispose = await plugin.setup(ctx)
  try {
    const e = event()
    await hooks.context(e)
    expect(e.system[0].text).toContain("Use native read")
    expect(e.system[0].text).not.toContain("ocm-recall")
    expect(ctx.shell.hook).not.toHaveBeenCalled()
    const access = {
      sessionID: id,
      action: "external_directory",
      resources: [join(state, "opencode/context/ses_peer/archive/blocks")],
      effect: "ask",
    }
    await hooks.evaluate(access)
    expect(access.effect).toBe("ask")
  } finally {
    await dispose()
  }
  expect(disposeTransform).toHaveBeenCalledTimes(1)
  const off = await plugin.setup({ ...ctx, options: { recall: false, shellFirst: false, subagents: false } })
  try {
    const e = event()
    await hooks.context(e)
    expect(e.system).toEqual([])
  } finally {
    await off()
  }
  await plugin.setup({ ...ctx, options: { enabled: false } })
  expect(ctx.tool.transform).toHaveBeenCalledTimes(1)
})
