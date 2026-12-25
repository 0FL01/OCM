import { accessSync, constants } from "node:fs"
import { spawnSync } from "node:child_process"
import { homedir } from "node:os"
import { join, relative, isAbsolute, resolve, delimiter } from "node:path"
import { fileURLToPath } from "node:url"
import { ContextStore, enabledFor, sessionID, terminalNotice } from "./ocm.js"
import { shellFirst } from "./shell-first.js"
import { instructions } from "./instructions.js"

const recallBin = fileURLToPath(new URL("../bin", import.meta.url))
const helper = join(recallBin, "ocm-recall")
function recallAvailable() {
  try {
    accessSync(helper, constants.X_OK)
    return (
      spawnSync("python3", ["-I", "-c", "import sqlite3"], { stdio: "ignore", timeout: 3000 }).status === 0
    )
  } catch {
    return false
  }
}

const root = resolve(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "context")

// OpenCode 2 loads the plain Promise plugin definition (id + setup).
export default {
  id: "opencode-ocm",
  async setup(ctx) {
    const { enabled = true, subagents = true, shellFirst: useShell = true, recall = true } = ctx.options ?? {}
    if (!enabled) return
    const config = { enabled, subagents, shellFirst: useShell, recall: recall && recallAvailable() }
    const guidance = instructions(config)
    const store = new ContextStore(root, ctx.options?.noteProjection)
    const regs = [],
      lifetime = new AbortController()
    if (useShell) regs.push(await ctx.tool.transform(shellFirst))
    // Interrupted Promise hooks can outlive their native execution. A held
    // summary can also legitimately overlap a primary; only a running marker
    // makes it a foreground checkpoint that supersedes the older primary.
    const inFlight = new Map()
    const summaryKey = (id) => `compaction:${id}`
    const cancel = (key) => {
      const previous = inFlight.get(key)
      if (previous) previous.cancelled = true
    }
    const begin = (id, summary = false) => {
      const key = summary ? summaryKey(id) : id
      cancel(key)
      const other = inFlight.get(summaryKey(id))
      if (!summary && other) other.superseded = true
      const ticket = { key, cancelled: false, ready: summary && Promise.withResolvers() }
      inFlight.set(key, ticket)
      return ticket
    }
    const end = (ticket) => {
      if (ticket.ready) ticket.ready.resolve()
      if (inFlight.get(ticket.key) === ticket) inFlight.delete(ticket.key)
    }
    const cancelled = (ticket) => ticket.cancelled || lifetime.signal.aborted
    // Remote shells don't share the server's PATH or archive files.
    if (config.recall)
      regs.push(
        await ctx.shell.hook("create.before", (e) => {
          if (typeof e.env.PATH !== "string") return
          e.env.PATH = [recallBin, ...e.env.PATH.split(delimiter).filter((p) => p !== recallBin)].join(
            delimiter,
          )
        }),
      )
    const load = async (id) => {
      const result = await ctx.session.get({ sessionID: id })
      return result?.data ?? result
    }
    const history = async (id) => {
      const result = await ctx.session.context({ sessionID: id })
      return result?.data ?? result
    }
    // One scoped native metadata listing for a parent, not a query per child.
    // Fetch after history so stale/partial reports cannot manufacture an idle
    // snapshot. An unavailable listing only prevents new launch eligibility.
    const childSnapshot = async (id, rows, ticket) => {
      const reported = new Set(
        rows
          .filter((r) => r.metadata?.source === "subagent" && terminalNotice(r))
          .map((r) => r.metadata.childID),
      )
      const needed = new Set()
      for (const r of rows) {
        if (r.type !== "assistant") continue
        for (const p of r.content ?? []) {
          const child = p.state?.metadata?.sessionID
          if (p.type === "tool" && p.name === "subagent" && reported.has(child)) needed.add(child)
        }
      }
      const children = new Map(),
        cursors = new Set()
      if (!needed.size) return children
      const limit = Math.max(50, needed.size)
      let cursor
      try {
        do {
          const page = await ctx.session.list(cursor ? { cursor, limit } : { parentID: id, limit })
          if (cancelled(ticket) || !Array.isArray(page?.data)) return new Map()
          for (const child of page.data) {
            if (child.parentID === id && needed.delete(child.id)) children.set(child.id, child)
          }
          if (!needed.size || !page.data.length) break
          cursor = page.cursor?.next
          if (!cursor || cursors.has(cursor)) break
          cursors.add(cursor)
        } while (true)
      } catch {
        return new Map()
      }
      return children
    }
    const limits = new Map()
    const limitKey = (m) => JSON.stringify([m?.providerID, m?.id])
    const limitFor = (model) => limits.get(limitKey(model))
    const getLimit = async (model) => {
      const key = limitKey(model)
      if (!limits.has(key)) {
        try {
          const result = await ctx.model.list()
          for (const m of result?.data ?? result) {
            const l = m.limit
            if (l)
              limits.set(limitKey(m), {
                input: Math.min(l.input || l.context, l.context || l.input),
                context: l.context,
                output: l.output,
              })
          }
        } catch {}
      }
      return limits.get(key)
    }
    const handler = (kind) => async (event) => {
      const ticket = begin(event.sessionID, kind === "compaction")
      try {
        const session = await load(event.sessionID)
        if (cancelled(ticket)) return
        if (!enabledFor(config, session)) {
          store.pause(event.sessionID)
          return
        }
        if (session.revert) return
        const rows = await history(event.sessionID)
        if (cancelled(ticket)) return
        const limit = await getLimit(event.model)
        if (cancelled(ticket)) return
        const children = await childSnapshot(event.sessionID, rows, ticket)
        if (cancelled(ticket)) return
        if (kind === "compaction" && rows.some((r) => r.type === "compaction" && r.status === "running")) {
          if (ticket.superseded) return
          cancel(event.sessionID)
        }
        const prepared = store.prepare(
          session,
          rows,
          { ...event, ocmLimit: limit, ocmLimitFor: limitFor, ocmChildren: children },
          kind,
        )
        if (!prepared.active) return
        event.messages = prepared.messages
        // A one-request diagnostic becomes a moving suffix on retries. Keep
        // status and recovery details in the session meter, not in history.
        event.system.push({ type: "text", text: guidance })
      } catch (e) {
        // Fail open to the unchanged native request; never log history or notes.
        console.warn("[ocm] context preparation failed:", e?.code ?? e?.name ?? "error")
      } finally {
        end(ticket)
      }
    }
    regs.push(await ctx.session.hook("context", handler("primary")))
    regs.push(await ctx.session.hook("compaction", handler("compaction")))
    regs.push(await ctx.session.hook("http.response", async (e) => store.response(e)))
    regs.push(
      await ctx.session.hook("retry", async (e) => {
        if (
          e.error?.type === "provider.invalid-request" &&
          [400, 422].includes(e.error.status) &&
          store.reject(e.sessionID, e.error.status)
        )
          e.decision = { retry: true, delay: 0 }
      }),
    )
    // Preserve explicit deny rules and unrelated external-directory asks.
    regs.push(
      await ctx.permission.hook("evaluate", async (e) => {
        if (e.action !== "external_directory" || e.effect !== "ask" || !sessionID(e.sessionID)) return
        if (!e.resources.length || !e.resources.every(isAbsolute)) return
        const dir = join(root, e.sessionID)
        const peer = e.resources.filter((p) => {
          const rel = relative(dir, p)
          return rel.startsWith("..") || isAbsolute(rel)
        })
        // Do not invoke the helper for unrelated directories. Only settle the
        // exact published block boundary; the original shell/edit rules remain.
        if (
          peer.some((p) => {
            const parts = relative(root, p).split("/")
            return (
              !sessionID(parts[0]) ||
              !["archive/blocks", "archive/blocks/*"].includes(parts.slice(1).join("/")) ||
              p !== join(root, ...parts)
            )
          })
        )
          return
        try {
          if (!enabledFor(config, await load(e.sessionID))) return
          if (peer.length) {
            if (!config.recall) return
            const check = spawnSync(helper, ["_allow-blocks", ...peer], {
              env: { ...process.env, OPENCODE_SESSION_ID: e.sessionID },
              stdio: "ignore",
              timeout: 3000,
            })
            if (check.status !== 0) return
          }
          e.effect = "allow"
        } catch {}
      }),
    )
    const settle = async (id, terminalCompactionOnly = false, confirm) => {
      // Completion notifications are asynchronous. A newer active request
      // already performs reconciliation and must not be superseded by one.
      if (terminalCompactionOnly && (inFlight.has(id) || inFlight.has(summaryKey(id)))) return
      const ticket = begin(id)
      try {
        const s = await load(id)
        if (cancelled(ticket) || !enabledFor(config, s)) return
        const rows = await history(id)
        if (!cancelled(ticket)) store.finish(s, rows, terminalCompactionOnly, confirm)
      } catch {
      } finally {
        end(ticket)
      }
    }
    // Both auto and queued manual swaps resolve the model before replacing
    // history. Wait only for overlapping hook preparation, never generation.
    regs.push(
      await ctx.session.hook("experimental.model.resolve", async ({ sessionID: id, kind }) => {
        if (kind !== "primary" && kind !== "compaction") return
        const summary = inFlight.get(summaryKey(id))
        const sent = store.pendingConfirmation(id, !!summary)
        if (!sent) return
        if (summary) await summary.ready.promise
        if (store.pendingConfirmation(id) === sent) await settle(id, false, sent)
      }),
    )
    regs.push(await ctx.session.hook("experimental.idle", (e) => settle(e.sessionID)))
    // Manual /compact is control-only: no idle hook or subsequent prompt is
    // guaranteed. The native terminal event follows the durable checkpoint.
    const events = ctx.event.subscribe({
      types: ["session.deleted", "session.compaction.ended", "session.compaction.failed"],
      signal: lifetime.signal,
    })
    const settlements = new Set()
    const task = (async () => {
      for await (const event of events) {
        const id = event.data.sessionID
        if (event.type === "session.compaction.ended" || event.type === "session.compaction.failed") {
          const pending = settle(id, true)
          settlements.add(pending)
          void pending.finally(() => settlements.delete(pending))
          continue
        }
        cancel(id)
        cancel(summaryKey(id))
        try {
          store.remove(id)
        } catch (e) {
          console.warn("[ocm] session cleanup failed:", e?.code ?? e?.name ?? "error")
        }
      }
    })().catch(() => {})
    return async () => {
      lifetime.abort()
      for (const r of regs.reverse()) await r.dispose()
      await task
      await Promise.all(settlements)
    }
  },
}
