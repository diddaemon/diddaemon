import { validateAccountEmail } from "../client/email.ts";
import { InvalidEmail } from "./errors.ts";

/** `value` as an account's canonical email; throws {@link InvalidEmail} when it is not one. */
export function accountEmail(value: unknown): string {
  if (typeof value !== "string") throw new InvalidEmail();
  try {
    return validateAccountEmail(value);
  } catch {
    throw new InvalidEmail();
  }
}
