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

Use one foreground command and an atomic rename. Remove an ID from `exclude` to restore the step before the next checkpoint. There is no separate 64 KiB notes limit or 512 KiB draft limit. OCM writes compact JSON. Notes enter the request as historical, model-authored text, never as system instructions.

OCM excludes complete call/result groups. One assistant step can contain several shell commands. Each background command, including a foreground command moved to the background, needs exactly one matching terminal notification. The launch, all call/result pairs and all its notices hide and return together. Interleaved messages are not part of the group. Subagent launches and final reports are separate steps. Active or ambiguous work stays protected. Hiding a result does not cancel a job. User messages, system instructions, checkpoints and standalone skills are protected.

## Note projection

**Anchored** (default since v0.2.0) places a new note at the end of the current request, after any tool results and step meter. It stays at that original message boundary, even when blocks before or at the boundary are hidden or restored. Appending text adds only the suffix, labelled as a continuation. A rewrite or shortening replaces the old fragments with one new note; clearing removes all fragments. There is no generated summary or delayed application. After 128 fragments a further append extends the last fragment at the new boundary instead of growing the journal.

`memory.json` still contains the complete note. Only private message IDs and slice boundaries are needed to reconstruct the fragments. Existing v0.1.0 notes and notes carried across a checkpoint keep their original eager placement until edited. Missing or ambiguous boundaries use one full note instead of guessing an insertion point. No migration or new session is required.

Summary requests keep the same system guidance, tool-step meters and anchored fragments as normal requests. Those fragments together contain the current note exactly once. OpenCode appends its summary instructions after OCM runs. Changing earlier messages, including excluding or restoring them, can still invalidate the cache. OpenCode can still shorten the request after plugins run. With a retained tail or an overflow fallback this can omit notes or meters from the summary input; the checkpoint carries the note separately. Provider formatting and caching are outside OCM's control.

Other [plugin options](configuration.md):

- **Eager** inserts the latest nonblank note at the first exclusion, otherwise after the first user message.
- Experimental **defer** omits the synthetic note while history is intact. Experimental **journal** repeats full snapshots on strict extension (up to eight snapshots and 8 KiB of prior marked text). A summary includes only the latest journal snapshot, not superseded versions. A deferred note appears at the end of the history for the summary. These two modes require a fresh session and switch to eager after an accepted exclusion, a successful checkpoint or a changed metered prefix.

## Observations, not a pruning policy

`index.jsonl` includes `noticeCount` and `prefixBytes`, the byte offset of the group's first message in the locally projected JSON array (`null` when hidden). Group `bytes` includes the framing of its own JSON array.

`meter.json` separates provider usage from local measurements:

- `lastUncachedTokens` is the last measured input minus cache reads, including cache writes.
- `breakdown` counts UTF-8 bytes of individual visible JSON messages, excluding array brackets and separators. It separates `removableMessageBytes`, `protectedMessageBytes` (split by reason in `protectedByReason`) and `ocmMessageBytes` (notes and step meters). `dormantExclusions` counts retained IDs not safely removable in this view.
- `lastEdit` compares the prior and edited views of the **same** native history for this revision, including a pending edit. It reports `beforeBytes`, `afterBytes`, `commonPrefixBytes`, `notesChanged`, `addedExclusions` and `restoredExclusions`. These are local projections, not two provider requests or a cache hit estimate. A new revision without measurements reports `null`.
- `storage` reports draft bytes, read limit and remaining bytes, note bytes, exclusion and eligible counts, and journal bytes and read limit. `lastRejection` reports the reason and, when available, a private recovery filename. The meter and index are derived files. No one-request error messages are appended to the model's history.

OCM does not choose blocks or decide when to edit. These measurements stay in the session directory; they add no prompt instructions or extra model calls.

## Acceptance and recovery

OCM validates revisions against `last-good.json` and the durable session history. Do not edit the journal, `accepted.json` (a backup of confirmed memory), or the generated index. The journal binds the exact published index by digest rather than storing every eligible ID again. A new exclusion must be in that index and still removable. Notes-only edits and restores work without the index.

A successful assistant step confirms a pending edit. OpenCode's empty assistant with a native retry marker (for example 429 or 503 before output) reuses the pending view without confirming it. A different model, later user turn or abandoned attempt is not a retry. A provider invalid-request 400 or 422 with a pending edit allows one retry without it. A superseded hook cannot publish its older snapshot.

A successful marked OpenCode summary starts a new epoch: notes carry over, exclusions reset. A failed checkpoint keeps accepted memory. Background precomputation stages only the prefix before OpenCode’s retained tail. It does not settle a pending edit. The manual or automatic checkpoint must match that exact tail boundary to publish the staged archive and carry forward confirmed notes. A committed rewind within an epoch keeps surviving exclusions but invalidates notes if their accepted anchor or an excluded ID disappeared. Taking back only an unanswered prompt does not invalidate older accepted memory.

An auxiliary file write error does not return excluded content to the model. If the new revision cannot be published, OCM uses the confirmed view. If the journal is missing or unreadable, OCM can use the separate accepted snapshot after checking the history, not an unconfirmed draft. If neither can be trusted, only native history is available. Unverifiable archives are moved outside `archive/blocks` instead of being deleted. Look for `*.recovery-*` in the session directory: these are **private** retained drafts, journals or archive directories, not automatic restore inputs. Check the branch and epoch before manually using any of them. A disk failure can prevent recovery copies as well as ordinary writes.

### Upgrading from 0.2.0

The editable v1 format is unchanged. Oversized legacy drafts and journals are read directly, including pending revisions. Make a private backup of the session directory before downgrading: **do not point an older plugin at new live state**. Its old file/notes limits can trigger destructive recovery; restore a matching pre-upgrade backup while idle instead. The old plugin cannot recover already deleted cold copies.

Resource guards apply to serialized files, including JSON whitespace and escapes. The draft reader accepts up to 64 MiB. New edits leave 4 KiB for anchor changes; new exclusions reserve 8 MiB for other fields. The internal journal reader allows 193 MiB for both revisions and checkpoint metadata. These are local I/O guards, not guarantees that notes fit the selected model. A rejected edit never authorizes OCM to choose a subset of blocks on the model's behalf.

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
