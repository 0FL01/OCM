#!/usr/bin/env node
// Optional CLI only. The server plugin never reads or writes OpenCode config.
import { applyEdits, modify, parse } from "jsonc-parser"
import { lstatSync, realpathSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

const profile = JSON.parse(readFileSync(new URL("../config/shell-first.jsonc", import.meta.url), "utf8"))
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
function read(text) {
  const errors = []
  const value = parse(text, errors, { allowTrailingComma: true })
  if (errors.length || !object(value)) throw new Error("Expected a JSONC object. No changes written.")
  return value
}

export function plan(text) {
  const current = read(text)
  const changes = []
  const set = (path, value) => {
    text = applyEdits(
      text,
      modify(text, path, value, {
        formattingOptions: { tabSize: 2, insertSpaces: true, eol: text.includes("\r\n") ? "\r\n" : "\n" },
      }),
    )
    changes.push(`${path.join(".")} = ${JSON.stringify(value)}`)
  }
  const plugins = current.plugins === undefined ? [] : current.plugins
  if (!Array.isArray(plugins)) throw new Error("Expected plugins to be an array")
  const sources = plugins.map((p) => (typeof p === "string" ? p : p?.package))
  const existing = sources.filter((s) => /^(?:github:|.*github\.com[/:])0fl01\/ocm(?:\.git)?(?:#|$)/i.test(s))
  if (existing.length > 1 || existing.some((s) => s !== profile.plugins[0]))
    throw new Error(`Another OCM source is configured. Update it to ${profile.plugins[0]} first.`)
  if (current.plugins === undefined) set(["plugins"], profile.plugins)
  else for (const id of profile.plugins) if (!sources.includes(id)) set(["plugins", -1], id)

  const merge = (actual, wanted, path) => {
    if (actual === wanted) return
    if (!object(wanted) || actual === undefined) return set(path, wanted)
    if (!object(actual)) throw new Error(`Expected an object at ${path.join(".")}`)
    for (const [k, v] of Object.entries(wanted)) merge(actual[k], v, [...path, k])
  }
  for (const [k, v] of Object.entries(profile)) {
    if (k !== "plugins" && !(k === "$schema" && current.$schema)) merge(current[k], v, [k])
  }
  read(text)
  return { text, changes }
}

function run() {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Usage: ocm-profile [--apply]")
  const dir =
    process.env.OPENCODE_CONFIG_DIR ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  const files = ["opencode.json", "opencode.jsonc"]
    .map((name) => join(dir, name))
    .filter((file) => lstatSync(file, { throwIfNoEntry: false }))
  if (files.length > 1)
    throw new Error("Both opencode.json and opencode.jsonc exist. Merge the profile manually.")
  const file = files[0] ?? join(dir, "opencode.jsonc")
  if (files.length && !lstatSync(file).isFile())
    throw new Error("Refusing to replace a symlink or special file")
  const original = files.length ? readFileSync(file, "utf8") : "{}\n"
  const { text, changes } = plan(original)
  console.log(file)
  if (!changes.length) return console.log("Profile already configured.")
  console.log(changes.join("\n"))
  if (!args.length) return console.log("Preview only. Pass --apply to write.")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const write = (target, data) => writeFileSync(target, data, { flag: "wx", mode: 0o600 })
  if (!files.length) return write(file, text)
  // Config may contain private values. Keep its backup out of dotfile repositories.
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  const backups = join(state, "opencode", "ocm-backups")
  mkdirSync(backups, { recursive: true, mode: 0o700 })
  const backup = join(backups, `${basename(file)}.${randomUUID()}.bak`)
  const tmp = `${file}.${randomUUID()}.tmp`
  write(backup, original)
  console.log(`Backup: ${backup}`)
  try {
    write(tmp, text)
    if (readFileSync(file, "utf8") !== original) throw new Error("Configuration changed during setup")
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}
const entry = process.argv[1]
if (
  import.meta.main ??
  (entry &&
    lstatSync(entry, { throwIfNoEntry: false }) &&
    realpathSync(entry) === fileURLToPath(import.meta.url))
) {
  try {
    run()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
