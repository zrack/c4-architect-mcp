#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { analyzeDirectory } from "./parsers/astParser.js";
import { compareArchitectureGraphs, queryArchitectureGraph, readArchitectureGraph, summarizeArchitectureGraph, writeArchitectureGraph } from "./model/graph.js";
import { graphFocusSchema } from "./model/neighborhood.js";
import { diagramSchema } from "./model/diagram.js";
import { renderArchitectureGraph, renderArtifacts, renderDrawioArtifacts, renderDrawioGraph, renderStructurizrArtifacts } from "./renderers/artifacts.js";
import { structurizrDiagramSchema, structurizrWorkspaceSchema } from "./renderers/structurizr.js";
import { runAdoWiki } from "./publishers/adoWiki.js";
import { adoWikiDocumentSchema } from "./publishers/adoWikiPreview.js";
import { adoWikiTargetSchema } from "./publishers/adoWikiTransport.js";
import { runConfluence } from "./publishers/confluence.js";
import { confluenceTargetSchema } from "./publishers/confluenceTransport.js";
import { runNotion } from "./publishers/notion.js";
import { notionTargetSchema } from "./publishers/notionTransport.js";
import { wikiDocumentSchema } from "./publishers/wikiDiagrams.js";
import { runCli } from "./cli.js";
import { explainFile } from "./renderers/explainFile.js";
import { writeWalkthroughReview } from "./renderers/walkthroughReview.js";
import { writeReplayWalkthrough } from "./renderers/replayWalkthrough.js";
import { fileImpact, fileImpactLimits } from "./renderers/fileImpact.js";
import { documentOptions, generateDocuments } from "./renderers/document.js";
import { checkArchitectureRules } from "./renderers/rules.js";
import { diagnoseSetup, doctorOptions } from "./doctor.js";
import { version } from "./version.js";

const server = new McpServer({ name: "c4-architect-mcp", version });
const textResult = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] });

server.tool("diagnose_setup",
  "Check the installed Node and server versions, actual stdio tool list, optional visible client tools, walkthrough inputs and an optional local TypeScript scan.",
  doctorOptions, async options => {
    const result = await diagnoseSetup(options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("generate_architecture_docs",
  "Generate an offline documentation folder with editable diagrams, Markdown, and three page previews. Supply a brief, a manifestPath or example: true.",
  documentOptions, async options => {
    const result = await generateDocuments(options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("check_architecture_rules",
  "Check forbidden direct dependencies against a saved Component graph and a local JSON rule set. Returns passed, failed or incomplete with source evidence.",
  { graphPath: z.string().min(1), rulesPath: z.string().min(1), outputPath: z.string().min(1).optional() },
  async ({ graphPath, rulesPath, outputPath }) => {
    const result = await checkArchitectureRules(graphPath, rulesPath, outputPath);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("review_replay_walkthrough",
  "Simulate success, a failed Oracle write, and restart after commit for two Kafka bridge placements. Save the six traces, checkpoint owners, Dynamic diagrams, and side-by-side comparisons.",
  {
    scenarioPath: z.string().min(1).describe("Local replay scenario JSON with one event and a bridge acknowledgment contract"),
    outputDirectory: z.string().min(1).describe("Destination directory for the Markdown report, editable models, traces, and images"),
  }, async ({ scenarioPath, outputDirectory }) => {
    const result = await writeReplayWalkthrough(scenarioPath, outputDirectory);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("review_architecture_walkthrough",
  "Compare a scenario with an authored architecture walkthrough. Trace changes to the affected diagrams and save a Markdown report with model evidence and open questions.",
  {
    manifestPath: z.string().min(1).describe("Local walkthrough manifest JSON, with paths to its diagram models"),
    scenarioPath: z.string().min(1).describe("Local scenario JSON containing claim changes and question answers"),
    outputPath: z.string().min(1).describe("Destination for the Markdown report ending in .md"),
  }, async ({ manifestPath, scenarioPath, outputPath }) => {
    const result = await writeWalkthroughReview(manifestPath, scenarioPath, outputPath);
    return { ...textResult(result), structuredContent: result };
  });

const fileReportInputs = {
  targetDir: z.string().min(1).describe("Directory containing the source to scan"),
  file: z.string().min(1).describe("Scan-relative source path or unique filename"),
  outputPath: z.string().min(1).describe("Destination for the Markdown report ending in .md"),
  tsconfigPath: z.string().optional(),
  repository: z.string().optional().describe("GitHub owner/repo for source links, with commit"),
  commit: z.string().optional().describe("Full 40-character SHA of the scanned source for GitHub links"),
  sourceRoot: z.string().optional().describe("Path from the repository root to targetDir for GitHub links"),
  maxNodes: graphFocusSchema.shape.maxNodes.optional().describe("Maximum files or nodes in the diagram, including the selected file. Default 25."),
};

server.tool("explain_architecture_file",
  "Scan local TypeScript/TSX and explain one file's direct incoming and outgoing dependencies. Writes a focused diagram and a Markdown report with source locations and resolution diagnostics.",
  {
    ...fileReportInputs,
    maxEdges: graphFocusSchema.shape.maxEdges.optional(),
  }, async ({ targetDir, file, outputPath, ...options }) => {
    const result = await explainFile(targetDir, file, outputPath, options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("analyze_file_impact",
  "Find TypeScript/TSX files that depend on a selected file directly or through other imports. Write a focused diagram and Markdown report with the shortest observed import paths, source locations, and any scan or display limits.",
  {
    ...fileReportInputs,
    maxDepth: fileImpactLimits.shape.maxDepth.optional().describe("Maximum import hops to trace, default 3"),
  }, async ({ targetDir, file, outputPath, ...options }) => {
    const result = await fileImpact(targetDir, file, outputPath, options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("analyze_architectural_boundaries",
  "Locally parses TypeScript/TSX dependencies with source evidence, inferred or declared C4 mappings, and diagnostics. Save a graph and return a summary to keep the response small.",
  {
    targetDir: z.string().describe("Directory to scan"), c4Level: z.enum(["Context", "Container", "Component"]),
    scope: z.string().trim().min(1).max(256).optional().describe("Stable scan scope shared by both checkouts"),
    configPath: z.string().optional().describe("Explicit JSON boundary configuration path"),
    tsconfigPath: z.string().optional().describe("TypeScript resolution configuration; read as data"),
    outputPath: z.string().optional().describe("Save canonical versioned graph JSON"),
    responseMode: z.enum(["graph", "summary"]).default("graph"),
  }, async ({ targetDir, c4Level, configPath, tsconfigPath, scope, outputPath, responseMode }) => {
    if (responseMode === "summary" && !outputPath) throw new Error("summary mode requires outputPath so the complete graph remains available");
    const graph = await analyzeDirectory(path.resolve(targetDir), c4Level, { configPath, tsconfigPath, scope });
    if (outputPath) { await fs.mkdir(path.dirname(path.resolve(outputPath)), { recursive: true }); await writeArchitectureGraph(outputPath, graph); }
    return textResult(responseMode === "summary" ? { ...summarizeArchitectureGraph(graph), graphPath: path.resolve(outputPath!) } : graph);
  });

server.tool("get_architecture_summary", "Read counts and analysis status from a saved, validated architecture graph.",
  { graphPath: z.string() }, async ({ graphPath }) => textResult(summarizeArchitectureGraph(await readArchitectureGraph(graphPath))));

server.tool("query_architecture_graph", "Read a bounded neighborhood or search result from a saved graph. Returns truncation flags; source evidence is opt-in.",
  {
    graphPath: z.string(), nodeId: z.string().optional(), search: z.string().max(500).optional(),
    direction: z.enum(["incoming", "outgoing", "both"]).default("both"), maxDepth: z.number().int().min(0).max(5).default(1),
    maxNodes: z.number().int().min(1).max(100).default(25), maxEdges: z.number().int().min(0).max(200).default(50),
    includeEvidence: z.boolean().default(false), maxBytes: z.number().int().min(2048).max(64000).default(16000),
  }, async ({ graphPath, ...options }) => textResult(queryArchitectureGraph(await readArchitectureGraph(graphPath), options)));

server.tool("compare_architecture_graphs", "Compare two saved graphs at the same abstraction level. Reports full change counts with bounded detail; timestamps and scan-root location do not create changes.",
  { beforePath: z.string(), afterPath: z.string(),
    allowModelChanges: z.boolean().optional().describe("Explicitly inspect different settings after reviewing the mismatch."), limit: z.number().int().min(1).max(100).default(25), maxBytes: z.number().int().min(2048).max(64000).default(16000) },
  async ({ beforePath, afterPath, ...options }) => textResult(compareArchitectureGraphs(await readArchitectureGraph(beforePath), await readArchitectureGraph(afterPath), options)));

server.tool("render_architecture_graph", "Render a saved graph or a focused node neighborhood as a compact C4 image and Mermaid source, or as editable Draw.io XML with format drawio.",
  { graphPath: z.string(), title: z.string().optional(), outputPath: z.string().optional(),
    format: z.enum(["compact", "drawio"]).optional().describe("Use .md for compact artifacts or .drawio for Draw.io"),
    focus: graphFocusSchema.optional().describe("Render only a node and its neighbors. Use query_architecture_graph to find the node ID.") },
  async ({ graphPath, format, ...options }) => {
    const graph = await readArchitectureGraph(graphPath);
    return format === "drawio" ? renderDrawioGraph(graph, options) : renderArchitectureGraph(graph, options);
  });

server.tool("render_c4_mermaid",
  "Render an authored C4 view or a DataFlow diagram. C4 views include Context, Container, Component, Deployment, Dynamic, System Landscape, and Code. For DataFlow use ExternalEntity, Process, and DataStore nodes and label each arrow with the data transferred. Returns a compact PNG and Mermaid source. With outputPath saves Markdown, SVG, PNG and interactive HTML.",
  {
    ...diagramSchema.shape,
    outputPath: z.string().optional().describe("Markdown destination ending in .md"),
  }, async ({ outputPath, ...diagram }) => renderArtifacts(diagram, outputPath));

server.tool("render_c4_drawio",
  "Render an authored C4 view or DataFlow diagram as editable Draw.io XML with native shapes, deployment groups, and connector labels.",
  {
    ...diagramSchema.shape,
    outputPath: z.string().optional().describe("Draw.io destination ending in .drawio"),
  }, async ({ outputPath, ...diagram }) => renderDrawioArtifacts(diagram, outputPath));

server.tool("render_structurizr_dsl",
  "Render authored Context, Container, Component, or Deployment diagrams as an editable Structurizr DSL workspace.",
  {
    input: z.union([structurizrDiagramSchema, structurizrWorkspaceSchema]).describe("One authored diagram or a workspace with up to four views"),
    outputPath: z.string().optional().describe("Workspace destination ending in .dsl"),
  }, async ({ input, outputPath }) => renderStructurizrArtifacts(input, outputPath));

server.tool("publish_to_ado_wiki",
  "Build a local Azure DevOps Wiki preview with PNG attachments. Publish only with publish: true and an explicit target. Credentials come from the environment.",
  {
    input: adoWikiDocumentSchema,
    outputDir: z.string().min(1).describe("Directory for page.md, index.html, and PNG attachments"),
    target: adoWikiTargetSchema.optional(),
    publish: z.boolean().optional().describe("Write to the supplied Azure DevOps Wiki target. Omit for an offline preview."),
  }, async ({ input, ...options }) => {
    const result = await runAdoWiki(input, options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("publish_to_confluence",
  "Build a local Confluence Cloud page preview with PNG attachments and storage XHTML. Set publish: true and an explicit target to publish. Credentials come from the environment.",
  {
    input: wikiDocumentSchema,
    outputDir: z.string().min(1).describe("Directory for page.storage.xhtml, index.html, and PNG attachments"),
    target: confluenceTargetSchema.optional().describe("Cloud site and space ID, plus an optional parent ID for a new page or page ID for an update"),
    publish: z.boolean().optional().describe("Write to Confluence Cloud. Omit for an offline preview."),
  }, async ({ input, ...options }) => {
    const result = await runConfluence(input, options);
    return { ...textResult(result), structuredContent: result };
  });

server.tool("publish_to_notion",
  "Build a local Notion page preview with PNGs and a page manifest. Set publish: true and a parent page ID to create a child page with native images. Credentials come from the environment.",
  {
    input: wikiDocumentSchema,
    outputDir: z.string().min(1).describe("Directory for index.html, page.json, and PNGs"),
    target: notionTargetSchema.optional().describe("Notion parent page ID for the new child page"),
    publish: z.boolean().optional().describe("Create a child page in Notion. Omit for an offline preview."),
  }, async ({ input, ...options }) => {
    const result = await runNotion(input, options);
    return { ...textResult(result), structuredContent: result };
  });

async function main() {
  if (await runCli(process.argv.slice(2))) return;
  await server.connect(new StdioServerTransport());
}
main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
