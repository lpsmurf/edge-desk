/**
 * Read a request body as UTF-8 text, refusing it once it passes `maxBytes`: a declared
 * Content-Length over the cap is refused before reading, and the stream is cancelled as soon as the
 * running byte count passes it (a missing or false Content-Length does not help).
 */
export async function readBodyCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch (err) {
    // Aborted or errored stream: cancel and let go of it, then report to the caller.
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released.
    }
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

export type TicketBodyRead =
  | { ok: true; raw: string }
  | { ok: false; status: 400 | 413; body: { code: "aborted-body" | "invalid-input"; message: string } };

/**
 * {@link readBodyCapped} for the ticket route, never rejecting: too large → 413, an aborted or
 * errored stream → 400 "aborted-body". The error itself is not echoed.
 */
export async function readTicketBody(request: Request, maxBytes: number): Promise<TicketBodyRead> {
  let raw: string | null;
  try {
    raw = await readBodyCapped(request, maxBytes);
  } catch {
    return {
      ok: false,
      status: 400,
      body: { code: "aborted-body", message: "The request body could not be read." },
    };
  }
  if (raw === null) {
    return { ok: false, status: 413, body: { code: "invalid-input", message: "Request body is too large." } };
  }
  return { ok: true, raw };
}
