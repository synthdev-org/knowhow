// An IdP's host is tenant-supplied, so its response bodies are untrusted in
// size as well as content.

const DEFAULT_MAX_BYTES = 1024 * 1024;

/** Same response, but reading its body fails once it passes `maxBytes`.
 *  Counts the decoded bytes, so a compressed bomb is bounded too. Error bodies
 *  are wrapped as well: the token endpoint's 400 is read. */
export function capResponseBody(response: Response, maxBytes: number = DEFAULT_MAX_BYTES): Response {
  if (!response.body) {
    return response;
  }
  let received = 0;
  const capped = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (received > maxBytes) {
          controller.error(new Error("response body too large"));
        } else {
          controller.enqueue(chunk);
        }
      },
    }),
  );
  return new Response(capped, response);
}
