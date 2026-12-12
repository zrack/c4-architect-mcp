import fs from "node:fs/promises";
import path from "node:path";
import { readArchitectureGraph } from "../model/graph.js";
import { checkRules, readRules, type RuleResult } from "../model/rules.js";
import { markdownText as text, sourceEvidence, type SourceLink } from "./sourceLinks.js";

export function formatRules(check: RuleResult, link?: SourceLink) {
  const { rules, errors, warnings } = check.counts;
  const count = (n: number, noun: string) => n + " " + noun + (n === 1 ? "" : "s");
  const lines = ["## Architecture rules", "",
    `**${check.status}** · ${count(rules, "rule")} · ${count(errors, "error")} · ${count(warnings, "warning")}`,
    "", "These checks cover all direct dependencies in the current Component graph."];
  if (check.status === "incomplete") lines.push("", "Coverage is incomplete. Check source diagnostics and the boundary configuration before treating this as a pass.");
  if (check.missingNodes.length) lines.push("", "Missing rule endpoints — " + check.missingNodes.map(text).join(", "));
  for (const row of check.violations) {
    lines.push("", `- **${text(row.rule)}** (${row.severity}) · ${text(row.from)} → ${text(row.to)} · ${text(row.kind)}`,
      "  - " + text(row.reason), ...row.evidence.map(item => "  - " + sourceEvidence(item, link)));
  }
  return lines.join("\n");
}

export async function checkArchitectureRules(graphPath: string, rulesPath: string, outputPath?: string) {
  const result = checkRules(await readArchitectureGraph(graphPath), await readRules(rulesPath));
  if (!outputPath) return result;
  if (!/\.md$/i.test(outputPath)) throw new Error("Rule report must end in .md");
  const markdown = path.resolve(outputPath);
  await fs.mkdir(path.dirname(markdown), { recursive: true });
  const destination = await fs.stat(markdown).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (destination) for (const input of [graphPath, rulesPath]) {
    const source = await fs.stat(input);
    if (destination.dev === source.dev && destination.ino === source.ino) throw new Error("Rule report would overwrite input");
  }
  const temp = await fs.mkdtemp(path.join(path.dirname(markdown), ".c4-rules-"));
  try {
    const draft = path.join(temp, "report.md");
    await fs.writeFile(draft, "# Dependency check\n\n" + formatRules(result) + "\n");
    await fs.rename(draft, markdown);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  return { ...result, markdown };
}
