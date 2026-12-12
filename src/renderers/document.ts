import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { briefSchema, viewsFromBrief, type Brief } from "../model/brief.js";
import { conflictText } from "../model/consistency.js";
import { loadWalkthrough } from "../model/walkthrough.js";
import { formatAdoWikiPreview, writeAdoWikiPreview } from "../publishers/adoWikiPreview.js";
import { formatConfluencePreview, writeConfluencePreview } from "../publishers/confluencePreview.js";
import { formatNotionPreview, writeNotionPreview } from "../publishers/notionPreview.js";
import { wikiDocumentSchema, renderWikiDiagrams } from "../publishers/wikiDiagrams.js";
import { writeRenderedArtifacts, renderDrawioArtifacts } from "./artifacts.js";
import { markdownText as text } from "./sourceLinks.js";

export const exampleManifest = fileURLToPath(new URL("../../examples/three-tier-kafka-oracle/walkthrough.json", import.meta.url));
export const documentOptions = {
  outputDirectory: z.string().trim().min(1).describe("New directory for local documentation"),
  manifestPath: z.string().trim().min(1).optional().describe("Existing walkthrough.json with referenced models"),
  brief: briefSchema.optional().describe("Guided answers for a web or service-based system"),
  example: z.boolean().optional().describe("Use the bundled seven-view Kafka walkthrough"),
};

function fromBrief(brief: Brief) {
  const diagrams = viewsFromBrief(brief);
  const views = diagrams.map(diagram => ({ id: diagram.c4Level, title: diagram.title }));
  const questions = ["Which request or response paths still need confirmation?",
    "Which protocols and service boundaries need verification?"];
  if (brief.feed) questions.push("Who acknowledges an event and how are retries handled?");
  if (brief.store) questions.push("How do we verify a successful write and recover from a failed write?");
  // Keep every claim tied to a real node or directed edge in the generated models.
  const claims = [
    { id: "actor", statement: "User", value: brief.actor, node: "actor" },
    { id: "service", statement: "Request handler", value: brief.service, node: "service" },
    { id: "feed", statement: "Incoming event source", value: brief.feed, node: "feed" },
    { id: "store", statement: "Write destination", value: brief.store, node: "store" },
  ].flatMap(({ id, statement, value, node }) => !value ? [] : [{
    id, kind: "fact", statement, value, evidence: diagrams.flatMap(diagram =>
      diagram.nodes.some(item => item.id === node)
        ? [{ view: diagram.c4Level, node, meaning: statement + " supplied in the brief." }] : []),
  }]);
  return { diagrams, manifest: { schemaVersion: 1, title: brief.system, views, claims,
    questions: questions.map((question, i) => ({ id: "q" + (i + 1), question, views: views.map(view => view.id) })) } };
}

async function fromManifest(filename: string) {
  const { manifest, diagrams, review } = await loadWalkthrough(filename);
  if (review.conflicts.length) throw new Error("Resolve cross-view conflicts before generating documents. " +
    review.conflicts.map(conflictText).join("\n"));
  return { manifest, diagrams: [...diagrams.values()] };
}

const documentSchema = z.object(documentOptions).strict();

export async function generateDocuments(input: z.infer<typeof documentSchema>) {
  const { outputDirectory, manifestPath, brief, example } = documentSchema.parse(input);
  if ([manifestPath, brief, example].filter(Boolean).length !== 1) throw new Error("Choose one walkthrough manifest, brief or bundled example.");
  const { manifest, diagrams } = brief ? fromBrief(brief) : await fromManifest(manifestPath ?? exampleManifest);
  if (diagrams.length > 7) throw new Error("A page supports up to seven views. Select a smaller walkthrough.");
  const document = wikiDocumentSchema.parse({ title: manifest.title, description: brief?.purpose ?? "Architecture walkthrough", diagrams });
  const directory = path.resolve(outputDirectory);
  await fs.mkdir(path.dirname(directory), { recursive: true });
  // Reserve a new directory. Never mix a prior run with a new set of images.
  await fs.mkdir(directory).catch(error => {
    if (error.code === "EEXIST") throw new Error("Output already exists. Choose a new directory for this run.");
    throw error;
  });
  const save = (name: string, value: unknown) => fs.writeFile(path.join(directory, name), JSON.stringify(value, null, 2) + "\n");
  const lines = ["# " + text(manifest.title), "", text(document.description ?? ""), "",
    "Draft from supplied design inputs. Confirm actual runtime behavior with the service owners.", "",
    "[Editable walkthrough](walkthrough.json) · [Page input](page.json)", "", "## Views", ""];
  if (brief) await save("brief.json", brief);
  const views: { id: string; title: string; model: string }[] = [];
  // Render once per view. All three preview formats use these exact PNG bytes.
  const rendered = await renderWikiDiagrams(document, async (diagram, i, compact) => {
    const name = String(i + 1).padStart(2, "0") + "-" + diagram.c4Level;
    const view = { ...manifest.views[i], model: name + ".json" };
    views.push(view);
    await save(view.model, diagram);
    await writeRenderedArtifacts(diagram, compact, path.join(directory, name + ".md"));
    await renderDrawioArtifacts(diagram, path.join(directory, name + ".drawio"));
    lines.push(`### ${text(view.title)}`, "", `![${text(view.title)}](${name}.png)`, "",
      `[Interactive](${name}.html) · [Relationships](${name}.md) · [SVG](${name}.svg) · [Draw.io](${name}.drawio) · [JSON](${view.model})`, "");
  });
  await save("walkthrough.json", { ...manifest, views });
  await save("page.json", document);
  if (manifest.claims.length) {
    lines.push("## Recorded claims", "");
    for (const claim of manifest.claims) lines.push(`- **${claim.kind}** · ${text(claim.statement)} — ${text(claim.value)}`);
  }
  if (manifest.questions.length) lines.push("", "## Open questions", "", ...manifest.questions.map(q => "- " + text(q.question)));
  lines.push("", "## Local previews", "");
  await writeAdoWikiPreview(formatAdoWikiPreview(rendered), path.join(directory, "ado-wiki"));
  await writeConfluencePreview(formatConfluencePreview(rendered), path.join(directory, "confluence"));
  await writeNotionPreview(formatNotionPreview(rendered), path.join(directory, "notion"));
  lines.push("- [Azure DevOps Wiki](ado-wiki/index.html)", "- [Confluence](confluence/index.html)", "- [Notion](notion/index.html)");
  const markdown = path.join(directory, "README.md");
  await fs.writeFile(markdown, lines.join("\n") + "\n");
  return { markdown, manifest: path.join(directory, "walkthrough.json"), page: path.join(directory, "page.json"),
    views: views.length, questions: manifest.questions.length, published: false };
}
