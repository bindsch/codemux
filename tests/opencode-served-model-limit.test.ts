import { describe, expect, test } from "bun:test";
import { OpencodeAdapter } from "../src/adapters/opencode.js";
import { RUN_DECLARATIONS } from "../src/parity/declarations-run.js";
import { SERVED_MODEL_EVIDENCE_HARNESSES } from "../src/result-envelope/index.js";

describe("opencode ordinary served-model limitation", () => {
  test("ordinary launches retain pure mode even with a provider override", () => {
    const adapter = new OpencodeAdapter({
      PATH: "", CODEMUX_OPENCODE_PROVIDER_BASE_URL: "https://provider.invalid/v1",
      CODEMUX_OPENCODE_PROVIDER_API_KEY: "synthetic-key", CODEMUX_OPENCODE_PROVIDER_MODEL: "selected-model",
    });
    const command = adapter.buildRunCommand({ agent: "opencode", prompt: "synthetic", resultJson: true });
    expect(command).toContain("--pure");
    expect(command).toContain("codemux/selected-model");
    expect(command.join(" ")).not.toContain("synthetic-key");
    // OpenCode's wire names no served model; codemux's default-route meter does (tests/default-route-meter.test.ts).
    expect(SERVED_MODEL_EVIDENCE_HARNESSES.has("opencode")).toBe(true);
  });

  test.each(["selected-model", "different-model"])("JSON model labels remain unproved: %s", (model) => {
    const adapter = new OpencodeAdapter({ PATH: "" });
    const result = adapter.processRunResult({
      stdout: JSON.stringify({ type: "text", sessionID: "ses_synthetic12345", modelID: model,
        model, part: { text: "answer", modelID: model, model } }) + "\n",
      stderr: "", exitCode: 0, success: true,
    }, { agent: "opencode", prompt: "synthetic", model: "selected-model", resultJson: true });
    expect(result.success).toBe(true);
    expect(result.servedModel).toBeNull();
    expect(JSON.parse(result.stdout).codemux.served_model).toBeNull();
  });

  test("the override check is carried by codemux's provider meter, not by OpenCode's wire", () => {
    const state = RUN_DECLARATIONS.opencode["check.provider-override.served-model"];
    expect(state.state).toBe("supported");
    if (state.state !== "supported") throw new Error("missing opencode meter declaration");
    // The check cell follows the run cell, which the default-route meter now carries.
    expect(state.test).toBe("tests/default-route-meter.test.ts");
    expect(state.note).toContain("provider meter");
  });

  test.each(["run.served-model-evidence"] as const)(
    "%s comes from codemux's default-route meter, not from OpenCode's wire", (feature) => {
      // OpenCode's own wire still names no served model (pure mode excludes
      // an observer plugin, and telemetry substitutes the requested model);
      // the meter in front of the provider's endpoint reads it instead.
      const state = RUN_DECLARATIONS.opencode[feature];
      expect(state.state).toBe("supported");
      if (state.state !== "supported") throw new Error("missing opencode default-route declaration");
      expect(state.test).toBe("tests/default-route-meter.test.ts");
      expect(state.note).toContain("provider meter");
    }
  );
});
