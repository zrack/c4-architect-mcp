import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { version } from "./version.js";
import { analyzeDirectory } from "./parsers/astParser.js";
import { summarizeArchitectureGraph } from "./model/graph.js";
import { loadWalkthrough } from "./model/walkthrough.js";
import { conflictText } from "./model/consistency.js";
import { exampleManifest } from "./renderers/document.js";

export const doctorOptions = {
  expectedVersion: z.string().trim().min(1).optional(),
  visibleTools: z.array(z.string().trim().min(1)).optional().describe("Names visible in the current host. Omit if unknown."),
  targetDir: z.string().min(1).optional().describe("Optionally test a source scan without writing files"),
  configPath: z.string().min(1).optional(),
  tsconfigPath: z.string().min(1).optional(),
  manifestPath: z.string().min(1).optional(),
};

const diagnosticSchema = z.object(doctorOptions).strict();

export async function diagnoseSetup(input: z.infer<typeof diagnosticSchema>) {
  const options = diagnosticSchema.parse(input);
  const issues: string[] = [];
  const client = new Client({ name: "c4-architect-doctor", version });
  const tools: string[] = [];
  let serverVersion: string | undefined;
  try {
    // Probe only the entry point beside this module. Never launch a command from a project config.
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL("./index.js", import.meta.url))], stderr: "ignore" }), { timeout: 15000 });
    serverVersion = client.getServerVersion()?.version;
    const listed = await client.listTools(undefined, { timeout: 15000 });
    tools.push(...listed.tools.map(tool => tool.name).sort());
    if (!tools.length || serverVersion !== version) issues.push("Unexpected server version or empty tool list. Reinstall the pinned package.");
  } catch (error) {
    issues.push("The bundled stdio server could not be verified. Check the Node installation and rebuild or reinstall. " + String(error));
  } finally { await client.close(); }
  if (Number(process.versions.node.split(".")[0]) < 22) issues.push("Use Node.js 22 or newer.");
  if (options.expectedVersion && version !== options.expectedVersion) {
    issues.push("Expected " + options.expectedVersion + " but loaded " + version + ". Check the package pin and reconnect the client.");
  }
  const missing = options.visibleTools ? tools.filter(tool => !options.visibleTools!.includes(tool)) : [];
  if (missing.length) issues.push("Client tools are missing. Check the configured package version and tool permissions, then reconnect. Use the CLI in the meantime.");
  let scan;
  if (options.targetDir) {
    try {
      const graph = await analyzeDirectory(options.targetDir, "Component",
        { configPath: options.configPath, tsconfigPath: options.tsconfigPath });
      scan = { ...summarizeArchitectureGraph(graph), tsconfig: graph.metadata.tsconfigPath ?? null,
        config: graph.metadata.configPath ?? null, diagnostics: graph.diagnostics.filter(item => item.severity !== "info").slice(0, 5) };
      if (!graph.sources.length) issues.push("No TypeScript sources found. Check the scan root.");
      if (graph.metadata.analysisStatus === "partial") issues.push("Analysis is partial. Check the reported diagnostics and TypeScript resolution settings.");
    } catch (error) { issues.push("Cannot analyze this source folder. " + String(error)); }
  } else if (options.configPath || options.tsconfigPath) issues.push("Include a source directory when testing scan configuration.");
  try {
    const { review } = await loadWalkthrough(options.manifestPath ?? exampleManifest);
    issues.push(...review.conflicts.map(conflictText));
  } catch (error) { issues.push("Cannot validate walkthrough inputs. " + String(error)); }
  return { ok: !issues.length, version, node: process.version, serverVersion, tools, toolCount: tools.length,
    client: options.visibleTools ? { checked: true, missing } : { checked: false, note: "Supply --visible-tools or visibleTools to compare a client's tool list." },
    scan, issues };
}
