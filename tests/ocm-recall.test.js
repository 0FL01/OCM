import { test, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const helper = fileURLToPath(new URL("../bin/ocm-recall", import.meta.url))
const fixture = (fn) => {
  const base = mkdtempSync(join(tmpdir(), "ocm-recall-"))
  try {
    const data = join(base, "data"),
      state = join(base, "state")
    const root = join(state, "opencode", "context")
    mkdirSync(join(data, "opencode"), { recursive: true })
    mkdirSync(root, { recursive: true })
    const dbPath = join(data, "opencode", "opencode.db"),
      db = new Database(dbPath)
    db.exec(
      "CREATE TABLE session_v2(id TEXT PRIMARY KEY, project_id TEXT, workspace_id TEXT, directory TEXT, title TEXT, parent_id TEXT, time_updated INTEGER, revert TEXT)",
    )
    const insert = db.prepare("INSERT INTO session_v2 VALUES(?,?,?,?,?,?,?,?)")
    const add = (id, project = "p", workspace = null, directory = "/repo", extra = {}) => {
      insert.run(
        id,
        project,
        workspace,
        directory,
        id,
        extra.parent ?? null,
        extra.updated ?? 1,
        extra.revert ?? null,
      )
      if (extra.empty === "missing") return
      const dir = join(root, id, "archive")
      mkdirSync(join(dir, "blocks"), { recursive: true })
      writeFileSync(
        join(dir, "index.jsonl"),
        extra.empty ? "" : JSON.stringify({ id: "msg_fixture", file: "blocks/msg_fixture.txt" }) + "\n",
      )
      if (!extra.empty) writeFileSync(join(dir, "blocks", "msg_fixture.txt"), "HISTORICAL_WITNESS\n")
    }
    const run = (sid, ...args) =>
      spawnSync(helper, args, {
        encoding: "utf8",
        env: { ...process.env, XDG_DATA_HOME: data, XDG_STATE_HOME: state, OPENCODE_SESSION_ID: sid },
      })
    const list = (sid) => {
      const r = run(sid, "list")
      expect(r.status).toBe(0)
      return r.stdout.split("\n").filter(Boolean).map(JSON.parse)
    }
    try {
      fn({ root, db, dbPath, add, run, list })
    } finally {
      db.close()
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

test("project recall discovers prior roots and subagents, never another project or workspace", () =>
  fixture(({ root, add, list, run, dbPath }) => {
    add("ses_current")
    add("ses_old", "p", null, "/repo", { updated: 10 })
    add("ses_child", "p", null, "/repo/worktree", { parent: "ses_old", updated: 20 })
    add("ses_other", "other", null, "/other")
    add("ses_workspace", "p", "wrk_other", "/repo")
    add("ses_empty", "p", null, "/repo", { empty: true })
    add("ses_missing", "p", null, "/repo", { empty: "missing" })
    add("ses_revert", "p", null, "/repo", { revert: "{}" })
    const before = readFileSync(dbPath)
    const rows = list("ses_current")
    expect(rows.map((r) => r.sessionID)).toEqual(["ses_child", "ses_old"])
    expect(rows.every((r) => r.blocks === 1)).toBe(true)
    expect(rows[0].parentID).toBe("ses_old")
    expect(run("ses_current", "paths").stdout.trim().split("\n")).toEqual(rows.map((r) => r.path))
    expect(rows[1].path).toBe(join(root, "ses_old", "archive", "blocks"))
    expect(readFileSync(dbPath).equals(before)).toBe(true)
  }))

test("global sessions require exact directory and explicit workspaces remain isolated", () =>
  fixture(({ add, list }) => {
    add("ses_current", "global", null, "/a")
    add("ses_same", "global", null, "/a")
    add("ses_subdir", "global", null, "/a/b")
    add("ses_other", "global", null, "/b")
    add("ses_wrk", "global", "wrk_1", "/a")
    add("ses_w1", "p", "wrk_1", "/repo")
    add("ses_w1_peer", "p", "wrk_1", "/repo/child")
    add("ses_w2", "p", "wrk_2", "/repo")
    add("ses_local", "p", null, "/repo")
    expect(list("ses_current").map((r) => r.sessionID)).toEqual(["ses_same"])
    expect(list("ses_w1").map((r) => r.sessionID)).toEqual(["ses_w1_peer"])
  }))

test("automatic permission is limited to exact published block boundaries", () =>
  fixture(({ root, add, run }) => {
    add("ses_current")
    add("ses_old")
    add("ses_peer")
    add("ses_other", "other")
    const dir = join(root, "ses_old", "archive", "blocks")
    const peer = join(root, "ses_peer", "archive", "blocks")
    const allowed = (...p) => run("ses_current", "_allow-blocks", ...p).status === 0
    expect(allowed(dir, peer + "/*")).toBe(true)
    for (const p of [
      "*",
      root + "/*",
      join(root, "ses_old", "*"),
      join(root, "ses_old", "archive", "*"),
      join(root, "ses_old", "memory.json"),
      join(root, "ses_old", "archive", ".primary.json"),
      join(root, "ses_other", "archive", "blocks", "*"),
      dir + "/../*",
      dir + "/**",
    ])
      expect(allowed(dir, p)).toBe(false)
  }))

test("missing sessions, empty archives and symlinked directories fail closed", () =>
  fixture(({ root, add, list, run }) => {
    add("ses_current")
    add("ses_old")
    add("ses_link")
    add("ses_index_link")
    const d = join(root, "ses_link", "archive", "blocks")
    rmSync(d, { recursive: true })
    symlinkSync(join(root, "ses_old", "archive", "blocks"), d)
    const index = join(root, "ses_index_link", "archive", "index.jsonl")
    rmSync(index)
    symlinkSync(join(root, "ses_old", "archive", "index.jsonl"), index)
    expect(list("ses_current").map((r) => r.sessionID)).toEqual(["ses_old"])
    expect(run("ses_current", "_allow-blocks", d + "/*").status).toBe(1)
    expect(run("ses_nonexistent", "list").status).toBe(1)
    expect(run("../invalid", "list").status).toBe(1)
  }))
