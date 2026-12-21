# OCM — OpenCode Context Manager

OCM lets the model decide which completed steps to keep in context. It can hide a long build log, keep the error in its notes, and bring the log back when it needs the details. OpenCode keeps the original session history.

## Install

Minimum tested version: **OpenCode 2.5.1**. [CI](https://github.com/0FL01/OCM/actions) runs OpenCode 2.5.1 and 2.6.6 on Linux (x64) and macOS (Apple Silicon). Windows is untested and not guaranteed to work.

Python 3 with SQLite is optional for cross-session search.

Install the server plugin from GitHub:

```sh
opencode plugin add github:0FL01/OCM#v0.1.0
```

OCM uses the native shell for file operations and text searches. It removes `write`, `edit`, `patch`, `glob`, `grep`, `cd`, `todowrite`, `generate_image`, `generate_video` and `websearch`. It keeps `read` for images and PDFs. MCP servers are unchanged.

For the **full shell-first profile**, use this instead (requires Node.js and npx):

```sh
npx github:0FL01/OCM#v0.1.0 --apply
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
| `index.jsonl` | Removable steps, sizes and previews |
| `memory.json` | Excluded step IDs and working notes |
| `meter.json` | Input usage, cache reads and limits |
| `archive/blocks/` | Searchable text from accepted exclusions and completed compactions |

The model edits `memory.json` through the shell. OCM checks the revision and applies valid changes to the next request. User messages and active operations cannot be excluded. There is no pruning schedule or separate summarization model.

Archives can contain prompts, commands and output. They are local files, not a security boundary. [Storage, permissions and recovery](docs/memory.md) · [Options and removal](docs/configuration.md)

## Credits and sources

OCM adapts the shell, editable memory and usage meter from [Freehand](https://microsoft.github.io/FreeHand/) by Zezi Zeng et al. to OpenCode 2. OpenCode still handles visual input, delegation and compaction.

[Paper](https://arxiv.org/abs/2612.02442) · [Microsoft reference implementation](https://github.com/microsoft/FreeHand) · [OpenCode server plugin API](https://opencode.ai/docs/build/plugins/server)
