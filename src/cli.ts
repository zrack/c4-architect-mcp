import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeDirectory } from "./parsers/astParser.js";
import { compareArchitectureGraphs, queryArchitectureGraph, readArchitectureGraph, summarizeArchitectureGraph, writeArchitectureGraph, type AbstractionLevel } from "./model/graph.js";
import { graphFocusSchema } from "./model/neighborhood.js";
import { diagramSchema } from "./model/diagram.js";
import { renderArchitectureGraph, renderArtifacts, renderDrawioArtifacts, renderDrawioGraph, renderStructurizrArtifacts } from "./renderers/artifacts.js";
import { explainFile } from "./renderers/explainFile.js";
import { fileImpact } from "./renderers/fileImpact.js";
import { writeArchitectureReview } from "./renderers/review.js";
import { writeWalkthroughReview } from "./renderers/walkthroughReview.js";
import { writeReplayWalkthrough } from "./renderers/replayWalkthrough.js";
import { runAdoWiki } from "./publishers/adoWiki.js";
import { runConfluence } from "./publishers/confluence.js";
import { runNotion } from "./publishers/notion.js";
import { askForBrief } from "./model/brief.js";
import { generateDocuments } from "./renderers/document.js";
import { checkArchitectureRules } from "./renderers/rules.js";
import { diagnoseSetup } from "./doctor.js";
import { version } from "./version.js";

const explainUsage = `explain-file <directory> <file> --out FILE.md [--tsconfig tsconfig.json] [--nodes 25] [--edges 50]
    [--github-repo OWNER/REPO --commit SHA [--source-root REPO_RELATIVE_PATH]]`;
const impactUsage = `impact-file <directory> <file> --out FILE.md [--tsconfig tsconfig.json] [--depth 3] [--nodes 25]
    [--github-repo OWNER/REPO --commit SHA [--source-root REPO_RELATIVE_PATH]]`;

const renderDiagramUsage = "render-diagram <diagram.json> --out DIAGRAM.md";
const walkthroughUsage = "review-walkthrough <walkthrough.json> <scenario.json> --out REVIEW.md";
const replayUsage = "review-replay <scenario.json> --out OUTPUT_DIRECTORY";
const demoHelp = `c4-architect-mcp demo replay

Run the bundled Kafka and Oracle RAC example from any directory. Open the generated Markdown
report to compare success, a failed write, and a restart for both bridge placements.
Files are saved in c4-replay under the current directory. A repeat run uses c4-replay-2, then c4-replay-3.
`;
const dataFlowHelp = "For a data-flow diagram, set c4Level to DataFlow and use ExternalEntity, Process, and DataStore nodes.\nEach relationship names the data and points from its origin to its receiver. At least one endpoint must be a Process.";

const guides = {
  document: "document [--brief answers.json | --manifest walkthrough.json | --example] --out NEW_DIRECTORY\n    Ask for design inputs when no source is given. Generate editable views and offline previews.",
  doctor: "doctor [directory] [--config config.json] [--tsconfig tsconfig.json] [--manifest walkthrough.json]\n    [--expected-version VERSION] [--visible-tools NAME,NAME]\n    Check the bundled server and compare a supplied host tool list.",
  "check-rules": "check-rules <graph.json> --rules rules.json [--out RULES.md]\n    Check direct Component dependencies. Exit 1 for violations or 2 for incomplete coverage.",
};
const help = `C4-Architect ${version}

No arguments: start the MCP server over stdio.

  ${guides.doctor}
  ${guides.document}
  ${guides["check-rules"]}
  demo replay     Try the bundled Kafka and Oracle RAC replay walkthrough.
  analyze <directory> --level Component --out graph.json [--config config.json] [--tsconfig tsconfig.json] [--commit SHA] [--scope NAME] [--summary]
  ${explainUsage}
  ${impactUsage}
  render <graph.json> --out ARCHITECTURE.md [--title "Architecture"] [--node ID [--direction both] [--depth 1] [--nodes 25] [--edges 50]]
  ${renderDiagramUsage}
  render-drawio <diagram-or-graph.json> --out DIAGRAM.drawio
  render-structurizr <diagram-or-workspace.json> --out WORKSPACE.dsl
  publish-ado-wiki <document.json> --out PREVIEW_DIRECTORY
    [--publish --organization ORG --project PROJECT --wiki WIKI --page /Architecture/Trail-Notes]
  publish-confluence <document.json> --out PREVIEW_DIRECTORY
    [--publish --site https://SITE.atlassian.net --space-id ID [--parent-id ID | --page-id ID] [--cloud-id UUID]]
  publish-notion <document.json> --out PREVIEW_DIRECTORY [--publish --parent-page-id ID]
  summary <graph.json>
  query <graph.json> [--node ID | --search TEXT] [--direction both] [--depth 1] [--nodes 25] [--edges 50] [--bytes 16000] [--evidence]
  diff <before.json> <after.json> [--limit 25] [--bytes 16000] [--allow-model-changes]
  review <before.json> <after.json> --out REVIEW.md [--title "Architecture review"] [--focus-changes] [--rules rules.json] [--allow-model-changes]
    [--github-repo OWNER/REPO [--head-github-repo FORK/REPO] [--source-root REPO_RELATIVE_PATH]]
  ${walkthroughUsage}
  ${replayUsage}

Analysis levels: Context, Container, Component. Paths are relative to the current directory.
Authored diagrams also support Deployment, Dynamic, System Landscape, and Code.
${dataFlowHelp}
Boundary configuration is loaded only with --config. Rendering writes Markdown,
PNG, SVG, standalone interactive HTML, Draw.io XML, or Structurizr DSL. No repository code is executed.
Publishing defaults to a local preview. Azure DevOps uses AZURE_DEVOPS_EXT_PAT
or AZURE_DEVOPS_BEARER_TOKEN. Confluence uses CONFLUENCE_EMAIL and CONFLUENCE_API_TOKEN.
Notion uses NOTION_API_TOKEN.
`;
const json = (value: unknown) => process.stdout.write(JSON.stringify(value));

async function reserveDemoDirectory(): Promise<string> {
  for (let run = 1; ; run++) {
    const directory = path.resolve(run === 1 ? "c4-replay" : `c4-replay-${run}`);
    try {
      await fs.mkdir(directory);
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

async function runReplayDemo(): Promise<void> {
  const scenario = fileURLToPath(new URL("../examples/three-tier-kafka-oracle/replay/scenario.json", import.meta.url));
  const directory = await reserveDemoDirectory();
  try {
    const { artifacts, runs } = await writeReplayWalkthrough(scenario, directory);
    const lines = [`Ran ${runs.length} cases for the Kafka and Oracle RAC replay walkthrough.`, "", "Open the report", artifacts.markdown];
    for (const comparison of artifacts.comparisons) {
      const placement = comparison.placement === "before-kafka" ? "Bridge before Kafka" : "Bridge after Kafka";
      const run = runs.find(item => item.placement === comparison.placement)!;
      const owner = run.checkpointOwner === "application" ? "Application server" : "Integration bridge";
      lines.push("", `${placement} · ${owner} owns the checkpoint`, comparison.svg);
    }
    process.stdout.write(lines.join("\n") + "\n");
  } catch (error) {
    // Release the reservation when a failed render left it empty.
    await fs.rmdir(directory).catch(() => {});
    throw error;
  }
}

export async function runCli(args: string[]): Promise<boolean> {
  if (!args.length) return false;
  if (args.length === 1 && ["--help", "-h", "help"].includes(args[0])) { process.stdout.write(help); return true; }
  if (args.length === 1 && ["--version", "-v"].includes(args[0])) { process.stdout.write(version + "\n"); return true; }
  const [command, ...rest] = args;
  if (Object.hasOwn(guides, command) && rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
    process.stdout.write(guides[command as keyof typeof guides] + "\n");
    return true;
  }
  if (command === "demo") {
    if (rest.length === 1 && rest[0] === "replay") {
      await runReplayDemo();
    } else {
      const options = rest[0] === "replay" ? rest.slice(1) : rest;
      if (options.length && !(options.length === 1 && ["--help", "-h"].includes(options[0]))) {
        throw new Error("Use c4-architect-mcp demo replay to run the bundled example.");
      }
      process.stdout.write(demoHelp);
    }
    return true;
  }
  if (command === "review-replay" && rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
    process.stdout.write(`${replayUsage}\n\nRun six local Kafka and Oracle RAC simulations and save their traces, report, and side-by-side Dynamic diagrams.\n`);
    return true;
  }
  if (command === "review-walkthrough" && rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
    process.stdout.write(`${walkthroughUsage}\n\nTrace a scenario's changed claims to the diagrams that use them and report which questions remain open.\n`);
    return true;
  }
  if (command === "render-diagram" && rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
    process.stdout.write(`${renderDiagramUsage}\n\n${dataFlowHelp}\n`);
    return true;
  }
  const isFileReport = command === "explain-file" || command === "impact-file";
  if (isFileReport && rest.length === 1 && ["--help", "-h"].includes(rest[0])) {
    const usage = command === "explain-file" ? explainUsage : impactUsage;
    process.stdout.write(`${usage}\n\nUse a scan-relative path or unique filename. Writes a Markdown report and a focused PNG.\n`);
    if (command === "impact-file") {
      process.stdout.write("Trace incoming import paths from direct and indirect dependents. Depth is 1–5. The node limit is 1–100 including the selected file.\n");
    }
    return true;
  }
  const fileFlags = ["out", "tsconfig", "nodes", "github-repo", "commit", "source-root"];
  const specs: Record<string, string[]> = {
    doctor: ["expected-version", "visible-tools", "config", "tsconfig", "manifest"],
    document: ["out", "brief", "manifest", "example"],
    "check-rules": ["rules", "out"],
    analyze: ["scope", "level", "out", "config", "tsconfig", "commit", "summary"], render: ["out", "title", "node", "direction", "depth", "nodes", "edges"], summary: [],
    "explain-file": [...fileFlags, "edges"],
    "impact-file": [...fileFlags, "depth"],
    "render-diagram": ["out"],
    "render-drawio": ["out"],
    "render-structurizr": ["out"],
    "publish-ado-wiki": ["out", "publish", "organization", "project", "wiki", "page"],
    "publish-confluence": ["out", "publish", "site", "space-id", "parent-id", "page-id", "cloud-id"],
    "publish-notion": ["out", "publish", "parent-page-id"],
    query: ["node", "search", "direction", "depth", "nodes", "edges", "bytes", "evidence"], diff: ["limit", "bytes", "allow-model-changes"],
    review: ["allow-model-changes", "rules", "out", "title", "github-repo", "head-github-repo", "source-root", "focus-changes"],
    "review-walkthrough": ["out"],
    "review-replay": ["out"],
  };
  if (!Object.hasOwn(specs, command)) throw new Error(`Unknown command: ${command}. Use --help.`);
  const flags = new Map<string, string | boolean>(), positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const flag = arg.slice(2);
    if (!specs[command].includes(flag) || flags.has(flag)) throw new Error(`Unknown or duplicate option: ${arg}`);
    if (["summary", "evidence", "publish", "focus-changes", "example", "allow-model-changes"].includes(flag)) flags.set(flag, true);
    else {
      const value = rest[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      flags.set(flag, value);
    }
  }
  const count = isFileReport || ["diff", "review", "review-walkthrough"].includes(command) ? 2 : command === "document" ? 0 : 1;
  if (positional.length !== count && !(command === "doctor" && !positional.length)) throw new Error(`Invalid arguments for ${command}. Use --help.`);
  const str = (key: string) => flags.get(key) as string | undefined;
  const num = (key: string) => flags.has(key) ? Number(str(key)) : undefined;
  if (command === "doctor") {
    const result = await diagnoseSetup({ expectedVersion: str("expected-version"), targetDir: positional[0],
      configPath: str("config"), tsconfigPath: str("tsconfig"), manifestPath: str("manifest"),
      visibleTools: str("visible-tools")?.split(",").map(tool => tool.trim()).filter(Boolean) });
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (!result.ok) process.exitCode = 1;
  } else if (command === "document") {
    const outputDirectory = str("out"), manifestPath = str("manifest"), file = str("brief"), example = flags.has("example");
    if (!outputDirectory) throw new Error("document requires --out NEW_DIRECTORY");
    if ([file, example, manifestPath].filter(Boolean).length > 1) throw new Error("Choose only one of --brief, --manifest or --example.");
    const brief = file ? JSON.parse(await fs.readFile(file, "utf8")) : example || manifestPath ? undefined : await askForBrief();
    json(await generateDocuments({ outputDirectory, brief, example, manifestPath }));
  } else if (command === "check-rules") {
    const rules = str("rules");
    if (!rules) throw new Error("check-rules requires --rules rules.json");
    const result = await checkArchitectureRules(positional[0], rules, str("out"));
    json(result);
    if (result.status !== "passed") process.exitCode = result.status === "failed" ? 1 : 2;
  } else if (command === "analyze") {
    const level = str("level") ?? "Component";
    if (!["Context", "Container", "Component"].includes(level)) throw new Error("--level must be Context, Container, or Component");
    const out = str("out");
    if (!out) throw new Error("analyze requires --out graph.json");
    const commit = str("commit");
    if (commit && !/^[0-9a-f]{40}$/i.test(commit)) throw new Error("--commit must be a full 40-character Git commit SHA");
    const graph = await analyzeDirectory(path.resolve(positional[0]), level as AbstractionLevel, { configPath: str("config"), tsconfigPath: str("tsconfig"), scope: str("scope") });
    if (commit) graph.metadata.commit = commit.toLowerCase();
    await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeArchitectureGraph(out, graph);
    json(flags.has("summary") ? { ...summarizeArchitectureGraph(graph), graphPath: path.resolve(out) } : graph);
  } else if (isFileReport) {
    const out = str("out");
    if (!out) throw new Error(`${command} requires --out FILE.md`);
    const options = {
      tsconfigPath: str("tsconfig"), repository: str("github-repo"), sourceRoot: str("source-root"), commit: str("commit"),
      maxNodes: num("nodes"),
    };
    const [directory, file] = positional;
    const result = command === "impact-file"
      ? await fileImpact(directory, file, out, { ...options, maxDepth: num("depth") })
      : await explainFile(directory, file, out, { ...options, maxEdges: num("edges") });
    json(result);
  } else if (command === "render") {
    const out = str("out"); if (!out) throw new Error("render requires --out ARCHITECTURE.md");
    const nodeId = str("node");
    if (!nodeId && ["direction", "depth", "nodes", "edges"].some(flag => flags.has(flag))) throw new Error("Render scope options require --node ID");
    const focus = nodeId ? graphFocusSchema.parse({
      nodeId, direction: str("direction"), maxDepth: num("depth"), maxNodes: num("nodes"), maxEdges: num("edges"),
    }) : undefined;
    const result = await renderArchitectureGraph(await readArchitectureGraph(positional[0]), { title: str("title"), outputPath: out, focus });
    json(result.structuredContent);
  } else if (command === "render-diagram") {
    const out = str("out");
    if (!out) throw new Error("render-diagram requires --out DIAGRAM.md");
    const diagram = diagramSchema.parse(JSON.parse(await fs.readFile(positional[0], "utf8")));
    json((await renderArtifacts(diagram, out)).structuredContent);
  } else if (command === "render-drawio") {
    const outputPath = str("out");
    if (!outputPath) throw new Error("render-drawio requires --out DIAGRAM.drawio");
    const input: unknown = JSON.parse(await fs.readFile(positional[0], "utf8"));
    const result = typeof input === "object" && input !== null && "schemaVersion" in input
      ? await renderDrawioGraph(input, { outputPath })
      : await renderDrawioArtifacts(diagramSchema.parse(input), outputPath);
    json(result.structuredContent);
  } else if (command === "render-structurizr") {
    const outputPath = str("out");
    if (!outputPath) throw new Error("render-structurizr requires --out WORKSPACE.dsl");
    const input: unknown = JSON.parse(await fs.readFile(positional[0], "utf8"));
    json((await renderStructurizrArtifacts(input, outputPath)).structuredContent);
  } else if (command === "publish-ado-wiki") {
    const outputDir = str("out");
    if (!outputDir) throw new Error("publish-ado-wiki requires --out PREVIEW_DIRECTORY");
    const organization = str("organization"), project = str("project"), wiki = str("wiki"), pagePath = str("page");
    const publish = flags.has("publish");
    let target;
    if (publish || organization || project || wiki || pagePath) {
      if (!organization || !project || !wiki || !pagePath) throw new Error("Specify --organization, --project, --wiki, and --page together");
      target = { organization, project, wiki, pagePath };
    }
    const input: unknown = JSON.parse(await fs.readFile(positional[0], "utf8"));
    json(await runAdoWiki(input, { outputDir, target, publish }));
  } else if (command === "publish-confluence") {
    const outputDir = str("out");
    if (!outputDir) throw new Error("publish-confluence requires --out PREVIEW_DIRECTORY");
    const site = str("site"), spaceId = str("space-id");
    const parentId = str("parent-id"), pageId = str("page-id"), cloudId = str("cloud-id");
    const publish = flags.has("publish");
    let target;
    if (publish || site || spaceId || parentId || pageId || cloudId) {
      if (!site || !spaceId) throw new Error("Specify --site and --space-id together");
      target = { site, spaceId, parentId, pageId, cloudId };
    }
    const input: unknown = JSON.parse(await fs.readFile(positional[0], "utf8"));
    json(await runConfluence(input, { outputDir, target, publish }));
  } else if (command === "publish-notion") {
    const outputDir = str("out");
    if (!outputDir) throw new Error("publish-notion requires --out PREVIEW_DIRECTORY");
    const parentPageId = str("parent-page-id");
    const target = parentPageId ? { parentPageId } : undefined;
    const input: unknown = JSON.parse(await fs.readFile(positional[0], "utf8"));
    json(await runNotion(input, { outputDir, target, publish: flags.has("publish") }));
  } else if (command === "summary") json(summarizeArchitectureGraph(await readArchitectureGraph(positional[0])));
  else if (command === "query") json(queryArchitectureGraph(await readArchitectureGraph(positional[0]), {
    nodeId: str("node"), search: str("search"), direction: str("direction") as "both" | undefined,
    maxDepth: num("depth"), maxNodes: num("nodes"), maxEdges: num("edges"), maxBytes: num("bytes"), includeEvidence: flags.has("evidence"),
  }));
  else if (command === "review-replay") {
    const out = str("out");
    if (!out) throw new Error("review-replay requires --out OUTPUT_DIRECTORY");
    json(await writeReplayWalkthrough(positional[0], out));
  } else if (command === "review-walkthrough") {
    const out = str("out");
    if (!out) throw new Error("review-walkthrough requires --out REVIEW.md");
    const result = await writeWalkthroughReview(positional[0], positional[1], out);
    json(result);
    if (result.conflicts.length) process.exitCode = 1;
  } else if (command === "review") {
    const out = str("out");
    if (!out) throw new Error("review requires --out REVIEW.md");
    const repository = str("github-repo"), sourceRoot = str("source-root");
    if (sourceRoot && !repository) throw new Error("--source-root requires --github-repo OWNER/REPO");
    const headRepository = str("head-github-repo");
    if (headRepository && !repository) throw new Error("--head-github-repo requires --github-repo OWNER/REPO");
    const sourceLinks = repository ? { repository, sourceRoot, headRepository } : undefined;
    const result = await writeArchitectureReview(positional[0], positional[1], out, str("title"), sourceLinks, flags.has("focus-changes"),
      { allowModelChanges: flags.has("allow-model-changes"), rulesPath: str("rules") });
    json(result);
    if (result.rules && result.rules.status !== "passed") process.exitCode = result.rules.status === "failed" ? 1 : 2;
  } else json(compareArchitectureGraphs(await readArchitectureGraph(positional[0]), await readArchitectureGraph(positional[1]), { limit: num("limit"), maxBytes: num("bytes"), allowModelChanges: flags.has("allow-model-changes") }));
  return true;
}
