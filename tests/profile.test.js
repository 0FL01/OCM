import { test, expect } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { plan } from "../scripts/profile.js"

const input = `{
  // keep this comment
  "plugins": ["other-plugin"],
  "model": "acme/test",
  "compaction": { "buffer": "20%", "keep": { "tokens": 777 } },
  "experimental": { "subagent_depth": 3 },
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }],
}`

test("profile changes only requested keys and supports an existing plugin with options", () => {
  const source = JSON.parse(readFileSync(new URL("../config/shell-first.jsonc", import.meta.url), "utf8"))
    .plugins[0]
  const plugin = { package: source, options: { recall: false } }
  const { text } = plan(input.replace('"other-plugin"', JSON.stringify(plugin)))
  const config = Bun.JSONC.parse(text)
  expect(text).toContain("// keep this comment")
  expect(config.model).toBe("acme/test")
  expect(config.plugins[0]).toEqual(plugin)
  expect(config.plugins).not.toContain(source)
  expect(config.permissions).toEqual(Bun.JSONC.parse(input).permissions)
  expect(config.experimental.subagent_depth).toBe(3)
  expect(config.compaction).toEqual({ auto: true, background: false, keep: { tokens: 0 }, buffer: "20%" })
  expect(plan(text)).toEqual({ text, changes: [] })
  for (const value of ['{"plugins": ["github:0FL01/OCM#other"]}', '{"plugins": null}', "[]", "{bad"])
    expect(() => plan(value)).toThrow()
})

test("preview writes nothing; apply backs up once and refuses ambiguous or symlinked configs", () => {
  const root = mkdtempSync(join(tmpdir(), "ocm-profile-")),
    dir = join(root, "opencode")
  const file = join(dir, "opencode.jsonc"),
    other = join(dir, "opencode.json")
  const run = (...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/profile.js", import.meta.url)), ...args], {
      env: {
        ...process.env,
        OPENCODE_CONFIG_DIR: "",
        XDG_CONFIG_HOME: root,
        XDG_STATE_HOME: join(root, "state"),
      },
      encoding: "utf8",
    })
  try {
    mkdirSync(dir)
    writeFileSync(file, input)
    const preview = run()
    expect(preview.status).toBe(0)
    expect(preview.stdout).not.toContain("acme/test")
    expect(readFileSync(file, "utf8")).toBe(input)
    expect(run("--apply").status).toBe(0)
    expect(run("--apply").status).toBe(0)
    const backupDir = join(root, "state/opencode/ocm-backups")
    const backups = readdirSync(backupDir).filter((p) => p.endsWith(".bak"))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(backupDir, backups[0]), "utf8")).toBe(input)
    expect(Bun.JSONC.parse(readFileSync(file, "utf8")).plugins[0]).toBe("other-plugin")
    symlinkSync(file, other)
    expect(run("--apply").status).toBe(1)
    rmSync(file)
    expect(run("--apply").status).toBe(1)
    rmSync(other)
    expect(run("--apply").status).toBe(0)
    expect(Bun.JSONC.parse(readFileSync(file, "utf8")).compaction.keep.tokens).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
