import { assertEquals } from "jsr:@std/assert";
import { CONFIG_DEFAULTS } from "./config.ts";
import { contextLimits, decide } from "./governor.ts";

const at = (tokens: number | null, window: number | null = 1_000_000) => ({
  tokens,
  window,
});

Deno.test("[governor] the lower of percent and tokens wins", () => {
  assertEquals(contextLimits(1_000_000, CONFIG_DEFAULTS), {
    soft: 120_000,
    hard: 180_000,
  });
  assertEquals(contextLimits(200_000, CONFIG_DEFAULTS), {
    soft: 80_000,
    hard: 120_000,
  });
  assertEquals(contextLimits(null, CONFIG_DEFAULTS), {
    soft: 120_000,
    hard: 180_000,
  });
});

Deno.test("[governor] ok, soft and hard at the limits", () => {
  for (
    const [tokens, state] of [
      [119_999, "ok"],
      [120_000, "soft"],
      [179_999, "soft"],
      [180_000, "hard"],
    ] as const
  ) {
    assertEquals(decide(at(tokens), CONFIG_DEFAULTS).state, state, `${tokens}`);
  }
});

Deno.test("[governor] off and unknown usage never stop", () => {
  assertEquals(decide(at(null), CONFIG_DEFAULTS, 5), { state: "unknown" });
  assertEquals(decide(at(900_000), { ...CONFIG_DEFAULTS, governor: "off" }), {
    state: "off",
  });
});

Deno.test("[governor] pause after two restarts with no step closed", () => {
  assertEquals(decide(at(190_000), CONFIG_DEFAULTS, 1).state, "hard");
  assertEquals(decide(at(130_000), CONFIG_DEFAULTS, 2).state, "pause");
  assertEquals(decide(at(190_000), CONFIG_DEFAULTS, 2).state, "pause");
  assertEquals(decide(at(10_000), CONFIG_DEFAULTS, 2).state, "ok");
});
