// @vitest-environment node
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createHookVerifier } from "./verify-hook.ts";

test("Multica signature interoperability, raw bytes and replay window", () => {
  const secret = `whsec_${"cd".repeat(32)}`;
  let current = 1_800_000_000_000;
  const verify = createHookVerifier(secret, () => current);
  const timestamp = String(current / 1000);
  const body = Buffer.from('{ "hook_key": "get_incident" }');
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "hex"))
    .update(timestamp).update(".").update(body).digest("hex");
  const headers = { "x-multica-timestamp": timestamp, "x-multica-signature": `v1=${signature}` };
  assert.equal(verify(Buffer.from('{}'), headers), false);
  assert.equal(verify(body, { ...headers, "x-multica-signature": "v1=invalid" }), false);
  assert.equal(verify(body, headers), true);
  assert.equal(verify(body, headers), false);
  assert.equal(verify(body, { ...headers, "x-multica-signature": `v1=${signature.toUpperCase()}` }), false);
  current += 301_000;
  assert.equal(verify(body, headers), false);
  assert.throws(() => createHookVerifier("invalid"), /MULTICA_SIGNING_SECRET/);
});
