import { it, expect } from "vitest";
import { ModelContext, toolManifest } from "../src/model-context.js";
import type { AggregateMessage, ResponseItem } from "../src/models/rollout.js";

function row(message: ResponseItem): AggregateMessage<ResponseItem> {
  // Deliberately identical timestamps: source ordering determines visibility.
  return { message, timestamp: 1, tokenCount: undefined, subagentThreads: [] };
}
const oldTool = { name: "one", type: "function", parameters: { type: "object" } };
const newTool = { name: "two", type: "custom", format: { type: "grammar", syntax: "lark" } };
const namespace = (...tools: unknown[]) => ({ type: "namespace", name: "ns", tools });
const declare = (...tools: unknown[]) => row({ type: "additional_tools", tools });

it("carries observed definitions across turns and applies changed and removed member hashes in order", () => {
  const first = new ModelContext([
    declare(namespace(oldTool)),
    row(toolManifest(true, { top_level_tools: { ns: "h", "ns.one": "a" } })!),
  ]);
  first.advance(2);
  const later = new ModelContext(
    [
      declare(namespace(newTool)),
      row(toolManifest(false, { top_level_tools: { "ns.one": null, "ns.two": "b" } })!),
      row(toolManifest(false, { top_level_tools: { "ns.two": "changed-without-schema" } })!),
    ],
    first.checkpoint(),
  );
  expect(later.inputs().tools).toEqual([namespace(oldTool)]);
  later.advance(2);
  expect(later.inputs().tools).toEqual([namespace(newTool)]);
  later.advance(3);
  expect(later.inputs().tools_without_recorded_schema).toEqual(["ns.two"]);
  expect(later.inputs().tools).toEqual([namespace()]);
});

it("clears obsolete context on compaction and distinguishes an unrecorded tool list from an empty one", () => {
  const ctx = new ModelContext([
    declare(oldTool),
    row({ type: "rollout_compacted", summary: "short summary" }),
    declare(),
  ]);
  expect(ctx.inputs()).not.toHaveProperty("tools");
  ctx.advance(2);
  expect(ctx.historyStart).toBe(2);
  expect(ctx.inputs()).not.toHaveProperty("tools");
  expect(ctx.inputs().context_updates).toEqual([
    expect.objectContaining({ summary: "short summary" }),
  ]);
  ctx.advance(3);
  expect(ctx.inputs().tools).toEqual([]);
});

it("does not carry a catalog into a separate thread or expose a schema from a later event", () => {
  const separate = new ModelContext([declare(oldTool)]);
  expect(separate.inputs()).not.toHaveProperty("tools");
  separate.advance(1);
  expect(separate.inputs().tools).toEqual([oldTool]);
  expect(new ModelContext([]).inputs()).toEqual({});
});
