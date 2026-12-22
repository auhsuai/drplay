export type Tri = "true" | "false" | "unknown";

export function triNot(value: Tri): Tri {
  if (value === "true") return "false";
  if (value === "false") return "true";
  return "unknown";
}

export function triAnd(a: Tri, b: Tri): Tri {
  if (a === "false" || b === "false") return "false";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "true";
}

export function fromBool(value: boolean): Tri {
  return value ? "true" : "false";
}
