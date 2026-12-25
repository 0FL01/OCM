# OCM — OpenCode Context Manager

**The shell lets the model decide what enters its context. OCM lets it decide what stays.**

OCM adapts [Freehand](https://microsoft.github.io/FreeHand/) to OpenCode 2. A model can filter a build log before reading it, keep the error in its notes, then drop the log from the next request. It can restore the step or search the archive later. OpenCode keeps the original history.

## Long-running sessions

Across four development sessions, GPT-6.3 Astra completed **15,506 model steps**. OpenCode attempted native compaction only once, and that attempt failed.

![Input tokens and archive events in the first 2,500 Astra steps of the same four sessions](docs/assets/context-horizon.svg)

Median input was **95,012 tokens** over steps 1–500 and **84,364** over steps 2,001–2,500. The model chose when to edit memory. Across the four sessions, the median interval between edits ranged from 15 to 49 steps.

| Across all four runs | Observed |
| --- | ---: |
| Longest run | 6,699 Astra steps |
| Median / 95th percentile input | 89,253 / 255,483 tokens |
| Input tokens read from cache | 96.8% |
| Tool calls made through the shell | 96.9% |

In a broader sample of 16 sessions, we inferred **501 context edits** from archive activity. The median drop on the next request was **42,732 input tokens**. The median percentage drop was **48.7%**. Edits can invalidate cached input, so this is not a cost estimate.

[Measurements, cache trade-offs and limitations](docs/measurements.md) · [Measure your own sessions locally](benchmarks/README.md)

## Install

Support starts at **OpenCode 2.6.7**. Older versions are untested, not blocked. [CI](https://github.com/0FL01/OCM/actions) runs OpenCode 2.6.7 on Linux (x64) and macOS (Apple Silicon). Windows is untested and not guaranteed to work.

Python 3 with SQLite is optional for cross-session search.

Install the server plugin from GitHub:

```sh
opencode plugin add github:0FL01/OCM#v0.2.2
```

OCM uses the native shell for file operations and text searches. It removes `write`, `edit`, `patch`, `glob`, `grep`, `cd`, `todowrite`, `generate_image`, `generate_video` and `websearch`. It keeps `read` for images and PDFs. MCP servers are unchanged.

For the **full shell-first profile**, use this instead (requires Node.js and npx):

```sh
npx github:0FL01/OCM#v0.2.2 --apply
```

Omit `--apply` to preview. This adds the same plugin to your global config, selects Bash, disables the built-in browser, search providers and OpenAI prompt template, and configures compaction. It backs up an existing config before changing it. You can also merge [the profile](config/shell-first.jsonc) by hand.

## Usage

No commands are required. The model sees a meter after completed tool calls:

```text
[OCM prev 22% 109695/500000 cache 99.4%]
```

The previous request used 109,695 input tokens. Cache hits count toward the context limit. The latest tool result isn't included yet.

Each session has a directory under `${XDG_STATE_HOME:-$HOME/.local/state}/opencode/context/$OPENCODE_SESSION_ID`:

| File | Contents |
| --- | --- |
| `index.jsonl` | Removable steps, sizes, prefix offsets and previews |
| `memory.json` | Excluded step IDs and working notes |
| `meter.json` | Input usage, cache reads, protected bytes, storage and edit measurements |
| `archive/blocks/` | Searchable text from accepted exclusions and completed compactions |

The model edits `memory.json` through the shell. OCM checks the revision and applies valid changes to the next request. Appending to notes preserves earlier fragments even with exclusions. A completed parallel shell step can be hidden together with all of its background results. User messages and active operations cannot be excluded. There is no pruning schedule or separate summarization model.

[Upgrading from 0.2.0](docs/memory.md#upgrading-from-020): the editable file stays v1. Back up the session directory before downgrading; older plugins can discard oversized state.

Archives can contain prompts, commands and output. They are local files, not a security boundary. [Storage, permissions and recovery](docs/memory.md) · [Options and removal](docs/configuration.md)

## Credits and sources

OCM adapts the shell, editable memory and usage meter from [Freehand](https://microsoft.github.io/FreeHand/) by Zezi Zeng et al. to OpenCode 2. OpenCode still handles visual input, delegation and compaction.

[Paper](https://arxiv.org/abs/2612.02442) · [Microsoft reference implementation](https://github.com/microsoft/FreeHand) · [OpenCode server plugin API](https://opencode.ai/docs/build/plugins/server)
