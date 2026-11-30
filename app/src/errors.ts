// An error with an HTTP status, thrown by the core and turned into a JSON response by app.ts (and an MCP error by mcp.ts).

export class HttpError extends Error {
  /** headers: extra response headers (e.g. Retry-After on a 429). */
  /** code: a machine-readable reason for the UI (hosted), sent as {code} next to {error}. */
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}, readonly code?: string) { super(message); }
}
