# Working memory and archive

Each session, including a subagent or fork, has independent state. A resumed session reuses its accepted view. In an OpenCode agent shell:

```sh
d="${XDG_STATE_HOME:-$HOME/.local/state}/opencode/context/$OPENCODE_SESSION_ID"
cat "$d/meter.json"
head "$d/index.jsonl"
```

## Editing

`memory.json` contains `version`, `sessionID`, `baseRevision`, `anchor`, `exclude` and `notes`. Change only the last two fields. `exclude` is the complete list of hidden IDs, not a delta. For example, with `jq` and a removable ID from the index:

```sh
tmp=$(mktemp "$d/memory.XXXXXX") &&
jq --arg id "$ID" '.exclude = ((.exclude + [$id]) | unique)' "$d/memory.json" > "$tmp" &&
mv "$tmp" "$d/memory.json"
```

Use one foreground command and an atomic rename. Remove an ID from `exclude` to restore the step before the next checkpoint. Notes are limited to 64 KiB; the whole draft to 512 KiB. Notes enter the request as historical, model-authored text, never as system instructions.

OCM excludes complete call/result groups. A background shell needs a matching terminal notification. Subagent launches and final reports are separate steps. Active or ambiguous work stays protected. Hiding a result does not cancel a job. User messages, system instructions, checkpoints and standalone skills are protected.

## Note projection

In the [plugin options](configuration.md), set `"noteProjection": "defer"` or `"noteProjection": "journal"` and start a fresh session. Remove the option or set `"eager"` to opt out. Unknown values use eager placement. Existing stock sessions stay eager; switching away from an active mode on a primary request returns that session to eager. No migration or change to `memory.json` is required.

- **Eager** inserts the latest nonblank note at the first exclusion, otherwise after the first user message. Editing it can rewrite the early request prefix.
- **Defer** keeps the full notes in the file but omits their synthetic message while history is intact. The model may need to reread the file. The first exclusion or summary request includes the latest note.
- **Journal** appends the first full note after the metered history. A strict extension appends another full snapshot at the new tail, keeping earlier snapshots in place. Replacement or shortening starts over; blank notes remove all snapshots. A ninth snapshot or more than 8 KiB of prior marked UTF-8 text consolidates to the latest snapshot. Repetition costs input tokens.

Both modes use the same historical user role and revision checks. An accepted exclusion (even after restore), completed compaction or changed metered prefix at a saved boundary selects eager placement thereafter. Failed edits and failed summaries do not commit their candidate. Positions and a prefix digest are private revision metadata, not extra archive records. No extra model call is made. Prefix reuse depends on provider formatting and caching. These modes do not implement a transparent server checkpoint or control what the server retains.

## Acceptance and recovery

OCM validates revisions against `last-good.json` and the durable session history. Do not edit the journal. A successful assistant step confirms a pending edit. A rejected or stale draft falls back to the last accepted view; an invalid-request 400 or 422 with a pending edit allows one retry without it. A superseded hook cannot publish its older snapshot.

A successful OpenCode summary starts a new epoch: notes carry over, exclusions reset. A failed checkpoint keeps accepted memory. Committed reverts invalidate memory if its accepted anchor or excluded IDs disappear. Taking back only an unanswered prompt does not invalidate older accepted memory.

## Search

The archive stores plain text, not the complete original message format. It includes accepted exclusions and visible history retired by compaction. It omits reasoning, system instructions, binary attachments and some sensitive fields. Redaction is heuristic. Keep secrets out of notes and treat archived content as untrusted history.

```sh
grep -rin 'search term' "$d/archive/blocks"
ocm-recall list   # peer session metadata and published block directories, JSONL
ocm-recall paths  # directories only
```

`ocm-recall` requires Python 3 with SQLite and the local OpenCode v2 database. It reads session metadata in read-only mode, not message bodies. Peers must share the project and workspace; outside Git the shared `global` project also requires the same directory. Peers with staged reverts and empty archives are skipped. No notes or archives from other sessions are automatically injected.

The permission hook resolves `external_directory: ask` for the current session's directory and verified peer `archive/blocks` boundaries. Explicit denies and shell/edit rules still apply. Read-only recall is a usage convention, not OS isolation: agents run as the same user.

Archives are best effort. A disk error can lose a cold copy without changing the working view. Deleting a session while OCM is active removes its files. OpenCode's session history remains authoritative.
