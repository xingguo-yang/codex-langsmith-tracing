import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { nativeCalls } from "../src/native-trace.js";
import type { Session } from "../src/models/rollout.js";

const session = { session_id: "01234567-1234-1234-1234-000000000001" } as Session;
const turn = "turn-two";
const call = "01234567-1234-1234-1234-000000000002";
let root: string;
afterEach(() => {
  vi.unstubAllEnvs();
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture(prior: string) {
  root = mkdtempSync(join(tmpdir(), "native-trace-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("CODEX_ROLLOUT_TRACE_ROOT", root);
  mkdirSync(join(root, ".codex"));
  writeFileSync(
    join(root, ".codex/langsmith_state_privacy.json"),
    JSON.stringify({
      version: 1,
      threads: { [session.session_id]: { turns: { first: prior, [turn]: "full" } } },
    }),
  );
  const directory = join(root, "trace-sample-" + session.session_id);
  mkdirSync(join(directory, "payloads"), { recursive: true });
  const ref = (id: string) => ({ shard: 1, raw_payload_id: id });
  const body = (id: string, value: unknown) => {
    const data = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(10);
    header.writeUInt16LE(id.length);
    header.writeBigUInt64LE(BigInt(data.length), 2);
    return Buffer.concat([header, Buffer.from(id), data]);
  };
  const input = [{ type: "function_call_output", call_id: "call-1", output: "ok" }];
  const history = { type: "message", role: "user", content: "hello" };
  const request = { type: "response.create", previous_response_id: "resp-1", input };
  const shard = Buffer.concat([
    body("request", request),
    body("layout", ['{"input":[', '],"tools":[]}']),
    body("item", history),
    body("response", { output_items: [] }),
  ]);
  writeFileSync(join(directory, "payloads/000001.zst"), zstdCompressSync(shard));
  const event = (id: string, payload: unknown) =>
    JSON.stringify({
      thread_id: session.session_id,
      schema_version: 3,
      codex_turn_id: id,
      wall_time_unix_ms: 100,
      payload,
    });
  writeFileSync(
    join(directory, "trace.jsonl"),
    [
      event("first", { type: "codex_turn_started" }),
      event(turn, { type: "codex_turn_started" }),
      event(turn, {
        type: "inference_started",
        model: "m",
        inference_call_id: call,
        request_payload: ref("request"),
        prepared_prompt_payload: { ...ref("layout"), parts: [ref("item")] },
      }),
      event(turn, {
        type: "inference_completed",
        inference_call_id: call,
        response_payload: ref("response"),
      }),
    ].join("\n"),
  );
  return { request, history };
}

it("keeps incremental wire input separate from assembled prepared history", () => {
  const { request } = fixture("full");
  expect(nativeCalls(session, turn, 2)?.[0]?.inputs).toEqual(request);
});

it("does not upload replayed history after a muted turn or from a fork", () => {
  fixture("metadata");
  expect(nativeCalls(session, turn, 2)).toBeUndefined();
  expect(nativeCalls({ ...session, forked_from_id: "parent" }, turn, 2)).toBeUndefined();
});
