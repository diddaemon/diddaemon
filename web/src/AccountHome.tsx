import React, { type FormEvent, useEffect, useState } from "react";
import { call } from "effection";
import { readDirectory } from "../../src/client/credentials.ts";
import {
  type AccountSummary,
  type Capability,
  ApiError,
  changePassword,
  OperationFailedError,
  type RotationStage,
  type Session,
  walletHealth,
  WrongPasswordError,
} from "../../src/client/session.ts";
import { useWorkflow } from "./useWorkflow";
import { IssuerConsole } from "./IssuerConsole";
import { useLive } from "./useLive";
import { VerifierConsole } from "./VerifierConsole";
import { Wallet } from "./Wallet";

const leadText = { edge: "Personal account", service: "Service-led account" };

function memberLabel(member: AccountSummary["members"][number]): string {
  if (member.you) return "This device (you)";
  if (member.role === "service") return "Service signer";
  return "Recovery custodian";
}

const changeText: Record<RotationStage, string> = {
  requesting: "Checking your request",
  authorizing: "Authorizing your new password",
  committing: "Switching to your new password",
};

function changeError(cause: unknown): Error {
  if (cause instanceof WrongPasswordError) return cause;
  if (cause instanceof OperationFailedError) {
    return new Error(`We couldn't change your password: ${cause.reason}`);
  }
  if (cause instanceof ApiError && [409, 429].includes(cause.status)) {
    return new Error(cause.message);
  }
  if (cause instanceof Error && /^password must contain at least 15/.test(cause.message)) {
    return new Error("Use a password with at least 15 characters.");
  }
  if (cause instanceof Error && /other than the current/.test(cause.message)) return cause;
  return new Error("We couldn't change your password. Please try again.");
}

/**
 * Change the password: the current one (the session's edge must derive from it) and a new one.
 * Until the change completes the old password keeps working; then this session signs with the
 * new edge and the device keeps the new edge secret.
 */
function ChangePassword(
  props: { session: Session; onAccount: (account: AccountSummary) => void },
) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [stage, setStage] = useState<RotationStage | null>(null);
  const { start, busy, error, notice, setNotice } = useWorkflow();
  function submit(event: FormEvent) {
    event.preventDefault();
    const passwords = { currentPassword: current, newPassword: next };
    setCurrent("");
    setNext("");
    start(function* () {
      try {
        const account = yield* call(() =>
          changePassword(props.session, passwords, {
            onProgress: (s) => {
              if (s in changeText) setStage(s as RotationStage);
            },
          })
        );
        props.onAccount(account);
        setNotice("Your password is changed.");
      } catch (cause) {
        console.error(cause instanceof Error ? cause.stack : cause);
        throw changeError(cause);
      } finally {
        setStage(null);
      }
    });
  }
  return (
    <section className="console">
      <h2>Change password</h2>
      {error && <p role="alert" className="error">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {stage && <p aria-live="polite" data-testid="password-stage">{changeText[stage]}</p>}
      <form className="console-form" onSubmit={submit}>
        <label htmlFor="current-password">Current password</label>
        <input
          id="current-password"
          type="password"
          autoComplete="current-password"
          minLength={15}
          value={current}
          onChange={(event) => setCurrent(event.target.value)}
          required
        />
        <label htmlFor="new-password">New password</label>
        <input
          id="new-password"
          type="password"
          autoComplete="new-password"
          minLength={15}
          value={next}
          onChange={(event) => setNext(event.target.value)}
          required
        />
        <button type="submit" disabled={busy}>{busy ? "Changing…" : "Change password"}</button>
      </form>
    </section>
  );
}

/**
 * Signed-in account page: the account root, its members by role, and this wallet's health; then,
 * by the account's capabilities, the wallet (`hold`), the issuer console (`issue`) and the
 * verifier console (`verify`), each console under the name the directory lists the account as a
 * participant by; then the password change.
 */
export function AccountHome(
  props: {
    email: string;
    account: AccountSummary;
    session: Session;
    onAccount: (account: AccountSummary) => void;
    onSignOut: () => void;
  },
) {
  const { account, session } = props;
  const health = () => walletHealth(session).status;
  const [status, setHealth] = useState(health);
  useEffect(() => {
    setHealth(health());
    const timer = setInterval(() => setHealth(health()), 2000);
    return () => clearInterval(timer);
  }, [session]);
  const directory = useLive(() => readDirectory(session.apiBase, session.tenant), 5000).data;
  const participant = directory?.participants.find((p) => p.aid === account.group);
  const can = (capability: Capability) => account.capabilities.includes(capability);
  const consoles = directory && participant && directory.schemas.length > 0;
  return (
    <div className="account-home">
      <p className="email">{props.email}</p>
      <div className="id-card">
        <div className="id-head">
          <h2 data-testid="account-kind">{leadText[account.lead]}</h2>
          <span className={`chip ${status === "ok" ? "chip-ok" : "chip-bad"}`}>
            Wallet: <span data-testid="wallet-health">{status}</span>
          </span>
        </div>
        <dl className="kv">
          <dt>Account identifier</dt>
          <dd data-testid="root-aid">{account.group}</dd>
        </dl>
        <h3>Members</h3>
        <ul className="members">
          {account.members.map((member, index) => (
            <li className="member" data-testid="member-row" key={member.aid}>
              <span className="member-name">
                <span data-testid="member-role">
                  {memberLabel(member)}
                </span>
                <small>{member.aid}</small>
              </span>
              <span className="member-weight">{index === 0 ? "Lead" : ""}</span>
            </li>
          ))}
        </ul>
      </div>
      {can("hold") && <Wallet session={session} directory={directory} />}
      {directory && participant && directory.schemas.length === 0 && (
        <p className="notice">This tenant has pinned no credential schema yet.</p>
      )}
      {consoles && can("issue") && (
        <IssuerConsole session={session} directory={directory} name={participant.name} />
      )}
      {consoles && can("verify") && (
        <VerifierConsole session={session} directory={directory} name={participant.name} />
      )}
      <ChangePassword session={session} onAccount={props.onAccount} />
      <button type="button" className="quiet" onClick={props.onSignOut}>Sign out</button>
    </div>
  );
}
