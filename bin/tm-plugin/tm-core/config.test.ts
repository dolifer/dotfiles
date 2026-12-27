import { assert, assertEquals } from "jsr:@std/assert";
import {
  CONFIG_DEFAULTS,
  configFromPluginOptions,
  formatConfig,
  setConfig,
} from "./config.ts";

Deno.test("[config] plugin options seed from canonical defaults", () => {
  const cfg = configFromPluginOptions({
    adhdMode: "off",
    autoAdvance: true,
    maxParallel: 5,
    stepModel: "opus",
    ignored: "value",
  });
  assertEquals(
    [cfg.adhdMode, cfg.autoAdvance, cfg.maxParallel, cfg.stepModel],
    ["off", true, 5, "opus"],
  );
  assertEquals(cfg.workRules, CONFIG_DEFAULTS.workRules);
  assertEquals(cfg.providers, CONFIG_DEFAULTS.providers);
});

Deno.test("[config] the governor is on with no saved config", () => {
  const cfg = configFromPluginOptions({});
  assertEquals(
    [cfg.governor, cfg.softAt, cfg.hardAt, cfg.softTokens, cfg.hardTokens],
    ["on", 40, 60, 120000, 180000],
  );
});

Deno.test("[config] reject invalid enum, boolean and numeric values", () => {
  for (
    const [key, value] of [
      ["stepModel", "invalid"],
      ["reviewAgent", "copilot"],
      ["autoAdvance", "sometimes"],
      ["maxParallel", "-1"],
      ["maxParallel", "1.5"],
      ["softAt", "101"],
      ["hardAt", ""],
      ["softTokens", "0"],
      ["hardTokens", "1.5"],
      ["governor", "maybe"],
    ]
  ) {
    assert(!setConfig(CONFIG_DEFAULTS, key, value).ok, `${key}=${value}`);
  }
  assertEquals(setConfig(CONFIG_DEFAULTS, "autoAdvance", "off").ok, true);
});

Deno.test("[config] plugin manifest defaults and README keys match the config registry", async () => {
  const manifest = JSON.parse(
    await Deno.readTextFile(
      new URL("../.claude-plugin/plugin.json", import.meta.url),
    ),
  ) as {
    userConfig: Record<string, { default: unknown }>;
  };
  const defaults = CONFIG_DEFAULTS as Record<string, unknown>;
  assert("workRules" in manifest.userConfig);
  for (const [key, option] of Object.entries(manifest.userConfig)) {
    assert(key in defaults, `plugin option ${key} has no default`);
    assertEquals(option.default, defaults[key], `${key} default`);
  }

  const readme = await Deno.readTextFile(
    new URL("../README.md", import.meta.url),
  );
  const section =
    readme.match(/## Configuration\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
  const documented = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((m) =>
    m[1]
  ).sort();
  assertEquals(documented, Object.keys(CONFIG_DEFAULTS).sort());
  for (const key of Object.keys(CONFIG_DEFAULTS)) {
    assert(formatConfig(CONFIG_DEFAULTS, "tm config").includes(key), key);
  }
});
