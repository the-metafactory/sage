import { TEXT_EXTRACTORS } from "./json/extractors.ts";
import { spawnSubstrateFor } from "./spawn.ts";
import type {
  Substrate,
  SubstrateRunOptions,
  SubstrateRunResult,
} from "./types.ts";

/**
 * Antigravity CLI substrate — wraps `agy` in headless mode.
 *
 * Input goes in as `--input-format stream-json` messages, because `agy -p`
 * ignores stdin. `agy` (1.5.32) also cuts every message after about 190 KB
 * and still reports SUCCESS, so larger input is sent as several messages of
 * one session and the task comes last. Each message must come back with a
 * successful result, or the run fails.
 *
 * Everything a lens needs is in its input, so commands, file access, web
 * access and MCP tools are denied through session-only settings.
 *
 * Per-process knobs:
 *   - `ANTIGRAVITY_BIN`        (binary path; default `agy`)
 *   - `ANTIGRAVITY_MODEL`      (model slug from `agy models`; default: the
 *     operator's own `agy` setting)
 *   - `ANTIGRAVITY_TIMEOUT_MS` (default timeout)
 */

/** Bytes of input per message, below the size where `agy` starts to cut. */
export const MAX_PART_BYTES = 150_000;

/** Input beyond this is refused: 600 KB is the largest input that a live run has shown to arrive whole. */
export const MAX_INPUT_BYTES = 600_000;

const NO_TOOLS_SETTINGS = JSON.stringify({
  permissions: {
    deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
  },
});

export interface AntigravitySubstrateConfig {
  /** Default `agy` binary on PATH; override for pinned installs. */
  bin?: string;
  /** Default model passed via `--model`. */
  model?: string;
}

export class AntigravitySubstrate implements Substrate {
  readonly name = "antigravity" as const;
  readonly displayName = "Antigravity CLI";
  readonly jsonExtractors = TEXT_EXTRACTORS;
  readonly envRequirements = {
    namespaces: ["ANTIGRAVITY_", "AGY_"],
    keys: [],
  } as const;

  constructor(private readonly cfg: AntigravitySubstrateConfig = {}) {}

  get bin(): string {
    return process.env.ANTIGRAVITY_BIN ?? this.cfg.bin ?? "agy";
  }

  async run(opts: SubstrateRunOptions): Promise<SubstrateRunResult> {
    const model = opts.model ?? process.env.ANTIGRAVITY_MODEL ?? this.cfg.model;
    const messages = buildMessages(opts);
    const args = [
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--sandbox",
      "--disable-slash-commands",
      "--settings", NO_TOOLS_SETTINGS,
    ];
    if (model) args.push("--model", model);

    const raw = await spawnSubstrateFor({
      substrate: this,
      bin: this.bin,
      args,
      opts: {
        ...opts,
        stdin: messages
          .map((content) => `${JSON.stringify({ event: "user", message: { content } })}\n`)
          .join(""),
      },
    });
    return readOutcome(raw, messages.length);
  }
}

function buildMessages(opts: SubstrateRunOptions): string[] {
  const task = opts.systemPrompt
    ? ["System instructions:", opts.systemPrompt, "", "User task:", opts.prompt].join("\n")
    : opts.prompt;
  const input = opts.stdin ?? "";
  const total = Buffer.byteLength(task) + Buffer.byteLength(input);
  if (total > MAX_INPUT_BYTES) {
    throw new Error(`antigravity input is ${total} bytes, over the ${MAX_INPUT_BYTES}-byte limit`);
  }
  if (Buffer.byteLength(task) > MAX_PART_BYTES) {
    throw new Error(`antigravity prompt is over the ${MAX_PART_BYTES}-byte message limit`);
  }
  if (input === "") return [task];
  if (total <= MAX_PART_BYTES) return [`${task}\n\n${input}`];

  const parts = splitUtf8(input, MAX_PART_BYTES);
  return [
    ...parts.map((part, i) =>
      `Input part ${i + 1} of ${parts.length}. The task follows after the last part. Reply only with OK.\n\n${part}`),
    `The ${parts.length} input parts above are one continuous text, cut only for transport. Use all of them for this task.\n\n${task}`,
  ];
}

/** Cut `text` into pieces of at most `maxBytes`, never inside a character. */
export function splitUtf8(text: string, maxBytes: number): string[] {
  const bytes = Buffer.from(text, "utf8");
  const parts: string[] = [];
  let start = 0;
  while (start < bytes.length) {
    let end = Math.min(start + maxBytes, bytes.length);
    while (end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    parts.push(bytes.toString("utf8", start, end));
    start = end;
  }
  return parts;
}

interface TurnResult {
  status?: unknown;
  response?: unknown;
  error?: unknown;
  finished_reason?: unknown;
}

/**
 * The last turn's response as plain text. `agy` can exit 0 on a run that did
 * not finish, so its own result records decide, and a run without one
 * successful result per message becomes a failed one.
 */
function readOutcome(raw: SubstrateRunResult, expected: number): SubstrateRunResult {
  const results = raw.stdout.split("\n").flatMap((line) => {
    const result = parseResult(line);
    return result === undefined ? [] : [result];
  });
  const bad = results.find((r) => r.status !== "SUCCESS" || r.finished_reason !== undefined);
  const last = results.at(-1);

  let failure: string | undefined;
  if (bad !== undefined) {
    failure = `antigravity ended with ${String(bad.status)}: ${String(bad.error ?? bad.finished_reason ?? "no reason given")}`;
  } else if (results.length !== expected) {
    failure = `antigravity answered ${results.length} of ${expected} messages`;
  } else if (typeof last?.response !== "string" || last.response.trim() === "") {
    failure = "antigravity returned an empty response";
  }

  const stdout = typeof last?.response === "string" ? last.response : "";
  if (failure === undefined) return { ...raw, stdout };
  return {
    ...raw,
    stdout,
    stderr: [failure, raw.stderr].filter(Boolean).join("\n"),
    exitCode: raw.exitCode === 0 ? 1 : raw.exitCode,
  };
}

function parseResult(line: string): TurnResult | undefined {
  if (!line.includes('"result"')) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof record !== "object" || record === null) return undefined;
  if (!("event" in record) || record.event !== "result" || !("result" in record)) return undefined;
  return typeof record.result === "object" && record.result !== null ? record.result : undefined;
}
