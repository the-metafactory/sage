import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLensPipeline } from "../src/lenses/shape.ts";
import {
  AntigravitySubstrate,
  MAX_INPUT_BYTES,
  MAX_PART_BYTES,
  splitUtf8,
} from "../src/substrate/antigravity.ts";
import { extractFromRunOrThrow } from "../src/substrate/json/index.ts";

const ORIGINAL_ENV = { ...process.env };
const tempDirs: string[] = [];

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  delete process.env.ANTIGRAVITY_BIN;
  delete process.env.ANTIGRAVITY_MODEL;
  delete process.env.ANTIGRAVITY_TIMEOUT_MS;
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const OK = { status: "SUCCESS", response: "{\"summary\":\"ok\",\"findings\":[]}\n" };

describe("AntigravitySubstrate", () => {
  test("sends the task and the diff as one stream message with every tool denied", async () => {
    const fake = fakeAgy([OK]);
    const raw = await new AntigravitySubstrate({ bin: fake.bin, model: "config-model" }).run({
      prompt: "review this PR",
      systemPrompt: "return JSON only",
      stdin: "the diff",
      timeoutMs: 5_000,
    });

    expect(raw.exitCode).toBe(0);
    const { argv, messages } = fake.seen();
    expect(argv.slice(0, 6)).toEqual([
      "--input-format", "stream-json", "--output-format", "stream-json", "--sandbox", "--disable-slash-commands",
    ]);
    expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({
      permissions: {
        deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
      },
    });
    expect(argv.slice(-2)).toEqual(["--model", "config-model"]);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    expect(messages).toEqual([
      "System instructions:\nreturn JSON only\n\nUser task:\nreview this PR\n\nthe diff",
    ]);
  });

  test("returns the final response for lens extraction", async () => {
    const substrate = new AntigravitySubstrate({ bin: fakeAgy([OK]).bin });
    const raw = await substrate.run({ prompt: "review", timeoutMs: 5_000 });
    const { result } = extractFromRunOrThrow<{ summary: string; findings: unknown[] }>(
      raw, makeLensPipeline(substrate.jsonExtractors), substrate.name,
    );
    expect(result).toEqual({ summary: "ok", findings: [] });
  });

  test("sends a diff over the message limit in parts, without losing a byte, and the task last", async () => {
    const diff = "+const x = 'é';\n".repeat(20_000);
    const parts = Math.ceil(Buffer.byteLength(diff) / MAX_PART_BYTES);
    expect(parts).toBeGreaterThan(1);
    const fake = fakeAgy([...Array.from({ length: parts }, () => ({ status: "SUCCESS", response: "OK\n" })), OK]);

    const raw = await new AntigravitySubstrate({ bin: fake.bin }).run({
      prompt: "review this PR", stdin: diff, timeoutMs: 5_000,
    });

    expect(raw).toMatchObject({ exitCode: 0, stdout: OK.response });
    const { messages } = fake.seen();
    expect(messages).toHaveLength(parts + 1);
    const sent = messages.slice(0, -1).map((m) => m.slice(m.indexOf("\n\n") + 2)).join("");
    expect(sent === diff).toBe(true);
    expect(messages.at(-1)).toEndWith("review this PR");
  });

  test("a part without its own result fails the run", async () => {
    const raw = await new AntigravitySubstrate({ bin: fakeAgy([OK]).bin }).run({
      prompt: "review", stdin: "x".repeat(MAX_PART_BYTES + 1), timeoutMs: 5_000,
    });
    expect(raw.exitCode).toBe(1);
    expect(raw.stderr).toContain("answered 1 of 3 messages");
  });

  test.each([
    ["an error status", { status: "ERROR", response: "", error: "stopped by a hook" }, "stopped by a hook"],
    ["an expired time limit", { ...OK, finished_reason: "print_timeout" }, "print_timeout"],
    ["an empty response", { status: "SUCCESS", response: "" }, "empty response"],
  ])("exit 0 with %s is a failed run", async (_name, result, reason) => {
    const raw = await new AntigravitySubstrate({ bin: fakeAgy([result]).bin }).run({
      prompt: "review", timeoutMs: 5_000,
    });
    expect(raw.exitCode).toBe(1);
    expect(raw.stderr).toContain(reason);
  });

  test("refuses input too large to review whole, before it spawns", async () => {
    const substrate = new AntigravitySubstrate({ bin: "/nonexistent/agy" });
    await expect(
      substrate.run({ prompt: "review", stdin: "x".repeat(MAX_INPUT_BYTES), timeoutMs: 5_000 }),
    ).rejects.toThrow(/over the 1500000-byte limit/);
  });

  test("per-call model wins over env and config", async () => {
    process.env.ANTIGRAVITY_MODEL = "env-model";
    const fake = fakeAgy([OK]);
    await new AntigravitySubstrate({ bin: fake.bin, model: "config-model" }).run({
      prompt: "review", model: "call-model", timeoutMs: 5_000,
    });
    expect(fake.seen().argv.slice(-2)).toEqual(["--model", "call-model"]);
  });

  test("splitUtf8 never cuts inside a character", () => {
    const text = "aé€😀".repeat(50);
    for (const size of [4, 5, 7, 11]) {
      const parts = splitUtf8(text, size);
      expect(parts.join("")).toBe(text);
      expect(parts.every((part) => Buffer.byteLength(part) <= size)).toBe(true);
    }
  });
});

function fakeAgy(results: object[]): { bin: string; seen: () => { argv: string[]; messages: string[] } } {
  const dir = mkdtempSync(join(tmpdir(), "sage-antigravity-test-"));
  tempDirs.push(dir);
  const bin = join(dir, "agy");
  const record = join(dir, "seen.json");
  writeFileSync(bin, `#!/usr/bin/env bun
const stdin = await Bun.stdin.text();
const messages = stdin.trim().split("\\n").map((line) => JSON.parse(line).message.content);
await Bun.write(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), messages }));
console.log(JSON.stringify({ event: "init", init: {} }));
for (const result of ${JSON.stringify(results)}) console.log(JSON.stringify({ event: "result", result }));
`);
  chmodSync(bin, 0o755);
  return { bin, seen: () => JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; messages: string[] } };
}
