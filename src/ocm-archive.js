import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"

const safeID = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,200}$/.test(id)
const filename = (id) => {
  if (!safeID(id)) throw new Error("invalid archive ID")
  return id + ".txt"
}
const ensureDir = (path) => {
  mkdirSync(path, { mode: 0o700, recursive: true })
  if (!lstatSync(path).isDirectory()) throw new Error("invalid archive directory")
}
function read(path) {
  try {
    if (!lstatSync(path).isFile()) throw new Error("invalid archive file")
    return readFileSync(path, "utf8")
  } catch (e) {
    if (e.code === "ENOENT") return undefined
    throw e
  }
}
function atomic(path, text) {
  const temp = path + "." + randomUUID() + ".tmp"
  try {
    writeFileSync(temp, text, { mode: 0o600, flag: "wx" })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

// Best effort, not a credential scanner or a new security boundary. Do not
// copy provider-native payloads, reasoning, attachments, or obvious secrets.
const credential =
  /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:authorization["\']?\s*[:=]\s*["\']?(?:bearer|basic)\s+\S+|(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|secret[_-]?access[_-]?key|password|passwd)\s*["']?\s*[:=]\s*["']?[^\s"',}]{3,})|\b(?:ghp_|github_pat_|sk-proj-|AKIA)[a-zA-Z0-9_-]{12,}/i
const sensitiveInput =
  /(?:^|[\/\s"'=])(?:secrets?\.env|\.env(?:\.[\w-]+)?|credentials\.json|auth\.json|id_(?:rsa|ed25519)|\.ssh)(?=$|[\/\s"',;])|\b(?:printenv|kubectl\s+get\s+secrets?|kubectl\s+describe\s+secrets?)\b/i
const omitted = "[omitted: potentially sensitive data; original message in OpenCode]"
const visible = (text) => (typeof text === "string" ? (credential.test(text) ? omitted : text) : "")
const encode = (value) => JSON.stringify(value ?? null, null, 2)
const toolText = (part) => {
  const state = part.state ?? {}
  const input = encode(state.input)
  const hidden = credential.test(input) || sensitiveInput.test(input)
  const result = Array.isArray(state.content)
    ? state.content.map((p) => (p.type === "text" ? visible(p.text) : "[non-text result omitted]")).join("\n")
    : typeof state.output === "string"
      ? visible(state.output)
      : ""
  const error = visible(typeof state.error === "string" ? state.error : state.error?.message)
  return [
    "[Tool: " + visible(part.name) + " / " + visible(state.status) + "]",
    "[Input]",
    hidden ? omitted : input,
    "[Result]",
    hidden ? omitted : result,
    ...(error ? ["[Error]", hidden ? omitted : error] : []),
  ].join("\n")
}

// Archiving is a historical copy, not pruning eligibility. Never export
// system instructions, operational bookkeeping or opaque provider windows.
export const archivable = (row) =>
  ["assistant", "synthetic", "user", "skill", "shell"].includes(row?.type) ||
  (row?.type === "compaction" && row.status === "completed")

// One canonical row, optionally grouped with its matched terminal shell notice.
export function archiveRecord(epoch, rows) {
  if (!rows.length || rows.some((r) => !safeID(r.id) || !archivable(r)) || (epoch !== null && !safeID(epoch)))
    throw new Error("invalid archive group")
  const id = rows[0].id
  const tools = []
  const text = rows
    .map((row) => {
      const body = ["Message: " + row.id, "Type: " + row.type]
      if (["synthetic", "user", "skill", "compaction"].includes(row.type)) {
        const t = row.type === "compaction" ? (row.summary ?? "") : (row.text ?? "")
        const label = {
          synthetic: "Terminal report",
          user: "User text",
          skill: "Historical skill",
          compaction: "Previous checkpoint",
        }[row.type]
        body.push("[" + label + "]", sensitiveInput.test(t) ? omitted : visible(t))
      }
      if (row.type === "shell") {
        const command = row.command ?? ""
        const hidden = credential.test(command) || sensitiveInput.test(command)
        body.push(
          "[Shell: " + visible(row.status) + "]",
          "[Input]",
          hidden ? omitted : visible(command),
          "[Result]",
          hidden ? omitted : visible(row.output?.output),
        )
      }
      for (const part of row.content ?? []) {
        if (part.type === "text") body.push("[Assistant text]", visible(part.text))
        if (part.type === "tool") {
          tools.push(part.name)
          body.push(toolText(part))
        }
      }
      if (row.error?.message) body.push("[Assistant error]", visible(row.error.message))
      return body.join("\n")
    })
    .join("\n\n")
  const content = "OCM archive v1\nEpoch: " + (epoch ?? "initial") + "\n\n" + text + "\n"
  return {
    entry: {
      id,
      epoch,
      messageIDs: rows.map((r) => r.id),
      tools: [...new Set(tools)],
      bytes: Buffer.byteLength(content),
      file: "blocks/" + filename(id),
    },
    content,
  }
}

export class ColdArchive {
  constructor(sessionDir) {
    this.dir = join(sessionDir, "archive")
    this.blocks = join(this.dir, "blocks")
    this.index = join(this.dir, "index.jsonl")
    ensureDir(this.dir)
    ensureDir(this.blocks)
    this.entries = new Map()
    const old = read(this.index)
    for (const line of (old ?? "").split("\n").filter(Boolean)) {
      const entry = JSON.parse(line)
      if (
        !safeID(entry.id) ||
        entry.file !== "blocks/" + filename(entry.id) ||
        (entry.epoch !== null && !safeID(entry.epoch)) ||
        !Array.isArray(entry.messageIDs) ||
        !entry.messageIDs.length ||
        entry.messageIDs[0] !== entry.id ||
        entry.messageIDs.some((id) => !safeID(id)) ||
        this.entries.has(entry.id)
      )
        throw new Error("invalid archive index")
      this.entries.set(entry.id, entry)
    }
    if (old === undefined) this.save()
  }
  save() {
    atomic(this.index, [...this.entries.values()].map((e) => JSON.stringify(e) + "\n").join(""))
  }
  has(id) {
    return this.entries.has(id)
  }
  covered() {
    return new Set([...this.entries.values()].flatMap((e) => e.messageIDs))
  }
  publish(records) {
    let changed = false
    for (const { entry, content } of records) {
      if (this.has(entry.id)) continue
      atomic(join(this.blocks, filename(entry.id)), content)
      this.entries.set(entry.id, entry)
      changed = true
    }
    if (changed) this.save()
  }
  verify(records) {
    for (const { entry, content } of records) {
      if (
        JSON.stringify(this.entries.get(entry.id)) !== JSON.stringify(entry) ||
        read(join(this.blocks, filename(entry.id))) !== content
      )
        throw new Error("archive verification failed")
    }
  }
  // Two private staging slots follow the existing OCM primary and checkpoint
  // journals. Never expose an unaccepted draft through archive/blocks.
  slot(kind) {
    if (kind !== "primary" && kind !== "compaction") throw new Error("invalid archive slot")
    return join(this.dir, "." + kind + ".json")
  }
  stage(kind, key, records) {
    const missing = records.filter((r) => !this.has(r.entry.id))
    if (missing.length) atomic(this.slot(kind), JSON.stringify({ key, records: missing }))
    else this.discard(kind)
  }
  accept(kind, key) {
    const raw = read(this.slot(kind))
    if (raw !== undefined) {
      const staged = JSON.parse(raw)
      if (staged.key === key) this.publish(staged.records)
    }
    this.discard(kind)
  }
  discard(kind) {
    rmSync(this.slot(kind), { force: true })
  }
  // The native context API exposes only the latest epoch. Validate only
  // entries from that epoch; an unrecognized epoch rewind may clear the archive.
  prune(epoch, rowIDs, reset = false) {
    let changed = false
    for (const [id, entry] of this.entries) {
      if (!reset && (entry.epoch !== epoch || entry.messageIDs.every((id) => rowIDs.has(id)))) continue
      rmSync(join(this.blocks, filename(id)), { force: true })
      this.entries.delete(id)
      changed = true
    }
    if (changed) this.save()
  }
}
