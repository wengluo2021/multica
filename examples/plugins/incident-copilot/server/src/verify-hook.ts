import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

const toleranceSeconds = 300;

export function createHookVerifier(signingSecret: string, now = Date.now) {
  if (!/^whsec_[a-f0-9]{64}$/i.test(signingSecret)) {
    throw new Error("MULTICA_SIGNING_SECRET must be a whsec_ prefixed 32-byte hex secret");
  }
  const secret = Buffer.from(signingSecret.slice(6), "hex");
  const seen = new Map<string, number>();

  return (rawBody: Buffer, headers: IncomingHttpHeaders): boolean => {
    const timestamp = headers["x-multica-timestamp"];
    const signature = headers["x-multica-signature"];
    if (typeof timestamp !== "string" || !/^\d+$/.test(timestamp)) return false;
    if (typeof signature !== "string" || !/^v1=[a-f0-9]{64}$/i.test(signature)) return false;
    const current = Math.floor(now() / 1000);
    if (Math.abs(current - Number(timestamp)) > toleranceSeconds) return false;
    const expected = createHmac("sha256", secret).update(timestamp).update(".").update(rawBody).digest();
    const presented = Buffer.from(signature.slice(3), "hex");
    if (!timingSafeEqual(expected, presented)) return false;
    for (const [key, expiresAt] of seen) {
      if (expiresAt < current) seen.delete(key);
    }
    const replayKey = presented.toString("hex");
    if (seen.has(replayKey)) return false;
    seen.set(replayKey, Number(timestamp) + toleranceSeconds);
    return true;
  };
}
