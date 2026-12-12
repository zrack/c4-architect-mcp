import fs from "node:fs/promises";
import { z } from "zod";
import type { ArchitectureGraph } from "./graph.js";

const name = z.string().trim().min(1).max(256);
const ruleSchema = z.object({
  id: name, from: name, to: name, reason: z.string().trim().min(1),
  severity: z.enum(["error", "warning"]).default("error"),
  kinds: z.array(z.enum(["import", "type-import", "re-export", "type-re-export", "dynamic-import", "require"])).min(1).optional(),
}).strict().refine(rule => rule.from !== rule.to, "Self dependencies are hidden by rollup. Choose distinct node IDs.");
export const rulesSchema = z.object({
  schemaVersion: z.literal(1), forbidden: z.array(ruleSchema).min(1),
}).strict();

export async function readRules(filename: string) {
  return rulesSchema.parse(JSON.parse(await fs.readFile(filename, "utf8")));
}

export function checkRules(graph: ArchitectureGraph, input: z.input<typeof rulesSchema>) {
  if (graph.metadata.abstractionLevel !== "Component") throw new Error("Rules require a Component graph.");
  const { forbidden } = rulesSchema.parse(input);
  const ids = new Set<string>();
  const nodes = new Set(graph.nodes.map(node => node.id));
  const missing = new Set<string>();
  const bySource = new Map<string, typeof graph.edges>();
  for (const edge of graph.edges) {
    if (!bySource.has(edge.source)) bySource.set(edge.source, []);
    bySource.get(edge.source)!.push(edge);
  }
  const violations = forbidden.flatMap(rule => {
    if (ids.has(rule.id)) throw new Error("Duplicate rule ID: " + rule.id);
    ids.add(rule.id);
    for (const id of [rule.from, rule.to]) if (!nodes.has(id)) missing.add(id);
    return (bySource.get(rule.from) ?? []).filter(edge => edge.target === rule.to
      && (!rule.kinds || rule.kinds.some(kind => kind === edge.kind))).map(edge => ({
        rule: rule.id, severity: rule.severity, reason: rule.reason, from: rule.from, to: rule.to,
        edge: edge.id, kind: edge.kind, evidence: edge.evidence,
      }));
  });
  const incomplete = graph.metadata.analysisStatus === "partial" || missing.size > 0 || !graph.sources.length;
  const errors = violations.filter(row => row.severity === "error").length;
  return {
    status: incomplete ? "incomplete" : errors ? "failed" : "passed",
    analysis: graph.metadata.analysisStatus, missingNodes: [...missing].sort(),
    counts: { rules: ids.size, errors, warnings: violations.length - errors }, violations,
  };
}
export type RuleResult = ReturnType<typeof checkRules>;
