import { createHash } from "node:crypto";
import { z } from "zod";
import type { ArchitectureGraph } from "./graph.js";
import type { BoundaryConfig } from "./config.js";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const scanProfileSchema = z.object({
  analyzer: z.string().min(1).max(100),
  scope: z.string().trim().min(1).max(256),
  mapping: hash,
  resolution: hash,
  imports: hash,
});
export type ScanProfile = z.infer<typeof scanProfileSchema>;

export function fingerprint(value: unknown) {
  const json = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash("sha256").update(json).digest("hex");
}

// A label or technology edit changes a declaration, not the membership of a group.
export function mappingFingerprint(config?: BoundaryConfig) {
  const groups = (items?: { id: string; paths: string[]; containerId?: string }[]) =>
    (items ?? []).map(({ id, paths, containerId }) => ({ id, paths: [...paths].sort(), containerId }))
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return fingerprint({ system: config?.system?.id, fallback: config?.defaultContainer?.id,
    containers: groups(config?.containers), components: groups(config?.components) });
}

// Older snapshots have no settings hashes. A surviving file changing owners is still observable.
function changedOwner(before: ArchitectureGraph, after: ArchitectureGraph) {
  const owners = new Map<string, string>();
  for (const node of before.nodes) for (const item of node.evidence) {
    if (item.kind === "source-file") owners.set(item.path, node.id);
  }
  return after.nodes.some(node => node.evidence.some(item =>
    item.kind === "source-file" && owners.has(item.path) && owners.get(item.path) !== node.id));
}

export function assessComparison(before: ArchitectureGraph, after: ArchitectureGraph, allowModelChanges = false) {
  const base = before.metadata.scanProfile, head = after.metadata.scanProfile;
  const differences: string[] = [];
  if (base && head) {
    for (const key of ["analyzer", "scope", "mapping", "resolution"] as const) {
      if (base[key] !== head[key]) differences.push(key);
    }
  } else if (changedOwner(before, after)) differences.push("mapping");
  const partial = [before, after].some(g => g.metadata.analysisStatus === "partial");
  const imports = !base || !head || partial ? "unknown" : base.imports === head.imports ? "unchanged" : "changed";
  const warnings: string[] = [];
  if (differences.length) {
    warnings.push("Different scan settings (" + differences.join(", ") + "). Graph changes can reflect modeling or resolution changes.");
    // Keep legacy assignment-only reports readable when there are no changed edges.
    const legacyAssignmentOnly = (!base || !head) && fingerprint(before.edges) === fingerprint(after.edges);
    if (!allowModelChanges && !legacyAssignmentOnly) {
      throw new Error(warnings[0] + " Observed source imports: " + imports +
        ". Rescan with matching settings or explicitly inspect the graph difference with --allow-model-changes (MCP allowModelChanges: true).");
    }
  }
  if (!base || !head) warnings.push("Scan settings unavailable for an older snapshot. Rescan both revisions to verify comparability.");
  if (partial) warnings.push("Incomplete source or resolution coverage. Check diagnostics before interpreting changes.");
  if (!before.sources.length || !after.sources.length) warnings.push("At least one snapshot has no source files.");
  return { status: differences.length ? "different-settings" : warnings.length ? "unverified" : "matched",
    differences, imports, warnings };
}
