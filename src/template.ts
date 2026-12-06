// {{steps.<id>.output.<path>}} resolution — the only data-flow mechanism
// between steps. Deliberately minimal: dotted paths, no expressions, no
// conditionals. If a workflow needs computation between steps, that is a
// task's job, not the template language's. (Template languages that grow
// logic become un-debuggable programs embedded in JSON.)
const FULL = /^\{\{\s*steps\.([\w-]+)\.output((?:\.[\w-]+|\.\d+)*)\s*\}\}$/;
const INLINE = /\{\{\s*steps\.([\w-]+)\.output((?:\.[\w-]+|\.\d+)*)\s*\}\}/g;

function getPath(value: unknown, dotted: string): unknown {
  if (!dotted) return value;
  let cur: unknown = value;
  for (const part of dotted.split(".").filter(Boolean)) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function resolveTemplates(
  value: unknown,
  stepOutputs: Map<string, unknown>,
): unknown {
  if (typeof value === "string") {
    // A string that IS exactly one template resolves to the raw value —
    // this is how a for_each step receives an actual array, not a string.
    const full = value.match(FULL);
    if (full) return getPath(stepOutputs.get(full[1]!), full[2] ?? "");
    return value.replace(INLINE, (_m, id: string, path: string) =>
      String(getPath(stepOutputs.get(id), path ?? "") ?? ""),
    );
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplates(v, stepOutputs));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        resolveTemplates(v, stepOutputs),
      ]),
    );
  }
  return value;
}
