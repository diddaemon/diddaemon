import { call, type Operation, scoped } from "effection";
import { CallerRefused } from "../errors.ts";
import type { PublicEdge } from "../ports/accounts.ts";
import { commit, unitOfWork } from "../ports/unit-of-work.ts";
import { Recoveries } from "../../recovery/recoveries.ts";
import { Registrations } from "../../registration/registrations.ts";
import { activeAccount, type Caller, signedAs } from "./authenticator.ts";
import {
  admitted,
  PASSWORD_CHANGES_PER_MINUTE,
  RECOVERY_REQUESTS_PER_MINUTE,
} from "./admission.ts";
import type { Services } from "./services.ts";

/** A request carrying an emailed proof: the token from the link and the caller's operation id. */
export interface ProofInput {
  token: string;
  operationId: string;
}

/** A request for an email: the account's canonical email and the caller's operation id. */
export interface EmailInput {
  email: string;
  operationId: string;
}

/**
 * Sign-up: email a one-time proof to `email` for a new account in the caller's tenant, led by the
 * edge the caller proposes. Signed by that edge.
 */
export function* requestSignup(
  services: Services,
  caller: Caller,
  input: EmailInput,
): Operation<void> {
  const { tenant, edge } = signedAs(caller, "proposed");
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      new Registrations(services.emails, services.clock).request(
        s,
        tenant.name,
        input.email,
        edge,
        input.operationId,
      )
    );
    yield* commit(s);
  });
}

/**
 * Verify a sign-up's emailed proof as the edge that asked for it: create the account and open
 * its enrollment. Signed by that edge.
 */
export function* verifyEmail(
  services: Services,
  caller: Caller,
  input: ProofInput,
): Operation<void> {
  const { tenant, edge } = signedAs(caller, "proposed");
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      new Registrations(services.emails, services.clock).enroll(
        s,
        tenant.name,
        input.token,
        edge.aid,
        input.operationId,
      )
    );
    yield* commit(s);
  });
}

/**
 * Recovery: email a one-time proof to the owner of `email`'s ready account in the caller's tenant,
 * for a rotation to the edge the caller proposes. The same answer, and the same per-minute limit,
 * whether or not the email has an account. Signed by the new edge.
 */
export function* requestRecovery(
  services: Services,
  caller: Caller,
  input: EmailInput,
): Operation<void> {
  const { tenant, edge } = signedAs(caller, "proposed");
  const key = `recovery:${tenant.name}:${input.email}`;
  if (!(yield* admitted(services, key, RECOVERY_REQUESTS_PER_MINUTE))) {
    throw new CallerRefused("attempts_exceeded");
  }
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      new Recoveries(services.emails, services.clock).request(
        s,
        tenant.name,
        input.email,
        edge,
        input.operationId,
      )
    );
    yield* commit(s);
  });
}

/**
 * Confirm a recovery's emailed proof as the new edge that asked for it: open the rotation of the
 * account's root to that edge. Signed by the new edge.
 */
export function* confirmRecovery(
  services: Services,
  caller: Caller,
  input: ProofInput,
): Operation<void> {
  const { tenant, edge } = signedAs(caller, "proposed");
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      new Recoveries(services.emails, services.clock).confirm(
        s,
        tenant.name,
        input.token,
        edge.aid,
        input.operationId,
      )
    );
    yield* commit(s);
  });
}

/** A password change: the new edge and the caller's operation id. */
export interface PasswordChange {
  edge: PublicEdge;
  operationId: string;
}

/**
 * A password change: open the rotation of the caller's account's root to `input.edge` and tell the
 * owner. The old edge's signature is the proof; the rotation lasts as long as one. Signed by the
 * account's active edge.
 */
export function* changePassword(
  services: Services,
  caller: Caller,
  input: PasswordChange,
): Operation<void> {
  const account = activeAccount(caller);
  const key = "password:" + account.account_id;
  if (!(yield* admitted(services, key, PASSWORD_CHANGES_PER_MINUTE))) {
    throw new CallerRefused("attempts_exceeded");
  }
  yield* scoped(function* () {
    const s = yield* unitOfWork(services.db);
    yield* call(() =>
      new Recoveries(services.emails, services.clock).changePassword(
        s,
        account.account_id,
        input.edge.inceptionBase64,
        input.operationId,
      )
    );
    yield* commit(s);
  });
}
