/** `error` as the text a record keeps: its message, at most 1000 characters. */
export const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 1000);
