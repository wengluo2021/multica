import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export function localEmbedding(python: string, modelDir: string,
  script = fileURLToPath(new URL("../../scripts/embedding-worker.py", import.meta.url)), signal?: AbortSignal) {
  const worker = spawn(python, [script,
    "--model-dir", modelDir], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: worker.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let failure: Error | undefined;
  worker.on("error", (error) => { failure = error; lines.close(); });
  worker.stdin.on("error", (error) => { failure = error; lines.close(); });
  const exited = new Promise<void>((resolve) => worker.once("close", () => resolve()));
  const abort = () => { failure = new Error("Local embedding cancelled"); worker.kill("SIGKILL"); lines.close(); };
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  async function receive() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const line = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Local embedding worker timed out")), 60_000);
        }),
      ]);
      if (failure) throw failure;
      if (line.done) throw new Error("Local embedding worker exited before returning a result");
      return JSON.parse(line.value) as unknown;
    } finally {
      clearTimeout(timer);
    }
  }
  let initialized = false;
  let peakRssMiB = 0;
  let tokens = 0;
  let busy = false;
  async function ready() {
    if (!initialized) {
      z.object({ ready: z.literal(true) }).parse(await receive());
      initialized = true;
    }
  }
  return {
    ready,
    async encode(text: string) {
      if (busy) throw new Error("Local embedding requests must run serially");
      busy = true;
      try {
        await ready();
        worker.stdin.write(JSON.stringify({ text }) + "\n");
        const result = z.object({ vector: z.array(z.number().finite()).length(512),
          tokens: z.number().int().min(1).max(512), seconds: z.number().nonnegative(),
          peakRssMiB: z.number().nonnegative() }).parse(await receive());
        peakRssMiB = Math.max(peakRssMiB, result.peakRssMiB);
        tokens += result.tokens;
        return result.vector;
      } finally {
        busy = false;
      }
    },
    metrics() { return { peakRssMiB, tokens }; },
    async close() {
      signal?.removeEventListener("abort", abort);
      lines.close();
      worker.stdin.end();
      const timer = setTimeout(() => worker.kill("SIGKILL"), 2_000);
      try {
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
