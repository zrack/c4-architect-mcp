import { createInterface } from "node:readline";
import { z } from "zod";
import { diagramSchema, type C4Diagram } from "./diagram.js";

const answer = z.string().trim().min(1).max(300);
export const briefSchema = z.object({
  system: answer, purpose: answer, actor: answer, action: answer, web: answer.optional(), service: answer,
  request: answer, feed: answer.optional(), event: answer.optional(), store: answer.optional(), record: answer.optional(),
}).strict().superRefine((input, context) => {
  for (const [left, right] of [["feed", "event"], ["store", "record"]] as const) {
    if (!!input[left] !== !!input[right]) context.addIssue({ code: "custom", message: "Supply " + left + " and " + right + " together." });
  }
});
export type Brief = z.infer<typeof briefSchema>;

export async function askForBrief(): Promise<Brief> {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const lines = reader[Symbol.asyncIterator]();
  const ask = async (question: string, optional = false) => {
    while (true) {
      process.stderr.write(question + " ");
      const line = await lines.next();
      if (line.done) throw new Error("Incomplete answers. Run document interactively or supply --brief FILE.json.");
      if (optional && !line.value.trim()) return undefined;
      const result = answer.safeParse(line.value);
      if (result.success) return result.data;
      process.stderr.write("Please enter 1 to 300 characters.\n");
    }
  };
  try {
    const system = await ask("What is the system called?");
    const purpose = await ask("What does it do?");
    const actor = await ask("Who uses the system?");
    const action = await ask("What does this person do?");
    const web = await ask("Which web client sends requests to the service? Enter to omit.", true);
    const service = await ask("Which application service handles the request?");
    const request = await ask("What data arrives in the request?");
    const feed = await ask("Which external event source also feeds this service? Enter to omit.", true);
    const event = feed && await ask("What event does it deliver?");
    const store = await ask("Which persistent store does this service write to? Enter to omit.", true);
    const record = store && await ask("What record does it write?");
    return briefSchema.parse({ system, purpose, actor, action, web, service, request, feed, event, store, record });
  } finally { reader.close(); }
}

// Only project the exchanges supplied in the brief. No implicit return paths or protocols.
export function viewsFromBrief(input: Brief): C4Diagram[] {
  const b = briefSchema.parse(input);
  const actor = { id: "actor", label: b.actor, type: "Person" };
  const feed = b.feed ? [{ id: "feed", label: b.feed, type: "System_Ext" }] : [];
  const context = diagramSchema.parse({
    title: b.system + " · System Context", c4Level: "C4Context", caption: b.purpose,
    nodes: [actor, { id: "system", label: b.system, type: "System", description: b.purpose }, ...feed],
    relationships: [{ from: "actor", to: "system", label: b.action },
      ...(b.feed ? [{ from: "feed", to: "system", label: "Delivers " + b.event }] : [])],
  });
  const nodes = [actor, ...(b.web ? [{ id: "web", label: b.web, type: "Container" }] : []),
    { id: "service", label: b.service, type: "Container" }, ...feed,
    ...(b.store ? [{ id: "store", label: b.store, type: "ContainerDb" }] : [])];
  const routes = [
    { from: "actor", to: b.web ? "web" : "service", action: b.action, payload: b.request },
    ...(b.web ? [{ from: "web", to: "service", action: "Sends " + b.request, payload: b.request }] : []),
    ...(b.feed ? [{ from: "feed", to: "service", action: "Delivers " + b.event, payload: b.event }] : []),
    ...(b.store ? [{ from: "service", to: "store", action: "Writes " + b.record, payload: b.record }] : []),
  ];
  const container = diagramSchema.parse({ title: b.system + " · Container", c4Level: "C4Container", nodes,
    relationships: routes.map(({ from, to, action }) => ({ from, to, label: action })) });
  const flow = diagramSchema.parse({ title: b.system + " · Data Flow", c4Level: "DataFlow",
    nodes: nodes.map(node => ({ ...node, type: node.type === "Container" ? "Process"
      : node.type === "ContainerDb" ? "DataStore" : "ExternalEntity" })),
    relationships: routes.map(({ from, to, payload }) => ({ from, to, label: payload })) });
  return [context, container, flow];
}
