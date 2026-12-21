// Use effective tool names here, not the built-in plugin IDs in the profile.
const redundant = [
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

function simplify(description) {
  return description
    .replace(
      "Prefer dedicated tools over shell commands when possible.",
      "Use shell for filesystem operations and command execution.",
    )
    .replace(
      "Rely on automatic truncation unless filtering the output is more useful.",
      "Scope output to what is useful for the task.",
    )
}

export function shellFirst(editor) {
  // Don't remove an agent's only available file tools if shell wasn't registered.
  if (!editor.get("shell")) return
  for (const id of redundant) editor.remove(id)
  editor.update("shell", (tool) => {
    tool.description = simplify(tool.description)
    const mode = tool.options?.codemode
    if (typeof mode?.description === "string") {
      tool.options = { ...tool.options, codemode: { ...mode, description: simplify(mode.description) } }
    }
  })
}
