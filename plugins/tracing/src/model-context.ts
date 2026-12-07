import type { AggregateMessage, ResponseItem } from "./models/rollout.js";
import { isRecord } from "./utils/isRecord.js";

type Definition = Record<string, unknown>;
type Entry = { key: string; definition?: Definition; hash?: string };
export type ToolCatalog = Entry[];

function toolKey(definition: Definition): string | undefined {
  const key = definition.name ?? definition.type;
  return typeof key === "string" ? key : undefined;
}

// Read only the tool section of Codex world_state. A patch is an RFC 7386 delta,
// so absence means unchanged; null removes an entry.
export function toolManifest(full: boolean, state: Definition): ResponseItem | undefined {
  if (!full && !Object.hasOwn(state, "top_level_tools")) return;
  const section = state.top_level_tools;
  const hashes = isRecord(section) && isRecord(section.tools) ? section.tools : section;
  if (section == null) return { type: "tool_catalog_unknown" };
  if (!isRecord(hashes)) return;
  if (
    !(isRecord(section) && isRecord(section.tools)) &&
    (("exec" in hashes && isRecord(hashes.exec)) || "exec_helpers" in hashes)
  )
    return;
  const entries = Object.entries(hashes ?? {}).filter(
    (pair): pair is [string, string | null] => pair[1] === null || typeof pair[1] === "string",
  );
  return { type: "tool_manifest", full: full || section === null, entries };
}

export class ModelContext {
  private catalog = new Map<string, Entry>();
  private observed: boolean;
  private next = 0;
  private updates: Definition[] = [];
  historyStart = 0;

  constructor(
    private messages: AggregateMessage<ResponseItem>[],
    baseline?: ToolCatalog,
  ) {
    this.observed = baseline !== undefined;
    for (const entry of baseline ?? []) this.catalog.set(entry.key, entry);
  }

  private declare(definition: Definition, prefix = "") {
    const name = toolKey(definition);
    if (!name) return;
    const key = prefix + name;
    if (definition.type === "namespace" && Array.isArray(definition.tools)) {
      const { tools, ...header } = definition;
      this.catalog.set(key, { key, definition: header });
      for (const member of tools) if (isRecord(member)) this.declare(member, key + ".");
    } else {
      this.catalog.set(key, { key, definition });
    }
  }

  advance(end: number) {
    while (this.next < end) {
      const { message } = this.messages[this.next++];
      switch (message.type) {
        case "additional_tools":
          if (Array.isArray(message.tools)) {
            this.observed = true;
            for (const definition of message.tools)
              if (isRecord(definition)) this.declare(definition);
          }
          break;
        case "tool_catalog_unknown":
          this.catalog.clear();
          this.observed = false;
          break;
        case "tool_manifest": {
          this.observed = true;
          const previous = this.catalog;
          const next = message.full ? new Map<string, Entry>() : new Map(previous);
          for (const [key, hash] of message.entries) {
            if (hash === null) next.delete(key);
            else {
              const old = previous.get(key);
              const definition =
                old?.hash === undefined || old.hash === hash ? old?.definition : undefined;
              next.set(key, { key, hash, definition });
            }
          }
          this.catalog = next;
          break;
        }
        case "rollout_compacted":
          this.catalog.clear();
          this.observed = false;
          this.historyStart = this.next;
          this.updates = [
            { type: "compacted", summary: message.summary, history: "subsequent recorded items" },
          ];
          break;
        case "configuration_update":
          this.updates.push({ type: message.type, reasoning: message.reasoning });
          break;
        case "recorded_context":
          this.updates.push({ type: "user_context", content: message.content });
          break;
      }
    }
  }

  checkpoint(): ToolCatalog | undefined {
    return this.observed ? Array.from(this.catalog.values()) : undefined;
  }

  inputs(): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (this.updates.length) fields.context_updates = [...this.updates];
    if (!this.observed) return fields;
    const members = new Map<string, Definition[]>();
    const tools: Definition[] = [];
    const unresolved: string[] = [];
    for (const { key, definition } of this.catalog.values()) {
      if (!definition) {
        unresolved.push(key);
        continue;
      }
      const dot = key.indexOf(".");
      if (dot < 0) tools.push(definition);
      else {
        const group = key.slice(0, dot);
        if (!members.has(group)) members.set(group, []);
        members.get(group)!.push(definition);
      }
    }
    fields.tools = tools.map((tool) =>
      tool.type === "namespace" ? { ...tool, tools: members.get(String(tool.name)) ?? [] } : tool,
    );
    for (const [name, definitions] of members) {
      if (!this.catalog.get(name)?.definition)
        for (const member of definitions) unresolved.push(name + "." + toolKey(member));
    }
    if (unresolved.length) fields.tools_without_recorded_schema = unresolved;
    fields.tool_source = "codex_rollout";
    return fields;
  }
}
