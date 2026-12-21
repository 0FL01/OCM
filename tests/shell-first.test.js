import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { shellFirst } from "../src/shell-first.js"
import { instructions } from "../src/instructions.js"

const removed = [
  "write",
  "edit",
  "patch",
  "glob",
  "grep",
  "cd",
  "todowrite",
  "generate_image",
  "generate_video",
  "websearch",
]
const keep = [
  "read",
  "shell",
  "subagent",
  "question",
  "skill",
  "webfetch",
  "example_grep",
  "browser_mcp_tool",
]

test("the full profile disables built-ins, not read, shell or MCP", () => {
  const config = Bun.JSONC.parse(
    readFileSync(new URL("../config/shell-first.jsonc", import.meta.url), "utf8"),
  )
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(config.plugins[0]).toBe(`github:0FL01/OCM#v${version}`)
  expect(config.plugins.slice(1).sort()).toEqual(
    [
      ...[
        "write",
        "edit",
        "patch",
        "glob",
        "grep",
        "cd",
        "todo",
        "image-generate",
        "video-generate",
        "websearch",
      ].map((id) => "-opencode.tool." + id),
      "-opencode.browser",
      "-opencode.websearch.*",
      "-opencode.prompt.openai",
    ].sort(),
  )
  expect(config.shell).toBe("bash")
  expect(config.websearch).toBe(false)
  expect(config.experimental).toEqual({ image_generate: false, compaction_jobs: true })
  expect(config.compaction).toEqual({ auto: true, background: false, keep: { tokens: 0 } })
})

test("the transform preserves the native executor, schema and Code Mode settings", () => {
  const execute = () => {}
  const input = { type: "object" }
  const description =
    "Commands run using bash. Prefer dedicated tools over shell commands when possible. Rely on automatic truncation unless filtering the output is more useful."
  const codemode = Object.freeze({ pinned: true, input, description })
  const tool = { execute, input, description, options: Object.freeze({ codemode }) }
  const tools = new Map([...removed, ...keep].map((id) => [id, id === "shell" ? tool : {}]))
  const editor = {
    get: (id) => tools.get(id),
    remove: (id) => tools.delete(id),
    update: (id, fn) => fn(tools.get(id)),
  }
  shellFirst(editor)
  shellFirst(editor)
  expect([...tools.keys()]).toEqual(keep)
  expect(tool.description).toContain("Use shell for filesystem operations")
  expect(tool.description).not.toContain("Prefer dedicated tools")
  expect(tool.description).toContain("Scope output")
  expect(tool.execute).toBe(execute)
  expect(tool.input).toBe(input)
  expect(tool.options.codemode.input).toBe(input)
  expect(tool.options.codemode.pinned).toBe(true)
  expect(tool.options.codemode.description).toBe(tool.description)
  expect(codemode.description).toBe(description)
  tools.delete("shell")
  tools.set("write", {})
  shellFirst(editor)
  expect(tools.has("write")).toBe(true)
})

test("disabled features are not advertised", () => {
  expect(instructions({ shellFirst: true, recall: true })).toContain("Use native read")
  expect(instructions({ shellFirst: true, recall: true })).toContain("ocm-recall")
  expect(instructions({ shellFirst: false, recall: false })).not.toContain("ocm-recall")
  expect(instructions({ shellFirst: false, recall: false })).not.toContain("Use native read")
})
