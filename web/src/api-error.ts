/** Only an explicit server hint after a bounded capacity wait shortens signup backoff. */
export class ApiError extends Error {
  readonly retryAfterMs: number;
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfter?: string | null,
  ) {
    super(message);
    this.retryAfterMs = status === 503 && retryAfter === "1" ? 1000 : 20000;
  }
}
