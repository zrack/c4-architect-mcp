import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { diffArchitectureGraphs, readArchitectureGraph, type ArchitectureEdge, type ArchitectureGraph, type ArchitectureNode,
  type GraphDiagnostic } from "../model/graph.js";
import { checkRules, readRules, type RuleResult } from "../model/rules.js";
import { formatRules } from "./rules.js";
import { selectGraphNeighborhood } from "../model/neighborhood.js";
import { diagramFromView, renderArtifacts } from "./artifacts.js";
import type { C4Diagram } from "./c4Mermaid.js";
import type { RelationshipSources } from "./compactC4.js";
import { githubSourceLink, markdownText as text, sourceEvidence, type SourceLink, type GithubSourceOptions } from "./sourceLinks.js";

const rowLimit = 25;
const changes = ["added", "removed", "changed"] as const;
const labels = { added: "Added", removed: "Removed", changed: "Changed" };
const byId = <T extends { id: string }>(items: T[]) => new Map(items.map(item => [item.id, item]));
const unresolvedCodes = new Set(["UNRESOLVED_IMPORT", "UNRESOLVED_PACKAGE"]);
type Cell = string | { markdown: string };
type SnapshotLinks = { base: SourceLink; head: SourceLink };
type DependencyChange = { kind: typeof changes[number]; base?: ArchitectureEdge; head?: ArchitectureEdge };
type ReviewFocus = { diagram: C4Diagram; digest: string; summary: string; keyLabel: string; anchor?: string; sources?: RelationshipSources };
type Declaration = Pick<ArchitectureNode, "id" | "type" | "label" | "parentId" | "description" | "technologyBasis">
  & { technology?: string };

function table(header: string[], rows: Cell[][]): string {
  return [header.join(" | "), header.map(() => "---").join(" | "),
    ...rows.map(row => row.map(cell => typeof cell === "string" ? text(cell) : cell.markdown).join(" | "))]
    .map(line => `| ${line} |`).join("\n");
}

function declarations(graph: ArchitectureGraph) {
  // Context and Container views also represent some declarations as nodes.
  // Prefer the hierarchy record and ignore exports and source evidence.
  return byId([...graph.nodes, ...graph.hierarchy].filter(item => item.classification.basis === "declared")
    .map((item): Declaration => {
      const { id, type, label, parentId, technology, description } = item;
      return { id, type, label, parentId, technology, description,
        technologyBasis: "path" in item ? item.technologyBasis : "declared" };
    }));
}

function comparableDeclaration({ technology, technologyBasis, ...fields }: Declaration, preserveRecorded: boolean) {
  return { ...fields, technology: preserveRecorded || technologyBasis !== "inferred" ? technology : undefined };
}

function sourceAssignments(graph: ArchitectureGraph) {
  const elements = byId([...graph.nodes, ...graph.hierarchy]);
  const assignments = new Map<string, { nodeId: string; ownerId?: string; label: string }>();
  for (const node of graph.nodes) {
    let owner = elements.get(node.id);
    while (owner && owner.classification.basis !== "declared") owner = owner.parentId ? elements.get(owner.parentId) : undefined;
    for (const item of node.evidence) {
      if (item.kind === "source-file") assignments.set(item.path, { nodeId: node.id, ownerId: owner?.id, label: owner?.label ?? "—" });
    }
  }
  return assignments;
}

function diagnostics(graph: ArchitectureGraph) {
  const counts = new Map<string, number>();
  for (const item of graph.diagnostics) {
    if (item.severity !== "info") counts.set(item.code, (counts.get(item.code) ?? 0) + 1);
  }
  return counts;
}

function unresolvedDiagnostics(graph: ArchitectureGraph) {
  return graph.diagnostics.filter(item => item.severity !== "info" && unresolvedCodes.has(item.code));
}

function prioritizeUnresolved(items: GraphDiagnostic[], other: GraphDiagnostic[]) {
  const key = (item: GraphDiagnostic) => JSON.stringify([item.code, item.path?.replace(/\\/g, "/").replace(/^\.\//, ""), item.specifier]);
  const remaining = new Map<string, number>();
  for (const item of other) {
    const identity = key(item);
    remaining.set(identity, (remaining.get(identity) ?? 0) + 1);
  }
  const changed: GraphDiagnostic[] = [], common: GraphDiagnostic[] = [];
  for (const item of items) {
    const identity = key(item);
    const count = remaining.get(identity) ?? 0;
    if (count) {
      remaining.set(identity, count - 1);
      common.push(item);
    } else changed.push(item);
  }
  return [...changed, ...common].slice(0, rowLimit);
}

function edgeLabel(edge: ArchitectureEdge, nodes: Map<string, ArchitectureGraph["nodes"][number]>) {
  return `${nodes.get(edge.source)!.label} → ${nodes.get(edge.target)!.label} · ${edge.label} (${edge.kind})`
    + (edge.protocol === "unknown" ? "" : ` · ${edge.protocol}`);
}

function evidence(edge: ArchitectureEdge, link?: SourceLink) {
  const locations = edge.evidence.slice(0, 3).map(item => sourceEvidence(item, link));
  if (edge.evidence.length > locations.length) locations.push(`+${edge.evidence.length - locations.length} more in the saved graph`);
  return locations.join(" · ");
}

function detailRows(header: string[], rows: Cell[][]) {
  return table(header, rows.slice(0, rowLimit)) + (rows.length > rowLimit
    ? `\n\n${rows.length - rowLimit} more rows are available in the saved graph comparison.` : "");
}

const digestOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

function neighborhoodFocus(graph: ArchitectureGraph, nodeId: string, snapshot: string, change?: string): ReviewFocus {
  const view = selectGraphNeighborhood(graph, { nodeId });
  const title = `${view.center.label} · ${snapshot} neighborhood`;
  const { truncated } = view.focus;
  return {
    diagram: diagramFromView(graph, title, view),
    digest: digestOf([title, nodeId, graph.metadata.abstractionLevel, graph.nodes, graph.edges, graph.hierarchy]),
    summary: `${snapshot} snapshot · ${text(view.center.label)} · ${view.nodes.length} nodes · ${view.edges.length} relationships`
      + (truncated.nodes || truncated.edges ? " · Neighborhood limit reached" : ""),
    anchor: change ? `Follow **R01** for the ${change} dependency that anchors this view.` : undefined,
    keyLabel: "Neighborhood source evidence",
  };
}

function changedDependencies(before: ArchitectureGraph, after: ArchitectureGraph, dependencies: DependencyChange[],
  title: string, links?: SnapshotLinks, mixedSettings = false) {
  const baseNodes = byId(before.nodes), headNodes = byId(after.nodes);
  // Reserve space for each kind of change when one category alone would fill the diagram.
  const ranked = changes.flatMap(kind => dependencies.filter(change => change.kind === kind)
    .map((change, rank) => ({ change, rank }))).sort((a, b) => a.rank - b.rank);
  const visible = new Set(ranked.slice(0, rowLimit).map(item => item.change));
  const edges: ArchitectureEdge[] = [];
  const sources: RelationshipSources = [];
  const nodes = new Map<string, ArchitectureNode>();
  const rows: Cell[][] = [];
  const ordered = [...dependencies].sort((left, right) => Number(visible.has(right)) - Number(visible.has(left)));
  for (const change of ordered) {
    for (const side of ["base", "head"] as const) {
      const edge = change[side];
      if (!edge) continue;
      const snapshot = side === "base" ? "Base" : "Head";
      const snapshotNodes = side === "base" ? baseNodes : headNodes;
      const label = change.kind === "changed" ? `Changed · ${snapshot}` : labels[change.kind];
      let arrow = "—";
      if (visible.has(change)) {
        for (const id of [edge.source, edge.target]) {
          // A base-only endpoint uses its original label. Shared endpoints take the head label.
          if (side === "head" || !nodes.has(id)) nodes.set(id, snapshotNodes.get(id)!);
        }
        edges.push({ ...edge, label: `${label} · ${edge.label}` });
        if (links) sources.push(edge.evidence.slice(0, 3).map(item => ({
          label: `${snapshot} · ${item.path}:${item.line}`, url: links[side](item.path, item.line),
        })));
        arrow = `R${String(edges.length).padStart(2, "0")}`;
      }
      rows.push([arrow, label, edgeLabel(edge, snapshotNodes), { markdown: `${snapshot} · ${evidence(edge, links?.[side])}` }]);
    }
  }

  const graph = { ...after, edges, nodes: [...nodes.values()], hierarchy: [...byId([...before.hierarchy, ...after.hierarchy]).values()] };
  const heading = mixedSettings ? "Graph changes across different settings" : "Dependency changes";
  const diagram = diagramFromView(graph, `${title} · ${heading}`, undefined, true);
  const caption = `${visible.size} of ${dependencies.length} ${mixedSettings ? "graph" : "dependency"} change${dependencies.length === 1 ? "" : "s"}`
    + ` · ${nodes.size} nodes · ${edges.length} arrow${edges.length === 1 ? "" : "s"}`;
  diagram.caption = caption;
  const focus: ReviewFocus = { diagram, sources, digest: digestOf([diagram, sources]), summary: caption, keyLabel: "Diagram relationship key" };
  const notes = visible.size < dependencies.length
    ? [`Diagram limit reached. The table also lists the ${dependencies.length - visible.size} changes outside this view.`] : [];
  return { focus, details: [table(["Arrow", "Change", "Relationship", "Source evidence"], rows), ...notes] };
}

function reviewMarkdown(before: ArchitectureGraph, after: ArchitectureGraph, title: string, diff: ReturnType<typeof diffArchitectureGraphs>,
  links?: SnapshotLinks, focusChanges = false, rules?: RuleResult) {
  const beforeNodes = byId(before.nodes), afterNodes = byId(after.nodes);
  const beforeEdges = byId(before.edges), afterEdges = byId(after.edges);
  const dependencyChanges = changes.flatMap(kind => diff.edges[kind].map(id => ({ kind,
    base: kind === "added" ? undefined : beforeEdges.get(id)!,
    head: kind === "removed" ? undefined : afterEdges.get(id)!,
  })));
  const baseDeclarations = declarations(before), headDeclarations = declarations(after);
  const boundaryChanges = [...new Set([...baseDeclarations.keys(), ...headDeclarations.keys()])].sort().flatMap(id => {
    const previous = baseDeclarations.get(id), next = headDeclarations.get(id);
    // Older snapshots recorded a technology label without its source. Compare the recorded values in a mixed pair.
    const legacy = Boolean(previous && next && (previous.technologyBasis === undefined || next.technologyBasis === undefined));
    const base = previous && comparableDeclaration(previous, legacy), head = next && comparableDeclaration(next, legacy);
    const ambiguousTechnology = legacy && base?.technology !== head?.technology;
    return JSON.stringify(base) === JSON.stringify(head) ? [] : [{ id, base, head, ambiguousTechnology }];
  });
  const boundaryCounts = { added: 0, removed: 0, changed: 0 };
  const boundaryRows = boundaryChanges.map(({ id, base, head }) => {
    const kind = base && head ? "changed" : head ? "added" : "removed";
    boundaryCounts[kind]++;
    const describe = (item: NonNullable<typeof base>) => [item.label, item.type, item.parentId && `parent ${item.parentId}`,
      item.technology, item.description].filter(Boolean).join(" · ");
    return [labels[kind], id, base ? describe(base) : "—", head ? describe(head) : "—"];
  });
  const baseAssignments = sourceAssignments(before), headAssignments = sourceAssignments(after);
  const assignmentChanges = [...headAssignments.keys()].sort().flatMap(filename => {
    const base = baseAssignments.get(filename), head = headAssignments.get(filename)!;
    return base && base.ownerId !== head.ownerId ? [{ filename, base, head }] : [];
  });

  const countsRow = (label: string, counts: Record<typeof changes[number], number>) => [label, ...changes.map(kind => String(counts[kind]))];
  const sections = [
    `# ${text(title) || "PR architecture review"}`,
    `Compared saved ${diff.abstractionLevel} graphs. Source locations are relative to each scan root.`,
    table(["Snapshot", "Revision", "Analysis", "Source files"], [["Base", before.metadata.commit ?? "—", before.metadata.analysisStatus, String(before.sources.length)],
      ["Head", after.metadata.commit ?? "—", after.metadata.analysisStatus, String(after.sources.length)]]),
    ...diff.comparison.warnings.map(warning => "**Comparison caution.** " + warning),
    "Observed source import references before grouping · **" + diff.comparison.imports + "**. Counts below describe graph relationships.",
    table(["Changes", "Added", "Removed", "Changed"], [countsRow(diff.comparison.status === "different-settings" ? "Graph edges across different settings" : "Dependencies", diff.edges.counts),
      countsRow("Declared boundaries", boundaryCounts),
      countsRow("Declared source assignments", { added: 0, removed: 0, changed: assignmentChanges.length }),
      countsRow("Source files", diff.sources.counts)]),
    ...(rules ? [formatRules(rules, links?.head)] : []),
  ];
  if (!dependencyChanges.length && !boundaryChanges.length && !assignmentChanges.length) {
    sections.push("No dependency or declared boundary changes detected in the saved graphs.");
  }
  if (before.metadata.analysisStatus === "partial" || after.metadata.analysisStatus === "partial") {
    sections.push("**Partial analysis.** Review the diagnostics before treating the dependency comparison as complete.");
  }
  const baseDiagnostics = diagnostics(before), headDiagnostics = diagnostics(after);
  const codes = [...new Set([...baseDiagnostics.keys(), ...headDiagnostics.keys()])].sort();
  if (codes.length) sections.push("## Analysis diagnostics", detailRows(["Warning or error code", "Base", "Head"], codes.map(code =>
    [code, String(baseDiagnostics.get(code) ?? 0), String(headDiagnostics.get(code) ?? 0)])));

  const baseUnresolved = unresolvedDiagnostics(before), headUnresolved = unresolvedDiagnostics(after);
  if (baseUnresolved.length || headUnresolved.length) {
    const baseRows = prioritizeUnresolved(baseUnresolved, headUnresolved);
    const headRows = prioritizeUnresolved(headUnresolved, baseUnresolved);
    const rows = (snapshot: string, items: GraphDiagnostic[], link?: SourceLink): Cell[][] => items.map(item =>
      [snapshot, item.code, { markdown: sourceEvidence(item, link) }]);
    sections.push("## Unresolved import locations", table(["Snapshot", "Diagnostic", "Source evidence"], [
      ...rows("Base", baseRows, links?.base), ...rows("Head", headRows, links?.head),
    ]));
    const omitted = baseUnresolved.length + headUnresolved.length - baseRows.length - headRows.length;
    if (omitted) sections.push(`${omitted} more unresolved locations are available in the saved graphs.`);
  }

  const mixedSettings = diff.comparison.status === "different-settings";
  const heading = mixedSettings ? "## Graph changes across different settings" : "## Dependency changes";
  const delta = focusChanges && dependencyChanges.length ? changedDependencies(before, after, dependencyChanges, title, links, mixedSettings) : undefined;
  if (delta) sections.push(heading, ...delta.details);
  else if (dependencyChanges.length) sections.push(heading, detailRows(["Change", "Relationship", "Source evidence"],
    dependencyChanges.map(({ kind, base, head }) => [labels[kind],
      [base && edgeLabel(base, beforeNodes), head && edgeLabel(head, afterNodes)].filter(Boolean).join(" → "),
      { markdown: [base && `Base · ${evidence(base, links?.base)}`, head && `Head · ${evidence(head, links?.head)}`].filter(Boolean).join(" · ") },
    ])));
  if (boundaryRows.length) {
    sections.push("## Declared boundary changes", detailRows(["Change", "Boundary ID", "Base", "Head"], boundaryRows));
    if (boundaryChanges.some(item => item.ambiguousTechnology)) {
      sections.push("Technology provenance unavailable for some legacy records. The comparison uses their recorded values.");
    }
  }
  if (assignmentChanges.length) sections.push("## Declared source assignment changes", detailRows(["Scan-relative path", "Base", "Head"],
    assignmentChanges.map(({ filename, base, head }) => [filename, base.label, head.label])));

  const sourceRows = changes.flatMap(kind => diff.sources[kind].map(filename => [labels[kind], filename]));
  if (sourceRows.length) sections.push("## Source file changes", detailRows(["Change", "Scan-relative path"], sourceRows));

  if (focusChanges) return { sections, focus: delta?.focus };
  const first = dependencyChanges.find(change => change.head) ?? dependencyChanges[0];
  if (first) {
    const graph = first.head ? after : before;
    const edge = first.head ?? first.base!;
    const changedIds = new Set(dependencyChanges.map(change => (first.head ? change.head : change.base)?.id));
    const otherEdges = graph.edges.filter(item => item.id !== edge.id);
    otherEdges.sort((a, b) => Number(changedIds.has(b.id)) - Number(changedIds.has(a.id)));
    return { sections, focus: neighborhoodFocus({ ...graph, edges: [edge, ...otherEdges] },
      edge.source, first.head ? "Head" : "Base", first.kind) };
  }
  if (assignmentChanges.length) return { sections, focus: neighborhoodFocus(after, assignmentChanges[0].head.nodeId, "Head") };
  for (const change of boundaryChanges) {
    const graph = change.head ? after : before;
    const hierarchy = byId(graph.hierarchy);
    const node = graph.nodes.find(item => item.id === change.id) ?? graph.nodes.find(item =>
      item.parentId && (item.parentId === change.id || hierarchy.get(item.parentId)?.parentId === change.id));
    if (node) return { sections, focus: neighborhoodFocus(graph, node.id, change.head ? "Head" : "Base") };
  }
  return { sections };
}

export async function writeArchitectureReview(beforePath: string, afterPath: string, outputPath: string,
  title = "PR architecture review", sourceLinks?: GithubSourceOptions & { headRepository?: string }, focusChanges = false,
  options: { allowModelChanges?: boolean; rulesPath?: string } = {}) {
  if (!/\.md$/i.test(outputPath)) throw new Error("Review output must end in .md");
  const reportPath = path.resolve(outputPath);
  const directory = path.dirname(reportPath);
  const [before, after, ...inputFiles] = await Promise.all([
    readArchitectureGraph(beforePath), readArchitectureGraph(afterPath), fs.realpath(beforePath), fs.realpath(afterPath),
  ] as const);
  const links = sourceLinks && { base: githubSourceLink(before.metadata.commit, sourceLinks, "Base"),
    head: githubSourceLink(after.metadata.commit, { ...sourceLinks, repository: sourceLinks.headRepository ?? sourceLinks.repository }, "Head") };
  const diff = diffArchitectureGraphs(before, after, options.allowModelChanges);
  const rules = options.rulesPath ? checkRules(after, await readRules(options.rulesPath)) : undefined;
  if (options.rulesPath) inputFiles.push(await fs.realpath(options.rulesPath));
  const { sections, focus } = reviewMarkdown(before, after, title, diff, links, focusChanges, rules);
  await fs.mkdir(directory, { recursive: true });
  const checkDestination = async (filename: string) => {
    const existing = await fs.realpath(filename).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing && inputFiles.includes(existing)) throw new Error("Review output would overwrite an input snapshot");
  };
  await checkDestination(reportPath);
  const staging = await fs.mkdtemp(path.join(directory, ".c4-review-"));
  try {
    let diagram;
    if (focus) {
      // Snapshot-specific filenames keep published reports valid if runs overlap or a later write fails.
      const stem = `${path.basename(reportPath, path.extname(reportPath))}.focus-${focus.digest}`;
      const rendered = await renderArtifacts(focus.diagram, path.join(staging, `${stem}.md`), focus.sources);
      const artifacts = rendered.structuredContent.artifacts!;
      const destination = (filename: string) => path.join(directory, path.basename(filename));
      const link = (filename: string) => `<${encodeURIComponent(path.basename(filename))}>`;
      diagram = { markdown: destination(artifacts.markdown), png: destination(artifacts.png),
        svg: destination(artifacts.svg), html: destination(artifacts.html) };
      await Promise.all(Object.values(diagram).map(checkDestination));
      await Promise.all(Object.values(artifacts).map(filename => fs.rename(filename, destination(filename))));
      sections.push("## Focused diagram", focus.summary, ...(focus.anchor ? [focus.anchor] : []),
      `![Focused architecture diagram](${link(diagram.png)})`,
      `[Interactive diagram](${link(diagram.html)}) · [SVG](${link(diagram.svg)}) · [${focus.keyLabel}](${link(diagram.markdown)})`);
    }
    const stagedReport = path.join(staging, path.basename(reportPath));
    await fs.writeFile(stagedReport, sections.join("\n\n") + "\n", "utf8");
    await fs.rename(stagedReport, reportPath);
    return { reportPath, comparison: diff.comparison, ...(rules ? { rules } : {}), ...(diagram ? { diagram } : {}) };
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
