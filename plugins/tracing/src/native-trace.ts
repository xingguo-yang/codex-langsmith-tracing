import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";
import type { Session, TokenCount } from "./models/rollout.js";
import { homeDirectory } from "./utils/home.js";
import { isRecord } from "./utils/isRecord.js";
import { defaultPrivacyPath, savedTurnMode } from "./tracing-policy.js";

type Fields = Record<string, unknown>;
export interface NativeCall {
  id: string;
  model: string;
  start: number;
  end?: number;
  inputs: Fields;
  outputs?: Fields;
  usage?: TokenCount;
  error?: string;
}

const limit = 64 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function boundedFile(file: string) {
  if (statSync(file).size > limit) throw Error("Trace file exceeds reader budget");
  return readFileSync(file);
}

// A live shard is flushed after a record, but its Zstandard frame may still be open.
function shardRecords(file: string) {
  const data = zlib.zstdDecompressSync(boundedFile(file), {
    finishFlush: zlib.constants.ZSTD_e_flush,
    maxOutputLength: limit,
  });
  const records = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 10 <= data.length) {
    const idLength = data.readUInt16LE(offset);
    const length = Number(data.readBigUInt64LE(offset + 2));
    const idStart = offset + 10;
    const body = idStart + idLength;
    if (!Number.isSafeInteger(length) || body + length > data.length) break;
    records.set(data.toString("utf8", idStart, body), data.subarray(body, body + length));
    offset = body + length;
  }
  return records;
}

function payloadReader(directory: string) {
  let shard: unknown;
  let records = new Map<string, Buffer>();
  function bytes(ref: unknown): string {
    if (
      !isRecord(ref) ||
      ref.capture ||
      !Number.isSafeInteger(ref.shard) ||
      typeof ref.raw_payload_id !== "string"
    )
      throw Error("Incomplete capture");
    if (shard !== ref.shard) {
      records = shardRecords(
        join(directory, "payloads", String(ref.shard).padStart(6, "0") + ".zst"),
      );
      shard = ref.shard;
    }
    const body = records.get(ref.raw_payload_id);
    if (!body) throw Error("Missing trace record");
    const text = body.toString("utf8");
    if (!Array.isArray(ref.parts) || !ref.parts.length) return text;
    const fragments: string[] = JSON.parse(text);
    if (fragments.length !== ref.parts.length + 1) throw Error("Incomplete trace layout");
    const chunks = [fragments[0]];
    let length = body.length;
    for (const [index, child] of ref.parts.entries()) {
      const value = bytes(child);
      length += Buffer.byteLength(value);
      if (length > limit) throw Error("Trace record exceeds reader budget");
      chunks.push(value, fragments[index + 1]);
    }
    return chunks.join("");
  }
  return (ref: unknown): Fields | undefined => {
    try {
      const value: unknown = JSON.parse(bytes(ref), (key, value) =>
        key === "encrypted_content" ? undefined : value,
      );
      return isRecord(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
}

function readTurn(directory: string, session: string, turn: string, turnNumber: number) {
  const read = payloadReader(directory);
  const calls = new Map<string, NativeCall>();
  const turns = new Set<string>();
  for (const line of boundedFile(join(directory, "trace.jsonl")).toString("utf8").split("\n")) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.schema_version !== 3 || event.thread_id !== session) continue;
    const p = event.payload;
    if (p.type === "codex_turn_started") turns.add(event.codex_turn_id);
    if (event.codex_turn_id !== turn) continue;
    if (p.type === "inference_started") {
      // A request may replay earlier turns. Only use it when that history was traceable.
      if (
        turns.size !== turnNumber ||
        [...turns].some((id) => savedTurnMode(defaultPrivacyPath(), session, id) !== "full")
      )
        return;
      if (typeof p.inference_call_id !== "string" || !uuid.test(p.inference_call_id)) return;
      const request = read(p.request_payload);
      if (!request) return;
      calls.set(p.inference_call_id, {
        id: p.inference_call_id,
        model: p.model,
        start: event.wall_time_unix_ms,
        inputs: request,
      });
    }
    const call = calls.get(p.inference_call_id);
    if (
      call &&
      ["inference_completed", "inference_failed", "inference_interrupted"].includes(p.type)
    ) {
      call.end = event.wall_time_unix_ms;
      call.error = p.error ?? (p.type === "inference_interrupted" ? "Interrupted" : undefined);
      call.outputs = read(p.response_payload ?? p.partial_response_payload);
      if (isRecord(call.outputs?.token_usage)) call.usage = call.outputs.token_usage;
    }
  }
  return calls.size && [...calls.values()].every((c) => c.end !== undefined)
    ? [...calls.values()]
    : undefined;
}

export function nativeCalls(session: Session | undefined, turn?: string, turnNumber?: number) {
  if (
    !session ||
    !turn ||
    !turnNumber ||
    session.is_subagent ||
    session.forked_from_id ||
    !uuid.test(session.session_id)
  )
    return;
  const root =
    process.env.CODEX_ROLLOUT_TRACE_ROOT ?? join(homeDirectory(), ".codex", "rollout-traces");
  try {
    const directories = readdirSync(root, { withFileTypes: true });
    for (const dir of directories) {
      if (!dir.isDirectory() || !dir.name.endsWith("-" + session.session_id)) continue;
      const calls = readTurn(join(root, dir.name), session.session_id, turn, turnNumber);
      if (calls) return calls;
    }
  } catch {
    // Unsupported versions, recorder failures and partial frames retain transcript tracing.
  }
}
