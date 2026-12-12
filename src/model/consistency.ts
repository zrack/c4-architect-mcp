import type { C4Diagram } from "./diagram.js";

export interface ViewConflict {
  entity: string;
  field: "technology" | "owner";
  observations: { view: string; node: string; value: string }[];
}

// View-local IDs often overlap across unrelated element types (a process vs a type).
// Use an explicit entityId when a logical entity has different representations.
export function findConflicts(diagrams: Map<string, C4Diagram>): ViewConflict[] {
  const groups = new Map<string, ViewConflict>();
  for (const [view, diagram] of diagrams) for (const node of diagram.nodes) {
    for (const field of ["technology", "owner"] as const) {
      const value = node[field]?.trim();
      if (!value || /^(unknown|tbd|unspecified)$/i.test(value)) continue;
      const key = JSON.stringify([node.entityId ? null : node.type, node.entityId ?? node.id, field]);
      if (!groups.has(key)) groups.set(key, { entity: node.entityId ?? node.id, field, observations: [] });
      groups.get(key)!.observations.push({ view, node: node.id, value });
    }
  }
  return [...groups.values()].filter(group =>
    new Set(group.observations.map(item => item.value.toLowerCase().replace(/\s+/g, " "))).size > 1);
}

export function conflictText(conflict: ViewConflict) {
  const details = conflict.observations.map(item => item.view + "/" + item.node + " = " + item.value);
  return conflict.entity + " has different " + conflict.field + " values — " + details.join(" · ");
}
