# Configuration

OpenCode loads OCM as a server plugin. Use one entry in `opencode.json` or `opencode.jsonc`. The string form uses all defaults. Replace it with this object to change them:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:0FL01/OCM#v0.2.2",
      "options": {
        "enabled": true,
        "subagents": true,
        "shellFirst": true,
        "recall": true,
        "noteProjection": "anchored"
      }
    }
  ]
}
```

- `enabled: false` skips plugin registration. State stays on disk.
- `subagents: false` limits context editing to root sessions. Tool transforms apply to the whole OpenCode location, including children.
- `shellFirst: false` skips tool removal and shell guidance. This cannot re-enable plugins disabled by your config.
- `recall: false` disables the cross-session helper and its permission handling. The current session's local archive still works.
- `noteProjection`: `"anchored"` (default), `"eager"` (v0.1.0 placement), or experimental `"defer"` / `"journal"`. Unknown values use eager. [Placement and trade-offs](memory.md#note-projection).

Use a local shell that shares the server's state directory. Avoid running multiple context editors or two servers on the same session. Remove any older loose `ocm.js` and `shell-first.js` plugins before switching. OCM uses the existing version 1 memory files; no database migration is needed.

## Compaction

The plugin alone doesn't change OpenCode settings. For long sessions we recommend the [full profile](../config/shell-first.jsonc), or at least these settings:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "compaction": { "auto": true, "background": false, "keep": { "tokens": 0 } },
  "experimental": { "compaction_jobs": true }
}
```

OpenCode still compacts when needed. A zero retained tail prevents raw excluded messages from reappearing after the checkpoint. Disabling background summaries keeps checkpoint preparation in sync with the current memory revision. The experimental jobs flag includes operational lists. Leave the buffer at OpenCode's default or tune it for your model. Tests cover OpenCode's summary mode, not provider-side opaque checkpoints.

The full profile also disables the corresponding built-in tool plugins at registration time. Unlike the tool transform, these entries persist without OCM. They do not disable unrelated providers, external search tools or MCP. The profile does not edit permission rules. Shell commands do not trigger OpenCode's `write`/`edit`/`patch` autoformatters.

## Update or remove

To update, replace the Git tag in the existing plugin entry. See [state compatibility and downgrade precautions](memory.md#upgrading-from-020). Do not add a second copy. OpenCode watches the config; use `/reload` if needed.

For the plugin alone:

```sh
opencode plugin remove github:0FL01/OCM#v0.2.2
```

For the full profile, restore your previous settings too. If nothing else changed, restore the backup printed by the installer. Backups are private files under `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/ocm-backups/` and may contain sensitive settings. If the installer created a new file, remove only the entries it added. If both global JSON and JSONC files exist or the config is a symlink, merge the profile manually.

Removing the plugin does not erase session data. OpenCode continues from its own history.

## Verify a checkout

```sh
bun install --frozen-lockfile --ignore-scripts
bun test
OCM_STRESS=1 bun test tests/ocm-scale.test.js   # optional long-history replay
python3 tests/smoke.py --opencode /path/to/opencode
python3 tests/smoke.py --opencode /path/to/opencode --plugin github:0FL01/OCM#v0.2.2 --profile
```

The smoke test starts a temporary server with its own home, database and loopback provider. It checks the tool list sent to the model, meter, stable prefix on append with exclusions, parallel background shells, exclusion, restore, shell access to recall, HTTP 429/503 retry, 400/422 rollback, manual and automatic compaction request prefixes, resumption and archive. The GitHub variant downloads the package. No provider account is required.
