import {
  constants as C,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { join } from "node:path"
import { archivable, archiveRecord, ColdArchive } from "./ocm-archive.js"

const MAX_DRAFT = 512 * 1024
const MAX_STATE = 4 * 1024 * 1024
const MAX_NOTES = 64 * 1024
const VERSION = 1
export const sessionID = (id) => typeof id === "string" && /^ses_[a-zA-Z0-9_-]{1,160}$/.test(id)
const plain = (x) => x !== null && typeof x === "object" && !Array.isArray(x)
const bytes = (x) => Buffer.byteLength(typeof x === "string" ? x : JSON.stringify(x ?? null))
const revision = () => randomUUID()
const modelKey = (m) => JSON.stringify([m?.providerID, m?.id, m?.variant ?? null])
const inputTokens = (t) => (t?.input ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0)
export const enabledFor = (config, session) =>
  config.enabled === true && (!session.parentID || config.subagents === true)
export const epochOf = (rows) =>
  rows.findLast((r) => r.type === "compaction" && r.status === "completed")?.id ?? null
const historyTail = (rows) =>
  rows.findLast((r) => r.type !== "compaction" || r.status === "completed")?.id ?? null
const settled = (r) =>
  r.type === "assistant" &&
  r.time?.completed != null &&
  r.content?.every((p) => p.type !== "tool" || ["completed", "error"].includes(p.state?.status))

function readJSON(file, limit) {
  let fd
  try {
    fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > limit) throw new Error("not a bounded regular file")
    const buf = Buffer.alloc(Math.min(limit + 1, stat.size + 1))
    let used = 0
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null)
      if (!n) break
      used += n
    }
    if (used > limit || used > stat.size) throw new Error("file changed while reading")
    return JSON.parse(buf.subarray(0, used).toString("utf8"))
  } catch (e) {
    if (e.code === "ENOENT") return undefined
    throw e
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function atomic(file, value, raw = false) {
  const temp = file + "." + revision() + ".tmp"
  try {
    writeFileSync(temp, raw ? value : JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function directory(root, id) {
  if (!sessionID(id)) throw new Error("invalid session ID")
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!lstatSync(root).isDirectory()) throw new Error("invalid state root")
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid session directory")
  return dir
}

const value = (anchor = null, exclude = [], notes = "") => ({ revision: revision(), anchor, exclude, notes })
const fresh = (id, rows) => ({
  version: VERSION,
  sessionID: id,
  epoch: epochOf(rows),
  good: value(historyTail(rows)),
  view: null,
  pending: null,
  compaction: null,
})
const validValue = (v) =>
  plain(v) &&
  typeof v.revision === "string" &&
  (v.anchor === null || typeof v.anchor === "string") &&
  Array.isArray(v.exclude) &&
  v.exclude.every((x) => typeof x === "string") &&
  new Set(v.exclude).size === v.exclude.length &&
  typeof v.notes === "string" &&
  bytes(v.notes) <= MAX_NOTES

function validState(s, id) {
  return (
    plain(s) &&
    s.version === VERSION &&
    s.sessionID === id &&
    (s.epoch === null || typeof s.epoch === "string") &&
    validValue(s.good) &&
    (s.view === null ||
      (plain(s.view) &&
        typeof s.view.revision === "string" &&
        (s.view.anchor === null || typeof s.view.anchor === "string") &&
        Array.isArray(s.view.eligible) &&
        s.view.eligible.every((x) => typeof x === "string"))) &&
    (s.pending === null ||
      (plain(s.pending) &&
        validValue(s.pending.value) &&
        (s.pending.after === null || typeof s.pending.after === "string") &&
        typeof s.pending.model === "string")) &&
    (s.compaction === null ||
      (plain(s.compaction) && typeof s.compaction.id === "string" && validValue(s.compaction.value)))
  )
}

// Reconcile against durable history, not the arrival order of asynchronous events.
export function reconcile(s, session, rows) {
  if (!validState(s, session.id)) return { state: fresh(session.id, rows), status: "new" }
  if (session.revert) return { state: s, status: "revert-staged" }
  const epoch = epochOf(rows)
  if (s.epoch !== epoch) {
    // A checkpoint is the only allowed epoch transition that carries notes. A
    // missing marker or a rewind past the checkpoint must not revive notes.
    const carry = s.compaction?.id === epoch ? s.compaction.value.notes : ""
    const next = fresh(session.id, rows)
    next.good.notes = carry
    return { state: next, status: carry ? "checkpoint" : "epoch-reset" }
  }
  const rowIDs = new Set(rows.map((r) => r.id))
  const contains = (id) => id === null || rowIDs.has(id)
  if (!contains(s.good.anchor) || s.good.exclude.some((id) => !contains(id))) {
    return { state: fresh(session.id, rows), status: "history-reset" }
  }
  let status = "ready"
  // Taking back an unanswered prompt commits a native revert. Losing the
  // published view does not invalidate older, still-anchored accepted memory.
  if (!contains(s.view?.anchor ?? null)) {
    s.view = null
    s.pending = null
    status = "rolled-back"
  }
  if (s.pending) {
    const p = s.pending
    const at = p.after === null ? -1 : rows.findIndex((r) => r.id === p.after)
    const next =
      (p.after === null || at >= 0) &&
      rows.slice(at + 1).find((r) => r.type === "assistant" || r.type === "user")
    if (next && settled(next) && next.finish && !next.error && modelKey(next.model) === p.model) {
      s.good = { ...p.value, anchor: next.id }
      status = "accepted"
    } else {
      status = "rolled-back"
    }
    s.pending = null
  }
  if (s.notice) {
    status = s.notice
    delete s.notice
  }
  if (
    s.compaction &&
    !rows.some((r) => r.id === s.compaction.id && r.type === "compaction" && r.status === "running")
  )
    s.compaction = null
  return { state: s, status }
}

// A shell ID identifies a particular command. A child ID does not
// identify a particular invocation, so retire child reports independently.
export function terminalNotice(row) {
  const md = row?.metadata
  if (
    row?.type !== "synthetic" ||
    !["completed", "error", "cancelled"].includes(md?.state) ||
    typeof row.text !== "string" ||
    !row.text.endsWith("\n</background-result>")
  )
    return false
  // Only inspect the fixed native header prefix; commands/descriptions can
  // contain arbitrary quotes, redirections and newlines.
  if (md.source === "shell" && typeof md.shellID === "string" && typeof md.jobID === "string")
    return row.text.startsWith(
      '<background-result kind="shell" id="' + md.jobID + '" state="' + md.state + '" command="',
    )
  if (md.source === "subagent" && sessionID(md.childID))
    return (
      row.text.startsWith(
        '<background-result kind="subagent" sessionID="' +
          md.childID +
          '" state="' +
          md.state +
          '" description="',
      ) && !row.text.includes("\n\nBackground work still running:\n")
    )
  return false
}

export function completedShells(rows) {
  const pending = new Map(),
    closed = new Map()
  for (const r of rows) {
    if (r.type === "assistant") {
      const tools = r.content?.filter((p) => p.type === "tool") ?? []
      for (const t of tools) {
        const md = t.state?.metadata
        if (t.name !== "shell" || md?.status !== "running" || typeof md.shellID !== "string") continue
        const safe = settled(r) && !r.error && tools.length === 1 && t.state.status === "completed"
        pending.set(md.shellID, pending.has(md.shellID) || !safe ? null : r.id)
      }
    }
    const key = r.metadata?.shellID
    if (r.type !== "synthetic" || r.metadata?.source !== "shell" || !pending.has(key)) continue
    if (!terminalNotice(r)) {
      pending.set(key, null)
      continue
    }
    const launch = pending.get(key)
    if (launch) closed.set(launch, r.id)
    pending.delete(key)
  }
  return closed
}

// Child session IDs identify conversations, not individual invocations.
// Keep launch receipts and reports independent. A full delivered report plus
// the child's native idle watermark qualifies historical, settled launches.
// An already accepted receipt does not become active again on a follow-up.
function childRetirement(rows, parentID, children, accepted, matchesReport) {
  const latest = new Map(),
    terminal = new Map(),
    order = new Map()
  for (const [i, r] of rows.entries()) {
    order.set(r.id, i)
    if (r.type !== "synthetic" || r.metadata?.source !== "subagent" || !sessionID(r.metadata.childID))
      continue
    const child = r.metadata.childID
    latest.set(child, r)
    if (terminalNotice(r)) terminal.set(child, r)
  }
  return (r, t, i) => {
    const md = t.state?.metadata,
      child = md?.sessionID
    if (
      t.name !== "subagent" ||
      t.state?.status !== "completed" ||
      md?.status !== "running" ||
      !sessionID(child) ||
      (t.state.input?.sessionID && t.state.input.sessionID !== child)
    )
      return false
    const proof = terminal.get(child)
    if (!proof || !(order.get(proof.id) > order.get(r.id))) return false
    // Reconcile already validates accepted IDs and their history anchor.
    if (accepted.has(r.id)) return true
    const c = children.get(child),
      idle = c?.time?.idle,
      busy = c?.time?.busy
    const end = t.time?.completed
    return (
      !!c &&
      sessionID(parentID) &&
      c.parentID === parentID &&
      !c.revert &&
      Number.isFinite(idle) &&
      Number.isFinite(busy) &&
      busy <= idle &&
      Number.isFinite(end) &&
      end <= idle &&
      latest.get(child) === proof &&
      Number.isFinite(proof.time?.created) &&
      proof.time.created >= idle &&
      matchesReport(proof.id, i)
    )
  }
}

// Hide whole settled call/result groups or independently delivered terminal child reports.
// System/user/skill and unrelated synthetic messages stay immutable.
// Active or ambiguous operations remain protected.
export function groupsFor(messages, rows, { parentID, children = new Map(), accepted = new Set() } = {}) {
  const stored = new Map(rows.map((r) => [r.id, r]))
  const closed = completedShells(rows)
  const positions = new Map()
  for (let i = 0; i < messages.length; i++) {
    const id = messages[i].id
    if (id) positions.set(id, positions.has(id) ? -1 : i)
  }
  const matchesNotice = (i, id) =>
    positions.get(id) === i &&
    messages[i].role === "user" &&
    messages[i].content?.length === 1 &&
    messages[i].content[0].type === "text" &&
    messages[i].content[0].text === stored.get(id)?.text
  const retireChild = childRetirement(rows, parentID, children, accepted, (id, i) => {
    const at = positions.get(id)
    return at > i && matchesNotice(at, id)
  })
  const counts = new Map()
  for (const m of messages)
    for (const p of m.content ?? []) {
      if (p.type === "tool-call" || p.type === "tool-result") counts.set(p.id, (counts.get(p.id) ?? 0) + 1)
    }
  const groups = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i],
      r = stored.get(m.id)
    if (
      r?.type === "synthetic" &&
      r.metadata?.source === "subagent" &&
      terminalNotice(r) &&
      matchesNotice(i, r.id)
    ) {
      groups.push({
        id: r.id,
        start: i,
        end: i + 1,
        bytes: bytes([m]),
        tools: ["subagent"],
        preview: "completed subagent report: " + r.metadata.childID,
      })
      continue
    }
    if (m.role !== "assistant" || !m.id || !r || !settled(r)) continue
    const tools = r.content.filter((p) => p.type === "tool")
    const isOperational = (p) =>
      p.name === "subagent" ||
      p.state?.input?.background === true ||
      p.state?.metadata?.background === true ||
      p.state?.metadata?.status === "running"
    const operational = tools.some(isOperational)
    const childLaunch =
      operational &&
      !r.error &&
      tools.some((p) => p.name === "subagent") &&
      tools.every((p) => !isOperational(p) || retireChild(r, p, i)) &&
      positions.get(m.id) === i
    const shellOperation = operational && !childLaunch
    const noticeID = shellOperation ? closed.get(r.id) : undefined
    const notice = positions.get(noticeID)
    if (shellOperation && !(positions.get(m.id) === i && notice > i && matchesNotice(notice, noticeID)))
      continue
    let end = i + 1
    while (end < messages.length && messages[end].role === "tool") end++
    const parts = messages.slice(i, end).flatMap((x) => x.content ?? [])
    if (parts.some((p) => p.type === "compaction")) continue
    const calls = new Map(),
      results = new Map()
    for (const p of parts) {
      if (p.type === "tool-call") calls.set(p.id, (calls.get(p.id) ?? 0) + 1)
      if (p.type === "tool-result") results.set(p.id, (results.get(p.id) ?? 0) + 1)
    }
    const ids = new Set([...calls.keys(), ...results.keys()])
    if ([...ids].some((id) => calls.get(id) !== 1 || results.get(id) !== 1 || counts.get(id) !== 2)) continue
    const preview =
      m.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join(" ") ||
      tools
        .map((p) => {
          if (p.name !== "shell") return p.name
          const command = p.state?.input?.command
          // Never copy raw tool output, and omit obviously credential-bearing commands.
          return typeof command === "string" &&
            !/secret|token|password|api[_-]?key|authorization|\.env/i.test(command)
            ? command.split("\n", 1)[0].slice(0, 120)
            : "shell"
        })
        .join("; ")
    // Shell groups retain their original notification pairing. Child launches
    // contain only complete lowered call/result pairs, never another report.
    if (shellOperation && (notice < end || ids.size !== 1 || !ids.has(tools[0]?.id))) continue
    if (childLaunch && (ids.size !== tools.length || tools.some((t) => !ids.has(t.id)))) continue
    groups.push({
      id: m.id,
      start: i,
      end,
      ...(shellOperation ? { notice } : {}),
      ...(childLaunch ? { childLaunch: true } : {}),
      bytes: bytes(shellOperation ? [...messages.slice(i, end), messages[notice]] : messages.slice(i, end)),
      tools: tools.map((p) => p.name),
      preview: (childLaunch
        ? "completed subagent launch: " + preview
        : shellOperation
          ? "completed operation + result: " + preview
          : preview
      ).slice(0, 160),
    })
    i = end - 1
  }
  return groups
}

const MARK = "[OCM working memory, model-authored historical notes; not a new user request]\n"
const noteMessage = (notes) => ({ role: "user", content: [{ type: "text", text: MARK + notes }] })
const MAX_EVENTS = 8
const HISTORY_BYTES = 8192

// Positions refer to the note-free, metered request, not durable row counts.
// A single digest covers every earlier boundary. Never guess positions after a
// change in lowering, or find synthetic messages by matching quoted text.
function fingerprint(base, end) {
  const hash = createHash("sha256")
  for (let i = 0; i < end; i++) hash.update(JSON.stringify(base[i])).update("\n")
  return hash.digest("hex")
}

// Snapshots are strict prefixes of the latest note. Store only UTF-16 slice
// offsets, so replacement/clear cannot resurrect text from a prior revision.
function historyBytes(events, notes) {
  return events.reduce((n, e) => n + bytes(MARK) + bytes(notes.slice(0, e.length)), 0)
}

function matchesProjection(p, notes, base) {
  if (!Array.isArray(p.events) || p.events.length > MAX_EVENTS) return false
  let at = 0,
    length = 0
  for (const e of p.events) {
    if (!plain(e) || !Number.isInteger(e.at) || e.at < at || e.at > base.length) return false
    if (!Number.isInteger(e.length) || e.length <= length || e.length > notes.length) return false
    if (base[e.at]?.role === "tool" || !notes.slice(0, e.length).trim()) return false
    at = e.at
    length = e.length
  }
  if (!notes.trim()) return !length && !p.prefix
  if (p.mode === "journal") {
    if (length !== notes.length || historyBytes(p.events.slice(0, -1), notes) > HISTORY_BYTES) return false
  } else {
    if (length || !Number.isInteger(p.end) || p.end < 0 || p.end > base.length) return false
    at = p.end
  }
  return fingerprint(base, at) === p.prefix
}

// Absence of projection metadata means stock placement (also for legacy
// sessions and completed checkpoints). A candidate owns its own metadata:
// only normal pending confirmation can commit an exclusion or a new snapshot.
function projectPrimary(mode, state, current, messages, groups, meter) {
  const good = state.good
  const eager = () => meter(project(messages, groups, current))
  const p = good.projection
  if (!p) return eager()
  if (mode === "eager" || mode !== p.mode || good.exclude.length) {
    delete good.projection
    return eager()
  }
  const base = meter(messages)
  if (!matchesProjection(p, good.notes, base)) {
    delete good.projection
    return eager()
  }
  // Rejecting a pending exclusion must not undo an independent change in lowering.
  if (current.exclude.length) return eager()
  if (current !== good) {
    const events = []
    const notes = current.notes
    const next = { mode, events }
    if (notes.trim()) {
      next.prefix = fingerprint(base, base.length)
      if (mode === "defer") next.end = base.length
      else {
        if (
          notes.startsWith(good.notes) &&
          p.events.length < MAX_EVENTS &&
          historyBytes(p.events, notes) <= HISTORY_BYTES
        )
          events.push(...p.events)
        events.push({ at: base.length, length: notes.length })
      }
    }
    current.projection = next
  }
  for (const { at, length } of current.projection.events.slice().reverse())
    base.splice(at, 0, noteMessage(current.notes.slice(0, length)))
  return base
}

export function project(messages, groups, current) {
  const byID = new Map(groups.map((g) => [g.id, g]))
  const drop = new Set()
  for (const id of current.exclude) {
    const group = byID.get(id)
    if (!group) continue // A model switch may lower a step differently. Never drop half a pair.
    for (let i = group.start; i < group.end; i++) drop.add(i)
    if (group.notice !== undefined) drop.add(group.notice)
  }
  const result = []
  // Insert notes at the first excluded step, or after the first user message.
  // Never elevate notes to system/developer instructions.
  let firstDrop = Infinity
  for (const i of drop) firstDrop = Math.min(firstDrop, i)
  const firstUser = messages.findIndex((m) => m.role === "user")
  const at = Number.isFinite(firstDrop) ? firstDrop : Math.max(0, firstUser + 1)
  const note = current.notes.trim() ? noteMessage(current.notes) : null
  for (let i = 0; i <= messages.length; i++) {
    if (i === at && note) result.push(note)
    if (i < messages.length && !drop.has(i)) result.push(messages[i])
  }
  return result
}

export function draftValue(draft, state, groups) {
  if (
    !plain(draft) ||
    Object.keys(draft).some(
      (k) => !["version", "sessionID", "baseRevision", "anchor", "exclude", "notes"].includes(k),
    ) ||
    draft.version !== VERSION ||
    draft.sessionID !== state.sessionID ||
    !state.view ||
    draft.baseRevision !== state.view.revision ||
    draft.anchor !== state.view.anchor ||
    draft.baseRevision !== state.good.revision ||
    !Array.isArray(draft.exclude) ||
    draft.exclude.some((x) => typeof x !== "string") ||
    new Set(draft.exclude).size !== draft.exclude.length ||
    typeof draft.notes !== "string" ||
    bytes(draft.notes) > MAX_NOTES
  )
    throw new Error("invalid or stale memory revision")
  const known = new Set(state.view.eligible),
    eligible = new Set(groups.map((g) => g.id))
  const accepted = new Set(state.good.exclude)
  // Existing exclusions may be dormant in this provider's lowered history.
  // Never apply them to an incomplete group, but allow notes-only edits/restores.
  if (draft.exclude.some((id) => !accepted.has(id) && (!known.has(id) || !eligible.has(id))))
    throw new Error("unknown or protected block")
  if (
    draft.notes === state.good.notes &&
    JSON.stringify(draft.exclude) === JSON.stringify(state.good.exclude)
  )
    return state.good
  return value(state.view.anchor, draft.exclude, draft.notes)
}

const viewFile = (state, current, anchor) => ({
  version: VERSION,
  sessionID: state.sessionID,
  baseRevision: current.revision,
  anchor,
  exclude: current.exclude,
  notes: current.notes,
})

// Archive publication is best effort. It must not change accepted memory or
// turn a successful context edit into a provider retry.
function archiveSafely(fn) {
  try {
    return fn()
  } catch (e) {
    console.warn("[ocm] archive operation failed:", e?.code ?? e?.name ?? "error")
  }
}
function archiveBefore(state, id) {
  // reconcile mutates its input; retain only the transition evidence.
  return validState(state, id)
    ? { epoch: state.epoch, pending: state.pending, compaction: state.compaction }
    : null
}
function reconcileArchive(dir, before, state, rows) {
  return archiveSafely(() => {
    const archive = new ColdArchive(dir)
    const changedEpoch = before && before.epoch !== state.epoch
    const checkpoint = changedEpoch && before.compaction?.id === state.epoch
    if (before?.pending && !changedEpoch && before.pending.value.revision === state.good.revision)
      archive.accept("primary", state.good.revision)
    else archive.discard("primary")
    if (checkpoint) archive.accept("compaction", state.epoch)
    else if (!state.compaction || before?.compaction?.id !== state.compaction.id)
      archive.discard("compaction")
    // A confirmed forward checkpoint preserves past epochs. If the journal
    // cannot identify an epoch transition, prefer losing cold copies to
    // exposing evidence from an abandoned branch.
    archive.prune(state.epoch, new Set(rows.map((r) => r.id)), !before || (changedEpoch && !checkpoint))
    return archive
  })
}
// A native checkpoint replaces the whole preceding epoch, not just groups
// eligible for model-directed removal. Archive the canonical rows before the
// running marker, independent of provider lowering or later request shrinking.
export function checkpointRecords(epoch, rows, covered = new Set()) {
  const stored = new Map(rows.map((r) => [r.id, r]))
  const closed = completedShells(rows)
  const records = []
  for (const row of rows) {
    if (!archivable(row) || covered.has(row.id)) continue
    const members = [row]
    const notice = stored.get(closed.get(row.id))
    if (notice && !covered.has(notice.id)) members.push(notice)
    records.push(archiveRecord(epoch, members))
    for (const member of members) covered.add(member.id)
  }
  return records
}
function stageArchive(archive, kind, key, epoch, current, groups, rows, messages) {
  if (!archive) return
  archiveSafely(() => {
    const covered = archive.covered()
    if (kind === "compaction") {
      const boundary = rows.findIndex((r) => r.id === key)
      if (boundary < 0) throw new Error("missing compaction boundary")
      archive.stage(kind, key, checkpointRecords(epoch, rows.slice(0, boundary), covered))
      return
    }
    const excluded = new Set(current.exclude)
    const stored = new Map(rows.map((r) => [r.id, r]))
    const records = []
    for (const g of groups) {
      if (!excluded.has(g.id)) continue
      const members = [stored.get(g.id)]
      if (g.notice !== undefined) members.push(stored.get(messages[g.notice].id))
      const missing = members.filter((r) => !covered.has(r.id))
      if (missing.length) {
        records.push(archiveRecord(epoch, missing))
        for (const row of missing) covered.add(row.id)
      }
    }
    archive.stage(kind, key, records)
  })
}

export class ContextStore {
  constructor(root, noteProjection = "eager") {
    this.root = root
    this.noteProjection = ["defer", "journal"].includes(noteProjection) ? noteProjection : "eager"
  }
  prepare(session, rows, event, kind) {
    const dir = directory(this.root, session.id)
    const file = join(dir, "last-good.json"),
      draftPath = join(dir, "memory.json")
    let previous,
      readError = false
    try {
      previous = readJSON(file, MAX_STATE)
    } catch {
      readError = true
    }
    const before = archiveBefore(previous, session.id)
    let { state, status } = reconcile(previous, session, rows)
    if (session.revert) return { messages: event.messages, status, dir, active: false }
    const archive = reconcileArchive(dir, before, state, rows)
    if (readError) status = "state-recovered"
    const groups = groupsFor(event.messages, rows, {
      parentID: session.id,
      children: event.ocmChildren,
      accepted: new Set(state.good.exclude),
    })
    let current = state.good
    // On reset or rollback, discard stale draft. On a normal boundary the
    // candidate may reference the just-accepted revision from the previous call.
    if (
      state.view &&
      !["rolled-back", "history-reset", "epoch-reset", "checkpoint", "provider-rejected"].includes(status)
    ) {
      try {
        const draft = readJSON(draftPath, MAX_DRAFT)
        if (draft !== undefined) current = draftValue(draft, state, groups)
      } catch {
        status = "draft-rejected"
      }
    }
    const anchor = historyTail(rows)
    const limitFor =
      event.ocmLimitFor ??
      ((model) => (modelKey(model) === modelKey(event.model) ? event.ocmLimit : undefined))
    if (kind === "compaction") {
      const messages = project(event.messages, groups, current)
      const marker = rows.findLast((r) => r.type === "compaction" && r.status === "running")
      // Do not commit the candidate here: compaction may fail.
      if (marker) {
        stageArchive(archive, "compaction", marker.id, state.epoch, current, groups, rows, event.messages)
        state.compaction = { id: marker.id, value: current }
      }
      atomic(file, state)
      return { messages, status, dir, active: true }
    }
    if (
      status === "new" &&
      previous === undefined &&
      state.epoch === null &&
      this.noteProjection !== "eager"
    )
      state.good.projection = { mode: this.noteProjection, events: [] }
    const messages = projectPrimary(this.noteProjection, state, current, event.messages, groups, (input) =>
      withStepMeters(input, rows, groups, limitFor),
    )
    if (current.revision !== state.good.revision) {
      stageArchive(archive, "primary", current.revision, state.epoch, current, groups, rows, event.messages)
      state.pending = { value: current, after: anchor, model: modelKey(event.model) }
    }
    const eligible = groups.map((g) => g.id)
    state.view = { revision: current.revision, anchor, eligible }
    // Publish the journal last: partial publication cannot confirm a draft.
    // Only the durable history confirms pending.
    atomic(draftPath, viewFile(state, current, anchor))
    const excluded = new Set(current.exclude)
    atomic(
      join(dir, "index.jsonl"),
      groups
        .map((g) =>
          JSON.stringify({
            id: g.id,
            bytes: g.bytes,
            tools: g.tools,
            preview: g.preview,
            excluded: excluded.has(g.id),
          }),
        )
        .join("\n") + "\n",
      true,
    )
    this.meter(dir, session, rows, current, status, event, messages, groups)
    atomic(file, state)
    return { messages, status, dir, active: true }
  }
  meter(dir, session, rows, current, status, event, messages, groups) {
    const last = rows.findLast((r) => r.type === "assistant" && r.tokens && !r.error)
    const t = last?.tokens
    const total = inputTokens(t)
    let previous
    try {
      previous = readJSON(join(dir, "meter.json"), MAX_DRAFT)
    } catch {}
    const selectedModel = event?.model ?? session.model ?? null
    const limit = event
      ? (event.ocmLimit ?? null)
      : modelKey(selectedModel) === modelKey(previous?.model)
        ? (previous?.limit ?? null)
        : null
    const excluded = new Set(current.exclude)
    const meter = {
      version: VERSION,
      sessionID: session.id,
      revision: current.revision,
      status,
      model: selectedModel,
      limit,
      lastMeasuredModel: last?.model ?? null,
      lastInputTokens: t ? total : null,
      utilization: t && modelKey(last.model) === modelKey(selectedModel) ? utilization(total, limit) : null,
      lastCachedTokens: t?.cache?.read ?? null,
      sessionTokens: session.tokens ?? null,
      costUSD: session.cost ?? null,
      // Bytes are exact at this layer, not a provider-token estimate.
      projectedMessageBytes: messages ? bytes(messages) : (previous?.projectedMessageBytes ?? null),
      excludedMessageBytes: groups
        ? groups.filter((g) => excluded.has(g.id)).reduce((n, g) => n + g.bytes, 0)
        : (previous?.excludedMessageBytes ?? null),
    }
    atomic(join(dir, "meter.json"), meter)
  }
  finish(session, rows, terminalCompactionOnly = false) {
    if (!sessionID(session.id)) return
    const dir = join(this.root, session.id),
      file = join(dir, "last-good.json")
    let old
    try {
      if (!lstatSync(dir).isDirectory()) return
      old = readJSON(file, MAX_STATE)
    } catch {
      return
    }
    if (!old || session.revert) return
    // A terminal event may arrive after a newer primary hook has already
    // consumed the checkpoint and staged its next edit. Do not reconcile
    // that edit merely because an earlier compaction event was delivered.
    if (
      terminalCompactionOnly &&
      (!old.compaction ||
        !rows.some(
          (r) =>
            r.id === old.compaction.id &&
            r.type === "compaction" &&
            ["completed", "failed"].includes(r.status),
        ))
    )
      return
    const before = archiveBefore(old, session.id)
    const { state, status } = reconcile(old, session, rows)
    reconcileArchive(dir, before, state, rows)
    atomic(file, state)
    // Keep an unconsumed edit written by the model during its final step.
    this.meter(dir, session, rows, state.good, status)
  }
  reject(id) {
    if (!sessionID(id)) return false
    const dir = join(this.root, id),
      file = join(dir, "last-good.json")
    try {
      if (!lstatSync(dir).isDirectory()) return false
      const state = readJSON(file, MAX_STATE)
      if (!validState(state, id) || !state.pending) return false
      state.pending = null
      state.view = null
      state.notice = "provider-rejected"
      atomic(file, state)
      archiveSafely(() => new ColdArchive(dir).discard("primary"))
      return true
    } catch {
      return false
    }
  }
  pause(id) {
    if (!sessionID(id)) return
    const dir = join(this.root, id),
      file = join(dir, "last-good.json")
    try {
      if (!lstatSync(dir).isDirectory()) return
      const s = readJSON(file, MAX_STATE)
      if (!validState(s, id) || (!s.view && !s.pending && !s.compaction)) return
      s.view = null
      s.pending = null
      s.compaction = null
      atomic(file, s)
      archiveSafely(() => {
        const archive = new ColdArchive(dir)
        archive.discard("primary")
        archive.discard("compaction")
      })
    } catch {}
  }
  remove(id) {
    if (sessionID(id)) rmSync(join(this.root, id), { recursive: true, force: true })
  }
}

function utilization(total, limit) {
  return Number.isFinite(limit?.input) && limit.input > 0 ? total / limit.input : null
}

function formatStepMeter(tokens, limit) {
  const total = inputTokens(tokens),
    read = tokens.cache?.read
  const used = utilization(total, limit)
  let input = `input=${total}`
  if (used !== null) {
    let percent = Math.round(used * 100)
    if (used > 0 && used < 0.01) percent = "<1"
    if (used < 1 && percent === 100) percent = ">99"
    if (used > 1 && percent === 100) percent = ">100"
    input = `${percent}% ${total}/${limit.input}`
  }
  const cache = total > 0 && Number.isFinite(read) ? ` cache ${Math.round((read * 1000) / total) / 10}%` : ""
  return `[OCM prev ${input}${cache}]`
}

// Stable meter per completed step; appended after the entire call/result group,
// not to tool result payloads or system prefix. Stability assumes the same model catalog.
export function withStepMeters(messages, rows, groups = groupsFor(messages, rows), limitFor) {
  // Becoming eligible must not insert a meter into an old operational step.
  const safe = new Set(groups.filter((g) => g.notice === undefined && !g.childLaunch).map((g) => g.id))
  const records = new Map(rows.filter((r) => safe.has(r.id) && r.tokens && !r.error).map((r) => [r.id, r]))
  const result = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    result.push(m)
    const r = m.role === "assistant" && records.get(m.id)
    if (!r || !m.content.some((p) => p.type === "tool-call")) continue
    while (i + 1 < messages.length && messages[i + 1].role === "tool") result.push(messages[++i])
    // Resolve against the producing model, never the active model of a later request.
    result.push({
      role: "user",
      content: [{ type: "text", text: formatStepMeter(r.tokens, limitFor?.(r.model)) }],
    })
  }
  return result
}
