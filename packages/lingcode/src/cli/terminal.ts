export function resolveModel(provider?: string, model?: string) {
  if (!provider) return model
  if (!model && provider === "lingmodel") return "lingmodel/lingmodel-standard"
  if (!model) throw new Error("Specify --model when choosing a provider other than lingmodel.")
  if (!model.includes("/")) return provider + "/" + model
  if (model.startsWith(provider + "/") && model.length > provider.length + 1) return model
  throw new Error("--provider and --model must name the same provider.")
}

// Session IDs are ordered by the server. Redoing the final step removes the revert marker.
export function revertTarget(
  turns: { id: string; role: string }[],
  marker: string | undefined,
  command: "/undo" | "/redo",
) {
  if (command === "/undo") return turns.findLast((m) => m.role === "user" && (!marker || m.id < marker))?.id
  if (!marker) return
  return turns.find((m) => m.role === "user" && m.id > marker)?.id ?? null
}
