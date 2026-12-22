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

OCM excludes complete call/result groups. One assistant step can contain several shell commands. Each background command, including a foreground command moved to the background, needs exactly one matching terminal notification. The launch, all call/result pairs and all its notices hide and return together. Interleaved messages are not part of the group. Subagent launches and final reports are separate steps. Active or ambiguous work stays protected. Hiding a result does not cancel a job. User messages, system instructions, checkpoints and standalone skills are protected.

## Note projection

**Anchored** (default since v0.2.0) places a new note at the end of the current request, after any tool results and step meter. It stays at that original message boundary, even when blocks before or at the boundary are hidden or restored. Appending text adds only the suffix, labelled as a continuation. A rewrite or shortening replaces the old fragments with one new note; clearing removes all fragments. There is no generated summary or delayed application. After 128 fragments a further append extends the last fragment at the new boundary instead of growing the journal.

`memory.json` still contains the complete note. Only private message IDs and slice boundaries are needed to reconstruct the fragments. Existing v0.1.0 notes and notes carried across a checkpoint keep their original eager placement until edited. Missing or ambiguous boundaries use one full note instead of guessing an insertion point. Compaction also sees only the latest full note. No migration or new session is required.

Changing earlier messages, including excluding or restoring them, can still invalidate the cache. Provider formatting and caching are outside OCM's control.

Other [plugin options](configuration.md):

- **Eager** inserts the latest nonblank note at the first exclusion, otherwise after the first user message.
- Experimental **defer** omits the synthetic note while history is intact. Experimental **journal** repeats full snapshots on strict extension (up to eight snapshots and 8 KiB of prior marked text). These two modes require a fresh session and switch to eager after an accepted exclusion, a successful checkpoint or a changed metered prefix.

## Observations, not a pruning policy

`index.jsonl` includes `noticeCount` and `prefixBytes`, the byte offset of the group's first message in the locally projected JSON array (`null` when hidden). Group `bytes` includes the framing of its own JSON array.

`meter.json` separates provider usage from local measurements:

- `lastUncachedTokens` is the last measured input minus cache reads, including cache writes.
- `breakdown` counts UTF-8 bytes of individual visible JSON messages, excluding array brackets and separators. It separates `removableMessageBytes`, `protectedMessageBytes` (split by reason in `protectedByReason`) and `ocmMessageBytes` (notes and step meters). `dormantExclusions` counts retained IDs not safely removable in this view.
- `lastEdit` compares the prior and edited views of the **same** native history for this revision, including a pending edit. It reports `beforeBytes`, `afterBytes`, `commonPrefixBytes`, `notesChanged`, `addedExclusions` and `restoredExclusions`. These are local projections, not two provider requests or a cache hit estimate. A new revision without measurements reports `null`.

OCM does not choose blocks or decide when to edit. These measurements stay in the session directory; they add no prompt instructions or extra model calls.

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
