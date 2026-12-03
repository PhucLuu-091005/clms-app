import { randomUUID } from "node:crypto";
import type { CheckArea, CheckPoint, CheckRequest } from "../../shared/src/checker.ts";

export type Checker = "A" | "B" | "C";
export type Vote = "INSIDE" | "OUTSIDE" | "TIMEOUT" | "INVALID" | "ISOLATED";
export type Votes = Record<Checker, Vote>;
export const CHECKERS: readonly Checker[] = ["A", "B", "C"];

export interface SplitOptions {
  urls: Record<Checker, string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
  isolated?: ReadonlySet<Checker>;
}

// CM-54 §2.
export const CHECKER_TIMEOUT_MS = 200;
const MAX_BODY_BYTES = 4096;

export async function split(
  { point, area }: { point: CheckPoint; area: CheckArea },
  { urls, timeoutMs = CHECKER_TIMEOUT_MS, fetch: fetchFn = fetch, isolated }: SplitOptions,
): Promise<{ requestId: string; votes: Votes }> {
  const request: CheckRequest = { request_id: randomUUID(), spec_version: 1, point, area };
  const votes = await Promise.all(
    CHECKERS.map((c) => (isolated?.has(c) ? ("ISOLATED" as const) : ask(urls[c], request, timeoutMs, fetchFn))),
  );
  return { requestId: request.request_id, votes: { A: votes[0]!, B: votes[1]!, C: votes[2]! } };
}

export async function ask(
  url: string,
  request: CheckRequest,
  timeoutMs = CHECKER_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch,
): Promise<Vote> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${url}/check`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
      // A faulty checker must not steer the worker to another internal URL.
      redirect: "error",
      signal: controller.signal,
    });
    const text = await readCapped(res);
    if (res.status !== 200 || text === null) return "INVALID";
    const body = JSON.parse(text) as Record<string, unknown> | null;
    if (body?.request_id !== request.request_id || body.spec_version !== 1) return "INVALID";
    return body.result === "INSIDE" || body.result === "OUTSIDE" ? body.result : "INVALID";
  } catch {
    return controller.signal.aborted ? "TIMEOUT" : "INVALID";
  } finally {
    clearTimeout(timer);
  }
}

// A checker cannot make the worker buffer an unbounded body (null = too large).
async function readCapped(res: Response): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels the stream.
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
