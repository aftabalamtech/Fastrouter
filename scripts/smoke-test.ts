import assert from "node:assert/strict";
import { providerRegistry } from "../server/configLoader.ts";
import { normalizeUpstreamErrorPayload } from "../server/errors.ts";
import { maskSecret, safeProviderYamlPath } from "../server/security.ts";
import { orderComboTargets } from "../server/router.ts";
import type { ComboRecord } from "../server/types.ts";

// 1. YAML parsing
const validYaml = `
id: smoke-demo
name: Smoke Demo
adapter: openai_compat
base_url: https://api.example.com/v1
models:
  - id: demo-1
    modality: chat
    input_cost_per_1m: 0.1
    output_cost_per_1m: 0.2
`;
const parsed = providerRegistry.parseAndValidate(validYaml);
assert.equal(parsed.id, "smoke-demo");
assert.equal(parsed.models.length, 1);

// 2. Path traversal rejection
assert.throws(() => safeProviderYamlPath("/tmp/providers", "../secret"));
assert.throws(() => safeProviderYamlPath("/tmp/providers", "a/b"));
assert.ok(safeProviderYamlPath("/tmp/providers", "groq_cloud-1").endsWith("groq_cloud-1.yaml"));

// 3. Secret masking
assert.equal(maskSecret("sk-1234567890abcdef"), "sk-1...cdef");
assert.equal(maskSecret("tiny"), "****");

// 4. OpenAI error normalization
const norm429 = normalizeUpstreamErrorPayload(429, JSON.stringify({ error: { message: "Quota exhausted" } }));
assert.equal(norm429.error.code, "rate_limit_exceeded");
assert.equal(norm429.error.message, "Quota exhausted");

// 5. Combo round-robin ordering
const rrCombo: ComboRecord = {
  id: "rr",
  name: "RR",
  strategy: "round_robin",
  targets: [
    { provider_id: "a", model_id: "m1" },
    { provider_id: "b", model_id: "m2" },
  ],
  max_retries: 1,
  circuit_threshold: 3,
  circuit_cooldown_sec: 30,
  auto_exclude_dead: true,
  updated_at: Date.now(),
};
const first = orderComboTargets(rrCombo);
const second = orderComboTargets(rrCombo);
assert.equal(first[0]?.model_id, "m1");
assert.equal(second[0]?.model_id, "m2");

console.log("All FastRouter smoke tests passed.");
