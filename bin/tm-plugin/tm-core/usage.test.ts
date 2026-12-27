import { assertEquals } from "jsr:@std/assert";
import {
  claudeModUsage,
  claudeUsage,
  codexUsage,
  copilotUsage,
  UNKNOWN_USAGE,
} from "./usage.ts";

const jsonl = (...entries: unknown[]) =>
  entries.map((e) => JSON.stringify(e)).join("\n") + '\n{"half';

Deno.test("[usage] claude transcript: last main-chain reply", () => {
  const reply = (input: number, isSidechain = false) => ({
    type: "assistant",
    isSidechain,
    message: {
      usage: {
        input_tokens: 2,
        cache_read_input_tokens: input,
        cache_creation_input_tokens: 3145,
        output_tokens: 114,
      },
    },
  });
  const log = jsonl(reply(100), reply(25252), reply(9, true), { type: "user" });
  assertEquals(claudeUsage(log), { tokens: 28513, window: null });
  assertEquals(claudeUsage(log, 200_000).window, 200_000);
});

Deno.test("[usage] claude mod figures", () => {
  assertEquals(claudeModUsage({ tokens: 56278, window: 1_000_000 }), {
    tokens: 56278,
    window: 1_000_000,
  });
  assertEquals(claudeModUsage(undefined), UNKNOWN_USAGE);
});

Deno.test("[usage] codex rollout: last token_count", () => {
  const event = (info: unknown) => ({
    type: "event_msg",
    payload: { type: "token_count", info },
  });
  const log = jsonl(
    event({
      total_token_usage: { total_tokens: 99999 },
      last_token_usage: { total_tokens: 15518 },
      model_context_window: 258400,
    }),
    event(null),
  );
  assertEquals(codexUsage(log), { tokens: 15518, window: 258400 });
});

Deno.test("[usage] copilot events: last usage_record of the session itself", () => {
  const record = (inputTokens: number, initiator = "agent") => ({
    type: "session.usage_record",
    data: {
      usage: {
        initiator,
        inputTokens,
        outputTokens: 25,
        cacheReadTokens: 20126,
        maxPromptTokens: 272000,
      },
    },
  });
  const log = jsonl(
    record(20129, "user"),
    record(20225),
    record(500, "sub-agent"),
    { type: "tool.execution_complete" },
  );
  assertEquals(copilotUsage(log), { tokens: 20250, window: 272000 });
});

Deno.test("[usage] a log with no usage is unknown", () => {
  for (const read of [claudeUsage, codexUsage, copilotUsage]) {
    assertEquals(read(""), UNKNOWN_USAGE);
    assertEquals(read(jsonl({ type: "user" }, null)), UNKNOWN_USAGE);
  }
});
