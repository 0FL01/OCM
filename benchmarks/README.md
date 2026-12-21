# Measure local OCM sessions

Run from the repository root with Python 3.10+ and SQLite JSON support. No third-party Python packages or model calls are required.

```sh
python3 benchmarks/analyze.py --model gpt-6.3-astra --min-steps 100
```

The analyzer prints aggregate JSON to stdout. It opens the local database with `mode=ro` and `query_only`, reads accounting fields and tool categories, and checks file modification times under `archive/blocks`. It does not retrieve prompts, command strings, tool results, notes or archive text. It makes no network requests. These scripts are not loaded by the plugin.

- `--model` matches the exact stored model ID if it includes `/`, otherwise its final component. A short name can pool multiple providers. Pairs never cross a provider, model or effort change.
- `--db` defaults to `${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db`.
- `--context` defaults to `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/context`. Use the original local state or a copy preserving modification times. The database and filesystem must belong to the same installation.
- `--min-steps` sets the minimum number of successful matching requests per root session (default 100). Sessions without a `meter.json`, active sessions and the calling `OPENCODE_SESSION_ID` are skipped. Run after work is idle; SQLite and archive writes do not share a transaction.

[Counting rules and limitations](../docs/measurements.md) explain the inference. The analyzer expects OpenCode v2's `session_v2`, `session_message` and split `session_part` schema. Tool counts do not include legacy inline parts. Missing historical OCM state or cache accounting can make older workloads incomparable.

## Report layout

- `sample`: all qualifying sessions. `extended`: those with at least 1,000 matching steps. `single_model`: sessions with no other assistant model ID outside the selector.
- `before_quartiles` and `after_quartiles`: P25, median, P75 input tokens. Drop statistics use paired **before minus after**; `other_median_change` uses **after minus before**.
- `horizon_100` and `horizon_500`: `[last step, median input, P95 input, matched edits]` for the same sessions through step 2,500. Shorter sessions never enter these series.
- `recovery`: totals `[before, after]` for matched 20-step windows and `[offset, median cache percent]` from the last unedited request through the twentieth edited-context request. `uncached` includes any cache writes.

Empty cohorts have zero counts and no percentile estimates. Review aggregates before sharing: a small cohort can reflect one session. No report is uploaded or committed automatically.

## Rebuild the published figures

```sh
python3 benchmarks/render.py
python3 -m unittest discover -s benchmarks
```

The renderer uses only the checked-in [aggregate snapshot](observations.json), not your database. The tests create synthetic sessions in a temporary directory. They verify the matching rules, aggregation, read-only access and the checked-in SVGs. They do not reconstruct the private source workload.
