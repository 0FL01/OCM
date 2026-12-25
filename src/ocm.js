import {
  constants as C,
  closeSync,
  copyFileSync,
  fstatSync,
  lstatSync,
  linkSync,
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

// Resource fuses for a single JSON parse, not a pruning threshold. Leave room
// for a second revision and a checkpoint. Only explicit edits grow the journal.
const MiB = 1024 * 1024
const MAX_DRAFT = 64 * MiB
const MAX_STATE = 3 * MAX_DRAFT + MiB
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
const retryPlaceholder = (r) =>
  r?.type === "assistant" &&
  r.retry?.attempt > 0 &&
  r.time?.completed == null &&
  !r.finish &&
  !r.error &&
  r.content?.length === 0
const historyTail = (rows) =>
  rows.findLast((r) => r.type !== "compaction" || r.status === "completed")?.id ?? null
const settled = (r) =>
  r.type === "assistant" &&
  r.time?.completed != null &&
  r.content?.every((p) => p.type !== "tool" || ["completed", "error"].includes(p.state?.status))

function problem(code, size) {
  return Object.assign(new Error(code), { code, size })
}
function readText(file, limit) {
  let fd
  try {
    fd = openSync(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw problem("not-regular")
    if (stat.size > limit) throw problem("too-large", stat.size)
    const buf = Buffer.alloc(Math.min(limit + 1, stat.size + 1))
    let used = 0
    while (used < buf.length) {
      const n = readSync(fd, buf, used, buf.length - used, null)
      if (!n) break
      used += n
    }
    if (used !== stat.size) throw problem("changed-during-read")
    return buf.subarray(0, used).toString("utf8")
  } catch (e) {
    if (e.code === "ENOENT") return undefined
    throw e
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function readJSON(file, limit) {
  const text = readText(file, limit)
  return text === undefined ? undefined : JSON.parse(text)
}

function encode(value, limit) {
  const text = JSON.stringify(value) + "\n"
  if (bytes(text) > limit) throw problem("too-large", bytes(text))
  return text
}

export function atomic(file, value, raw = false, beforePublish) {
  const temp = file + "." + revision() + ".tmp"
  try {
    writeFileSync(temp, raw ? value : encode(value, MAX_STATE), { mode: 0o600, flag: "wx" })
    beforePublish?.()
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
  typeof v.notes === "string"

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
        (s.view.index === undefined ||
          (plain(s.view.index) &&
            Number.isSafeInteger(s.view.index.bytes) &&
            s.view.index.bytes >= 0 &&
            typeof s.view.index.digest === "string")) &&
        Array.isArray(s.view.eligible) &&
        s.view.eligible.every((x) => typeof x === "string"))) &&
    (s.pending === null ||
      (plain(s.pending) &&
        validValue(s.pending.value) &&
        (s.pending.after === null || typeof s.pending.after === "string") &&
        typeof s.pending.model === "string")) &&
    (s.background === undefined ||
      (plain(s.background) && typeof s.background.keepID === "string" && typeof s.background.revision === "string")) &&
    (s.compaction === null ||
      (plain(s.compaction) && typeof s.compaction.id === "string" && validValue(s.compaction.value)))
  )
}

// Reconcile against durable history, not the arrival order of asynchronous events.
export function reconcile(s, session, rows, retryModel) {
  if (!validState(s, session.id)) return { state: fresh(session.id, rows), status: "new" }
  if (session.revert) return { state: s, status: "revert-staged" }
  const epoch = epochOf(rows)
  if (s.epoch !== epoch) {
    // A checkpoint is the only allowed epoch transition that carries notes. A
    // missing marker or a rewind past the checkpoint must not revive notes.
    const carry = s.compaction?.id === epoch ? s.compaction.value.notes : ""
    const next = fresh(session.id, rows)
    next.good.notes = carry
    return { state: next, status: s.compaction?.id === epoch ? "checkpoint" : "epoch-reset" }
  }
  const rowIDs = new Set(rows.map((r) => r.id))
  const contains = (id) => id === null || rowIDs.has(id)
  if (!contains(s.good.anchor) || s.good.exclude.some((id) => !contains(id))) {
    // A committed rewind invalidates notes from the abandoned branch, not
    // unrelated exclusions still anchored in this epoch. groupsFor rechecks them.
    const next = fresh(session.id, rows)
    next.good.exclude = s.good.exclude.filter(contains)
    return { state: next, status: "history-reset" }
  }
  if (s.background && !contains(s.background.keepID)) delete s.background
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
    // A native pre-output retry reuses an empty assistant with a retry
    // marker. A crash, a different model, or a later user turn is not proof.
    if (
      retryModel &&
      retryPlaceholder(next) &&
      modelKey(next.model) === p.model &&
      modelKey(retryModel) === p.model &&
      rows.findLast((r) => r.type === "assistant" || r.type === "user") === next &&
      p.value.exclude.every(contains)
    )
      return { state: s, status: "retrying" }
    if (
      next &&
      settled(next) &&
      next.finish &&
      next.finish !== "error" &&
      !next.error &&
      modelKey(next.model) === p.model &&
      p.value.exclude.every(contains)
    ) {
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

export function completedShells(rows, blocked) {
  // Count across the entire history before matching. A second launch or
  // delivery, even after an apparently complete cycle, invalidates the first.
  const launches = new Map(),
    notices = new Map(),
    order = new Map()
  for (const [i, r] of rows.entries()) {
    order.set(r.id, order.has(r.id) ? -1 : i)
    if (r.type === "assistant") {
      for (const t of r.content ?? []) {
        const key = t.state?.metadata?.shellID
        if (t.type === "tool" && key !== undefined) launches.set(key, launches.has(key) ? null : i)
      }
    }
    const key = r.metadata?.shellID
    if (key !== undefined) notices.set(key, notices.has(key) ? null : r)
  }
  const closed = new Map()
  const validID = (id) => typeof id === "string" && id.length > 0 && !/\s/.test(id)
  for (const i of new Set(launches.values())) {
    if (i === null) continue
    const r = rows[i]
    if (!validID(r.id) || order.get(r.id) !== i || r.error || !settled(r)) continue
    const matched = []
    const complete = r.content.every((t) => {
      if (t.type !== "tool") return true
      if (t.name !== "shell" || t.state.status !== "completed") return false
      const { metadata: md, input } = t.state
      if (
        !plain(input) ||
        (md !== undefined && !plain(md)) ||
        (input.background !== undefined && typeof input.background !== "boolean") ||
        (md?.background !== undefined && typeof md.background !== "boolean")
      )
        return false
      const key = md?.shellID
      if (md?.status !== "running")
        return (
          key === undefined &&
          (md?.status === undefined || md.status === "completed") &&
          !input.background &&
          !md?.background
        )
      // A foreground timeout also returns running metadata, without background: true.
      const n = notices.get(key)
      if (validID(key)) {
        if (n === null || launches.get(key) === null) blocked?.set(r.id, "ambiguous-shell")
        else if (!n) blocked?.set(r.id, "missing-shell-notice")
      }
      if (
        !validID(key) ||
        launches.get(key) !== i ||
        !validID(n?.id) ||
        !(order.get(n.id) > i) ||
        n.metadata.source !== "shell" ||
        !terminalNotice(n) ||
        !validID(n.metadata.jobID)
      )
        return false
      matched.push(n.id)
      return true
    })
    if (!complete || !matched.length) continue
    matched.sort((a, b) => order.get(a) - order.get(b))
    closed.set(r.id, matched)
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

// A shell receipt and its deliveries are one block, but not one contiguous range.
export function groupIndices(g) {
  const indices = []
  for (let i = g.start; i < g.end; i++) indices.push(i)
  return g.notices ? indices.concat(g.notices) : indices
}

// Hide whole settled call/result groups or independently delivered terminal child reports.
// System/user/skill and unrelated synthetic messages stay immutable.
// Active or ambiguous operations remain protected.
export function groupsFor(
  messages,
  rows,
  { parentID, children = new Map(), accepted = new Set(), blocked } = {},
) {
  const stored = new Map()
  for (const r of rows) stored.set(r.id, stored.has(r.id) ? null : r)
  const shellReasons = blocked && new Map()
  const closed = completedShells(rows, shellReasons)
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
    if (m.role !== "assistant" || !m.id || r?.type !== "assistant") continue
    if (!settled(r)) {
      blocked?.set(i, "unsettled")
      continue
    }
    const tools = r.content.filter((p) => p.type === "tool")
    const isOperational = (p) =>
      p.name === "subagent" ||
      p.state.input?.background === true ||
      p.state.metadata?.background === true ||
      p.state.metadata?.status === "running" ||
      p.state.metadata?.shellID !== undefined ||
      (p.name === "shell" &&
        p.state.metadata?.status !== undefined &&
        p.state.metadata.status !== "completed")
    const operational = tools.some(isOperational)
    if (operational && (positions.get(m.id) !== i || r.error)) {
      blocked?.set(i, r.error ? "failed-operation" : "duplicate-message")
      continue
    }
    const childLaunch = tools.some((p) => p.name === "subagent")
    const shellOperation = operational && !childLaunch
    if (
      (childLaunch && tools.some((p) => p.name !== "subagent" && isOperational(p))) ||
      (shellOperation && tools.some((p) => p.name !== "shell"))
    ) {
      blocked?.set(i, "unsupported-operation")
      continue
    }
    if (childLaunch && tools.some((p) => p.name === "subagent" && !retireChild(r, p, i))) {
      blocked?.set(i, "unverified-child")
      continue
    }
    let end = i + 1
    while (end < messages.length && messages[end].role === "tool") end++
    let notices
    if (shellOperation) {
      const ids = closed.get(r.id)
      if (!ids) {
        blocked?.set(i, shellReasons.get(r.id) ?? "unverified-shell-notice")
        continue
      }
      notices = ids.map((id) => positions.get(id))
      if (!notices.every((at, j) => at >= end && matchesNotice(at, ids[j]))) {
        blocked?.set(i, "invalid-shell-delivery")
        continue
      }
      notices.sort((a, b) => a - b)
    }
    const step = messages.slice(i, end)
    const parts = step.flatMap((x) => x.content ?? [])
    if (parts.some((p) => p.type === "compaction")) continue
    const calls = new Map(),
      results = new Map()
    for (const p of parts) {
      if (p.type === "tool-call") calls.set(p.id, (calls.get(p.id) ?? 0) + 1)
      if (p.type === "tool-result") results.set(p.id, (results.get(p.id) ?? 0) + 1)
    }
    const ids = new Set([...calls.keys(), ...results.keys()])
    // Native shells are local: calls belong to the assistant, results to the
    // following tool messages. Counts alone would also accept swapped roles.
    const validShellPairs =
      !shellOperation ||
      (new Set(tools.map((t) => t.id)).size === tools.length &&
        tools.every((t) => typeof t.id === "string" && t.id.trim()) &&
        m.content?.every(
          (p) =>
            p.type !== "tool-result" && (p.type !== "tool-call" || (p.name === "shell" && plain(p.input))),
        ) &&
        step
          .slice(1)
          .every(
            (x) =>
              x.content?.length &&
              x.content.every((p) => p.type === "tool-result" && p.name === "shell" && plain(p.result)),
          ))
    if (
      !validShellPairs ||
      [...ids].some((id) => calls.get(id) !== 1 || results.get(id) !== 1 || counts.get(id) !== 2) ||
      (operational && (ids.size !== tools.length || tools.some((t) => !ids.has(t.id))))
    ) {
      blocked?.set(i, "incomplete-pairs")
      continue
    }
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
    const members = { start: i, end, ...(shellOperation ? { notices } : {}) }
    groups.push({
      id: m.id,
      ...members,
      ...(childLaunch ? { childLaunch: true } : {}),
      bytes: bytes(groupIndices(members).map((j) => messages[j])),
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
const CONTINUATION =
  "[OCM working memory continuation, model-authored historical notes; not a new user request]\n"
const noteMessage = (notes, continuation = false) => ({
  role: "user",
  content: [{ type: "text", text: (continuation ? CONTINUATION : MARK) + notes }],
})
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

// A boundary belongs to the original assistant (including all its tool results)
// or user message, not an offset in the filtered request. Hiding or restoring
// even the boundary itself must not move notes relative to surviving messages.
const MAX_FRAGMENTS = 128
function anchoredNotes(good, current, messages, publish) {
  const { notes } = current
  if (!notes.trim()) return []
  const previous = good.projection?.mode === "anchored" ? good.projection.events : undefined
  const changed = notes !== good.notes
  // Keep the placement of unedited legacy and checkpoint notes until the first write.
  if (!changed && !previous) return
  // An exclusion-only edit under a different lowering must not commit the
  // temporary full-note fallback as a permanent loss of the original anchors.
  if (publish && !changed) current.projection = good.projection
  const ends = new Map()
  let tail
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === "tool") continue
    while (messages[i + 1]?.role === "tool") i++
    tail = m.id
    if (tail) ends.set(tail, ends.has(tail) ? -1 : i + 1)
  }
  const events = []
  let length = 0,
    at = 0
  if (Array.isArray(previous) && previous.length <= MAX_FRAGMENTS && notes.startsWith(good.notes)) {
    for (const e of previous) {
      const end = ends.get(e?.after)
      if (!(end > at) || !Number.isInteger(e.length) || e.length <= length || e.length > good.notes.length)
        break
      events.push({ after: e.after, length: e.length })
      at = end
      length = e.length
    }
  }
  if (length !== good.notes.length) {
    if (!changed) return // Missing/ambiguous boundary: use one full note for this lowering.
    events.length = 0
  }
  if (changed) {
    if (ends.get(tail) !== messages.length) return
    // Bound private metadata without rewriting the oldest part of the prefix.
    if (events.length === MAX_FRAGMENTS || events.at(-1)?.after === tail) events.pop()
    events.push({ after: tail, length: notes.length })
  }
  if (!events.length) return
  if (publish && changed) current.projection = { mode: "anchored", events }
  return events.map((e, i) => ({
    at: ends.get(e.after),
    message: noteMessage(notes.slice(events[i - 1]?.length ?? 0, e.length), i > 0),
  }))
}

// Absence of projection metadata means stock placement (also for legacy
// sessions and completed checkpoints). A candidate owns its own metadata:
// only normal pending confirmation can commit an exclusion or a new snapshot.
function projectRequest(kind, mode, good, current, messages, groups, meter) {
  const primary = kind === "primary"
  if (mode === "anchored") {
    const insertions = anchoredNotes(good, current, messages, primary && current !== good)
    return meter(project(messages, groups, current, insertions))
  }
  const eager = () => meter(project(messages, groups, current))
  const p = good.projection
  if (!p) return eager()
  const base = mode !== "eager" && mode === p.mode && !good.exclude.length ? meter(messages) : undefined
  if (!base || !matchesProjection(p, good.notes, base)) {
    // A summary may cover only a prefix or use a different model's lowering.
    if (primary) delete good.projection
    return eager()
  }
  // Rejecting a pending exclusion must not undo an independent change in lowering.
  if (current.exclude.length) return eager()
  if (!primary) {
    // Never summarize superseded journal snapshots. Keep the latest at its
    // original boundary; deferred or newly edited notes have no visible slot.
    const at = current === good ? p.events.at(-1)?.at : undefined
    if (current.notes.trim()) base.splice(at ?? base.length, 0, noteMessage(current.notes))
    return base
  }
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

export function project(messages, groups, current, insertions) {
  const byID = new Map(groups.map((g) => [g.id, g]))
  const drop = new Set()
  for (const id of current.exclude) {
    const group = byID.get(id)
    if (!group) continue // A model switch may lower a step differently. Never drop half a pair.
    for (const i of groupIndices(group)) drop.add(i)
  }
  const result = []
  // Legacy placement if there is no anchored layout.
  // Never elevate notes to system/developer instructions.
  let firstDrop = Infinity
  for (const i of drop) firstDrop = Math.min(firstDrop, i)
  const firstUser = messages.findIndex((m) => m.role === "user")
  const at = Number.isFinite(firstDrop) ? firstDrop : Math.max(0, firstUser + 1)
  const notes = insertions ?? (current.notes.trim() ? [{ at, message: noteMessage(current.notes) }] : [])
  let next = 0
  for (let i = 0; i <= messages.length; i++) {
    if (notes[next]?.at === i) result.push(notes[next++].message)
    if (i < messages.length && !drop.has(i)) result.push(messages[i])
  }
  return result
}

const digest = (text) => createHash("sha256").update(text).digest("hex")

// The index already contains every eligible ID. Bind it to this exact published
// view rather than copying all IDs into every journal, even on idle and retry.
// A missing/stale index can prevent a new exclusion, never a restore or notes edit.
function knownIDs(view, dir) {
  if (!view.index) return new Set(view.eligible) // legacy v1
  const text = readText(join(dir, "index.jsonl"), view.index.bytes)
  if (!text || digest(text) !== view.index.digest) throw problem("index-changed")
  const ids = new Set()
  for (const line of text.split("\n")) if (line) ids.add(JSON.parse(line).id)
  return ids
}

export function draftValue(draft, state, groups, dir) {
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
    typeof draft.notes !== "string"
  )
    throw problem("invalid-or-stale")
  if (
    draft.notes === state.good.notes &&
    draft.exclude.length === state.good.exclude.length &&
    draft.exclude.every((id, i) => id === state.good.exclude[i])
  )
    return state.good
  const accepted = new Set(state.good.exclude)
  // Existing exclusions may be dormant in this provider's lowered history.
  // Never apply them to an incomplete group, but allow notes-only edits/restores.
  const additions = draft.exclude.filter((id) => !accepted.has(id))
  if (additions.length) {
    const known = knownIDs(state.view, dir),
      eligible = new Set(groups.map((g) => g.id))
    if (additions.some((id) => !known.has(id) || !eligible.has(id))) throw problem("unknown-or-protected")
    // Reserve room for later note edits even at the resource fuse.
    if (bytes(draft.exclude) > MAX_DRAFT - 8 * MiB) throw problem("exclusion-capacity")
  }
  // Includes actual escaping. Leave slack for native anchor changes, not for IDs.
  if (bytes(draft) > MAX_DRAFT - 4096) throw problem("draft-capacity")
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
    const confirmedRevision = checkpoint ? before.compaction.value.revision : state.good.revision
    if (before?.pending && before.pending.value.revision === confirmedRevision)
      archive.accept("primary", confirmedRevision)
    else archive.discard("primary")
    if (checkpoint) archive.accept("compaction", before.compaction.keepID ?? state.epoch)
    else if (!state.background && (!state.compaction || before?.compaction?.id !== state.compaction.id))
      archive.discard("compaction")
    // Unknown epochs and missing journals are quarantined before opening the
    // archive. Only prune rows demonstrably removed from a known branch.
    if (before && !changedEpoch) archive.prune(state.epoch, new Set(rows.map((r) => r.id)))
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
    for (const id of closed.get(row.id) ?? []) if (!covered.has(id)) members.push(stored.get(id))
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
      for (const at of g.notices ?? []) members.push(stored.get(messages[at].id))
      const missing = members.filter((r) => !covered.has(r.id))
      if (missing.length) {
        records.push(archiveRecord(epoch, missing))
        for (const row of missing) covered.add(row.id)
      }
    }
    archive.stage(kind, key, records)
  })
}

// Compare two views of the SAME native history to isolate the edit from new
// tool output. This is a local JSON prefix, not a provider cache prediction.
function editMetrics(good, current, previous, messages) {
  const before = Buffer.from(JSON.stringify(previous))
  const after = Buffer.from(JSON.stringify(messages))
  let commonPrefixBytes = 0
  while (commonPrefixBytes < before.length && before[commonPrefixBytes] === after[commonPrefixBytes])
    commonPrefixBytes++
  const old = new Set(good.exclude)
  const added = current.exclude.filter((id) => !old.has(id)).length
  return {
    notesChanged: good.notes !== current.notes,
    addedExclusions: added,
    restoredExclusions: old.size + added - current.exclude.length,
    beforeBytes: before.length,
    afterBytes: after.length,
    commonPrefixBytes,
  }
}

// Track native messages by identity, not text: a tool may quote an OCM marker.
// Count each individual JSON message once, including noncontiguous notices.
function measureProjection(raw, rows, groups, blocked, messages, excluded) {
  const native = new Map(raw.map((m, i) => [m, i]))
  const reasons = new Map([
    ["user", "user"],
    ["skill", "skill"],
    ["compaction", "checkpoint"],
    ["synthetic", "synthetic"],
    ["assistant", "unsettledOrUnsupported"],
  ])
  const stored = new Map(rows.map((r) => [r.id, reasons.get(r.type)]))
  const owner = new Map()
  const counts = {
    removableMessageBytes: 0,
    protectedMessageBytes: 0,
    protectedByReason: {},
    ocmMessageBytes: 0,
    dormantExclusions: excluded.size,
  }
  for (const g of groups) {
    if (excluded.has(g.id)) counts.dormantExclusions--
    else for (const i of groupIndices(g)) owner.set(i, g)
  }
  let offset = 1,
    reason
  for (const m of messages) {
    const size = bytes(m)
    const i = native.get(m)
    const g = owner.get(i)
    if (m.role !== "tool") reason = blocked.get(i) ?? stored.get(m.id)
    if (i === undefined) counts.ocmMessageBytes += size
    else if (g) {
      if (i === g.start) g.prefixBytes = offset
      counts.removableMessageBytes += size
    } else {
      const key = blocked.get(i) ?? reason ?? "other"
      counts.protectedByReason[key] = (counts.protectedByReason[key] ?? 0) + size
      counts.protectedMessageBytes += size
    }
    offset += size + 1
  }
  return { counts, bytes: messages.length ? offset : 2 }
}

// Keep failed drafts and abandoned epochs outside the searchable archive. A
// link snapshots the old inode before atomic replacement, never its target.
function preserve(dir, name) {
  const file = join(dir, name)
  const saved = name + ".recovery-" + revision()
  try {
    if (!lstatSync(file).isFile()) return
    try {
      linkSync(file, join(dir, saved))
    } catch (e) {
      if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EMLINK"].includes(e.code)) throw e
      copyFileSync(file, join(dir, saved), C.COPYFILE_EXCL)
    }
    return saved
  } catch (e) {
    if (e.code !== "ENOENT") throw e
  }
}
function isolateArchive(dir) {
  const saved = "archive.recovery-" + revision()
  try {
    renameSync(join(dir, "archive"), join(dir, saved))
    return saved
  } catch (e) {
    if (e.code !== "ENOENT") throw e
  }
}
function reason(e) {
  return e instanceof SyntaxError ? "invalid-json" : (e.code ?? "io-error")
}
function bestEffort(fn) {
  try {
    return fn()
  } catch (e) {
    console.warn("[ocm] auxiliary write failed:", reason(e))
  }
}

// Only the confirmed snapshot is a fallback. memory.json may contain an edit
// that never reached the provider. Do not repair temporary I/O errors by writing
// an empty journal over them, or by interpreting absence as a history rewind.
function loadJournal(dir, id) {
  let failure
  try {
    const state = readJSON(join(dir, "last-good.json"), MAX_STATE)
    if (validState(state, id)) return { state }
    if (state !== undefined) failure = "invalid-journal"
  } catch (e) {
    failure = reason(e)
  }
  const transient = failure && !["invalid-journal", "invalid-json"].includes(failure)
  let backup, archive
  try {
    // Never unpublish years of valid prior epochs on a transient read failure.
    if (!transient) archive = isolateArchive(dir)
    backup = readJSON(join(dir, "accepted.json"), MAX_STATE)
    if (
      backup !== undefined &&
      (!validState(backup, id) || backup.pending || backup.view || backup.compaction)
    )
      return { readOnly: true, failure: "invalid-backup" }
    if (transient) return { state: backup, readOnly: true, failure }
    if (failure) preserve(dir, "last-good.json")
    return { state: backup, failure: failure ?? (backup || archive ? "missing-journal" : undefined), archive }
  } catch (e) {
    return { state: validState(backup, id) ? backup : undefined, readOnly: true, failure: reason(e) }
  }
}

const confirmed = (state) => ({
  version: VERSION,
  sessionID: state.sessionID,
  epoch: state.epoch,
  good: state.good,
  view: null,
  pending: null,
  compaction: null,
})

// Snapshot only history-confirmed memory, before publishing a new candidate.
// A failed auxiliary write leaves the old stamp, so the next hook retries it.
function journalText(dir, state) {
  if (state.backupRevision !== state.good.revision)
    bestEffort(() => {
      atomic(join(dir, "accepted.json"), confirmed(state))
      state.backupRevision = state.good.revision
    })
  return encode(state, MAX_STATE)
}

function indexText(groups, excluded) {
  return (
    groups
      .map((g) =>
        JSON.stringify({
          id: g.id,
          bytes: g.bytes,
          prefixBytes: g.prefixBytes ?? null,
          noticeCount: g.notices?.length ?? 0,
          tools: g.tools,
          preview: g.preview,
          excluded: excluded.has(g.id),
        }),
      )
      .join("\n") + "\n"
  )
}

// Only notes cross an epoch. Never duplicate the exclusion set here.
const receipt = (id, view) => ({ id, value: { ...view, exclude: [], projection: undefined } })

export class ContextStore {
  constructor(root, noteProjection = "anchored") {
    this.root = root
    this.noteProjection = ["anchored", "defer", "journal"].includes(noteProjection) ? noteProjection : "eager"
    this.checkpoints = new Map()
    this.active = new Map()
  }
  load(dir, id, rows) {
    const loaded = loadJournal(dir, id)
    const active = this.active.get(id)
    if (loaded.readOnly && active) loaded.state = { ...active.snapshot }
    const checkpoint = this.checkpoints.get(id)
    const state = loaded.state
    if (state && checkpoint && state.epoch === checkpoint.epoch) {
      // A manual checkpoint can start after idle, with both files temporarily
      // unreadable. Recheck the old accepted anchors once storage recovers.
      if (checkpoint.ids) {
        if (
          (!state.good.anchor || checkpoint.ids.has(state.good.anchor)) &&
          state.good.exclude.every((key) => checkpoint.ids.has(key))
        )
          state.compaction = receipt(checkpoint.id, state.good)
      } else if (
        state.good.revision === checkpoint.value.revision ||
        state.pending?.value.revision === checkpoint.value.revision
      )
        state.compaction = { id: checkpoint.id, value: checkpoint.value }
    }
    // A held summary is applied without another hook. Only the exact native
    // keep boundary can bind its private staging slot to the new checkpoint.
    const first = rows[0]
    if (
      state?.background &&
      !state.compaction &&
      first?.type === "compaction" &&
      first.status === "completed" &&
      (first.reason === "auto" || first.reason === "manual") &&
      first.id !== state.epoch &&
      first.metadata?.keepID === state.background.keepID
    ) {
      // A settled assistant may have confirmed the sent revision just before
      // precomputation. Never promote a later, still unanswered primary.
      const pending = state.pending?.value
      const view = pending?.revision === state.background.revision ? pending : state.good
      state.compaction = { ...receipt(first.id, view), keepID: state.background.keepID }
    }
    return loaded
  }
  prepare(session, rows, event, kind) {
    if (session.revert) return { messages: event.messages, status: "revert-staged", active: false }
    const dir = directory(this.root, session.id)
    const file = join(dir, "last-good.json"),
      draftPath = join(dir, "memory.json")
    const loaded = this.load(dir, session.id, rows)
    const old = loaded.state
    const marker =
      kind === "compaction" && rows.findLast((r) => r.type === "compaction" && r.status === "running")
    const background = kind === "compaction" && !marker
    const before = archiveBefore(old, session.id)
    // Precomputation can overlap the next primary. Reconcile a private envelope,
    // never settle its pending edit or replace the active retry evidence.
    let { state, status } = reconcile(
      background && old ? { ...old } : old,
      session,
      rows,
      kind === "primary" ? event.model : undefined,
    )
    const active = { snapshot: confirmed(state), background: !!state.background }
    if (!background && (old || !loaded.readOnly)) this.active.set(session.id, active)
    const blocked = new Map()
    const groups = groupsFor(event.messages, rows, {
      blocked,
      parentID: session.id,
      children: event.ocmChildren,
      accepted: new Set(status === "retrying" ? state.pending.value.exclude : state.good.exclude),
    })
    const limitFor =
      event.ocmLimitFor ??
      ((model) => (modelKey(model) === modelKey(event.model) ? event.ocmLimit : undefined))
    const render = (view, good = state.good) =>
      projectRequest(kind, this.noteProjection, good, view, event.messages, groups, (input) =>
        withStepMeters(input, rows, groups, limitFor),
      )
    const result = (messages) => ({ messages, status, dir, active: true })
    if (background) {
      // The next primary may already have completed by the time context()
      // resolves. Bind to the first measured response AFTER the hook prefix.
      const last = event.messages.findLast((m) => m.id)?.id
      const end = last && rows.findIndex((r) => r.id === last)
      const keep = end >= 0 && rows.find((r, i) =>
        i > end && r.type === "assistant" && !r.error && inputTokens(r.tokens) > 0,
      )
      const concurrent = this.active.get(session.id)
      if (concurrent) concurrent.background = true
      if (
        keep &&
        old &&
        !old.compaction &&
        !loaded.readOnly &&
        old.epoch === state.epoch &&
        status !== "history-reset" &&
        (!old.view?.anchor || rows.some((r) => r.id === old.view.anchor))
      ) {
        const held = { keepID: keep.id, revision: state.good.revision }
        bestEffort(() =>
          atomic(file, { ...old, background: held }, false, () => {
            const archive = archiveSafely(() => new ColdArchive(dir))
            stageArchive(archive, "compaction", keep.id, old.epoch, state.good, groups, rows, event.messages)
          }),
        )
      }
      return result(render(state.good))
    }
    if (status === "retrying") {
      const view = state.pending.value
      active.snapshot.pending = state.pending
      active.sent = view.revision
      return result(render(view, view))
    }
    const fallback = (failure) => {
      if (marker)
        this.checkpoints.set(
          session.id,
          old
            ? { epoch: state.epoch, ...receipt(marker.id, state.good) }
            : { epoch: epochOf(rows), id: marker.id, ids: new Set(rows.map((r) => r.id)) },
        )
      status = "storage-error"
      bestEffort(() => this.meter(dir, session, rows, state.good, status, { event, storage: { failure } }))
      return result(render(state.good))
    }
    if (loaded.readOnly) return fallback(loaded.failure)
    let recovery = loaded.archive,
      rejected
    try {
      if (status === "epoch-reset") {
        preserve(dir, "last-good.json")
        recovery = isolateArchive(dir)
      } else if (status === "history-reset") preserve(dir, "last-good.json")
      if (loaded.failure) status = "state-recovered"
      const archive = reconcileArchive(dir, before, state, rows)
      let current = state.good
      if (
        state.view &&
        !["rolled-back", "history-reset", "epoch-reset", "checkpoint", "provider-rejected"].includes(status)
      ) {
        try {
          const draft = readJSON(draftPath, MAX_DRAFT)
          if (draft !== undefined) current = draftValue(draft, state, groups, dir)
        } catch (e) {
          if (e.code === "changed-during-read" || (e.code?.startsWith("E") && e.code !== "ELOOP")) throw e
          status = "draft-rejected"
          rejected = { reason: reason(e), bytes: e.size }
        }
      }
      const anchor = historyTail(rows)
      if (
        rejected ||
        ["rolled-back", "provider-rejected", "state-recovered", "history-reset", "epoch-reset"].includes(
          status,
        )
      ) {
        rejected ??= { reason: loaded.failure ?? status }
        rejected.file = preserve(dir, "memory.json")
      }
      if (marker) {
        if (rejected)
          bestEffort(() => this.meter(dir, session, rows, state.good, status, { storage: { rejected } }))
        delete state.background
        state.compaction = receipt(marker.id, current)
        stageArchive(archive, "compaction", marker.id, state.epoch, current, groups, rows, event.messages)
        atomic(file, journalText(dir, state), true)
        this.checkpoints.delete(session.id)
        return result(render(current))
      }
      if (
        status === "new" &&
        !old &&
        state.epoch === null &&
        ["defer", "journal"].includes(this.noteProjection)
      )
        state.good.projection = { mode: this.noteProjection, events: [] }
      const messages = render(current)
      const excluded = new Set(current.exclude)
      const projection = measureProjection(event.messages, rows, groups, blocked, messages, excluded)
      if (current.revision !== state.good.revision) {
        projection.edit = editMetrics(state.good, current, render(state.good), messages)
        // The retry placeholder is the eventual confirming assistant, not a
        // completed predecessor. This matters when an earlier write failed.
        const after = retryPlaceholder(rows.at(-1)) ? historyTail(rows.slice(0, -1)) : anchor
        state.pending = { value: current, after, model: modelKey(event.model) }
      }
      const index = bestEffort(() => indexText(groups, excluded))
      state.view = {
        revision: current.revision,
        anchor,
        eligible: [],
        index: index ? { bytes: bytes(index), digest: digest(index) } : undefined,
      }
      const memory = encode(viewFile(state, current, anchor), MAX_DRAFT)
      const journal = journalText(dir, state)
      if (state.pending)
        stageArchive(archive, "primary", current.revision, state.epoch, current, groups, rows, event.messages)
      // Write the journal temp first; neither a failed temp write nor a failed
      // draft publish may commit a pending candidate. Publish the journal last.
      atomic(file, journal, true, () => atomic(draftPath, memory, true))
      this.checkpoints.delete(session.id)
      // Retain the sent candidate as evidence, not as confirmed memory. During
      // an I/O fault only the normal history reconciliation can promote it.
      active.snapshot.pending = state.pending
      active.sent = state.pending?.value.revision
      const storage = {
        draftBytes: bytes(memory),
        draftLimitBytes: MAX_DRAFT,
        draftRemainingBytes: MAX_DRAFT - bytes(memory),
        notesBytes: bytes(current.notes),
        excludedBlocks: excluded.size,
        eligibleBlocks: groups.length,
        journalBytes: bytes(journal),
        journalLimitBytes: MAX_STATE,
        recovery,
        rejected,
      }
      if (
        !index ||
        !bestEffort(() => {
          atomic(join(dir, "index.jsonl"), index, true)
          return true
        })
      )
        storage.failure = "index-write"
      bestEffort(() =>
        this.meter(dir, session, rows, current, status, { event, projection, groups, storage }),
      )
      return result(messages)
    } catch (e) {
      return fallback(reason(e))
    }
  }
  meter(dir, session, rows, current, status, { event, projection, groups, storage, journalBytes }) {
    const last = rows.findLast((r) => r.type === "assistant" && r.tokens && !r.error)
    const t = last?.tokens
    const total = inputTokens(t)
    let previous
    try {
      previous = readJSON(join(dir, "meter.json"), MiB)
    } catch {}
    const selectedModel = event?.model ?? session.model ?? null
    const limit = event
      ? (event.ocmLimit ?? null)
      : modelKey(selectedModel) === modelKey(previous?.model)
        ? (previous?.limit ?? null)
        : null
    const excluded = new Set(current.exclude)
    const same = previous?.revision === current.revision ? previous : null
    if (same?.storage && journalBytes) same.storage.journalBytes = journalBytes
    const meter = {
      version: VERSION,
      sessionID: session.id,
      revision: current.revision,
      status,
      storage: storage ?? same?.storage ?? null,
      lastRejection: storage?.rejected ?? previous?.lastRejection ?? null,
      model: selectedModel,
      limit,
      lastMeasuredModel: last?.model ?? null,
      lastInputTokens: t ? total : null,
      utilization: t && modelKey(last.model) === modelKey(selectedModel) ? utilization(total, limit) : null,
      lastCachedTokens: t?.cache?.read ?? null,
      lastUncachedTokens: Number.isFinite(t?.cache?.read) ? total - t.cache.read : null,
      sessionTokens: session.tokens ?? null,
      costUSD: session.cost ?? null,
      // Bytes are exact at this layer, not a provider-token estimate.
      projectedMessageBytes: projection?.bytes ?? same?.projectedMessageBytes ?? null,
      breakdown: projection?.counts ?? same?.breakdown ?? null,
      lastEdit: projection?.edit ?? same?.lastEdit ?? null,
      excludedMessageBytes: groups
        ? groups.filter((g) => excluded.has(g.id)).reduce((n, g) => n + g.bytes, 0)
        : (same?.excludedMessageBytes ?? null),
    }
    atomic(join(dir, "meter.json"), meter)
  }
  finish(session, rows, terminalCompactionOnly = false, confirm) {
    if (!sessionID(session.id)) return
    const dir = join(this.root, session.id),
      file = join(dir, "last-good.json")
    let old
    try {
      if (!lstatSync(dir).isDirectory()) return
      if (session.revert) return
      const loaded = this.load(dir, session.id, rows)
      if (loaded.failure || loaded.readOnly) return
      old = loaded.state
    } catch {
      return
    }
    if (!old) return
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
    // A retry also resolves the model. An empty placeholder proves nothing.
    if (confirm && (status !== "accepted" || state.good.revision !== confirm)) return
    if (status === "epoch-reset" || status === "history-reset") preserve(dir, "last-good.json")
    if (status === "epoch-reset") isolateArchive(dir)
    reconcileArchive(dir, before, state, rows)
    const journal = journalText(dir, state)
    atomic(file, journal, true)
    this.checkpoints.delete(session.id)
    this.active.delete(session.id)
    // Keep an unconsumed edit written by the model during its final step.
    bestEffort(() => this.meter(dir, session, rows, state.good, status, { journalBytes: bytes(journal) }))
  }
  pendingConfirmation(id, preparing = false) {
    const active = this.active.get(id)
    if (preparing || active?.background) return active?.sent
  }
  response({ sessionID: id, kind, response }) {
    const active = this.active.get(id)
    if (!active?.sent || ![400, 422].includes(response.status)) return
    if (kind === "primary") active.primaryError = response.status
    if (kind === "compaction") active.summaryError = response.status
  }
  reject(id, status) {
    if (!sessionID(id)) return false
    // retry has no request kind. In an overlap, require an unambiguous HTTP
    // failure on this exact primary attempt, never the concurrent summary.
    const active = this.active.get(id)
    if (status && active?.background) {
      if (active.summaryError === status) {
        delete active.summaryError
        if (active.primaryError === status) delete active.primaryError // ambiguous: decline both
        return false
      }
      if (active.primaryError !== status) return false
    }
    const dir = join(this.root, id),
      file = join(dir, "last-good.json")
    try {
      if (!lstatSync(dir).isDirectory()) return false
      const { state, failure, readOnly } = loadJournal(dir, id)
      if (
        failure ||
        readOnly ||
        !state?.pending ||
        this.active.get(id)?.sent !== state.pending.value.revision
      )
        return false
      state.pending = null
      state.view = null
      state.notice = "provider-rejected"
      atomic(file, state)
      this.active.set(id, { snapshot: confirmed(state) })
      archiveSafely(() => new ColdArchive(dir).discard("primary"))
      return true
    } catch {
      return false
    }
  }
  pause(id) {
    if (!sessionID(id)) return
    this.active.delete(id)
    this.checkpoints.delete(id)
    const dir = join(this.root, id),
      file = join(dir, "last-good.json")
    try {
      if (!lstatSync(dir).isDirectory()) return
      const { state: s, failure, readOnly } = loadJournal(dir, id)
      if (failure || readOnly || !s || (!s.view && !s.pending && !s.compaction && !s.background)) return
      s.view = null
      s.pending = null
      s.compaction = null
      delete s.background
      atomic(file, s)
      archiveSafely(() => {
        const archive = new ColdArchive(dir)
        archive.discard("primary")
        archive.discard("compaction")
      })
    } catch {}
  }
  remove(id) {
    this.active.delete(id)
    this.checkpoints.delete(id)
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
  const safe = new Set(groups.filter((g) => !g.notices && !g.childLaunch).map((g) => g.id))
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
