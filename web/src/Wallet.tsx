import React, { useState } from "react";
import { call } from "effection";
import {
  acceptCredential,
  type Directory,
  ExchangeExpiredError,
  listCredentials,
  listOffers,
  listRequests,
  presentCredential,
} from "../../src/client/credentials.ts";
import type { Session } from "../../src/client/session.ts";
import { Attributes, namer } from "./Attributes";
import { useLive } from "./useLive";
import { useWorkflow } from "./useWorkflow";

const statusText = { issued: "In your wallet", revoked: "Revoked", unknown: "In your wallet" };

const clock = (at: number) => new Date(at).toLocaleTimeString([], { timeStyle: "short" });

/** Whether `deadline` has passed on this device's clock. */
const lapsed = (deadline: string) => Date.parse(deadline) <= Date.now();

/**
 * Until when an offer or a request can be answered, as the issuer's agent holds it open.
 * The lists re-read every two seconds, which also moves the countdown.
 */
function Deadline({ deadline, who, testId }: { deadline: string; who: string; testId: string }) {
  const at = Date.parse(deadline);
  const left = at - Date.now();
  if (left <= 0) {
    return (
      <p className="deadline expired" data-testid={testId}>
        Expired at {clock(at)}. {who} no longer accepts an answer; ask them to send it again.
      </p>
    );
  }
  const minutes = Math.floor(left / 60_000);
  return (
    <p className="deadline" data-testid={testId}>
      Answer by {clock(at)} ({minutes ? `expires in ${minutes} min` : "expires in under a minute"})
    </p>
  );
}

/** A holder's wallet: credentials offered to accept, credentials held, requests to answer. */
export function Wallet({ session, directory }: { session: Session; directory: Directory | null }) {
  const offers = useLive(() => listOffers(session), 2000);
  const held = useLive(() => listCredentials(session), 2000);
  const requests = useLive(() => listRequests(session), 2000);
  const { start, busy, error } = useWorkflow();
  const [acting, setActing] = useState<string | null>(null);
  const names = namer(directory);

  function act(id: string, who: string, work: () => Promise<unknown>) {
    setActing(id);
    start(function* () {
      try {
        yield* call(work);
      } catch (cause) {
        if (!(cause instanceof ExchangeExpiredError)) throw cause;
        throw new Error(
          `This expired at ${clock(Date.parse(cause.deadline))}: ${who} no longer accepts an answer. Ask them to send it again.`,
        );
      } finally {
        setActing(null);
        offers.refresh();
        held.refresh();
        requests.refresh();
      }
    });
  }

  const credentials = held.data ?? [];
  const empty = !offers.data?.length && !credentials.length && !requests.data?.length;
  return (
    <section className="wallet console">
      <h2>Your credentials</h2>
      {error && <p role="alert" className="error">{error}</p>}
      {empty && (
        <p className="empty">
          Nothing here yet. Issuers you deal with can offer you credentials; you decide what
          to accept and share.
        </p>
      )}
      {requests.data?.map((request) => {
        const who = names.participant(request.verifier);
        const match = credentials.find((c) => c.schema === request.schema);
        return (
          <article className="wcard" key={request.apply} data-testid="presentation-request">
            <header className="wcard-head">
              <h3>{who} asks for your {names.schema(request.schema)}</h3>
              <span className={`chip ${request.answered ? "chip-ok" : "chip-wait"}`}>
                {request.answered ? "Shared" : "Requested"}
              </span>
            </header>
            {request.answered
              ? <p className="wcard-done">Shared with {who}.</p>
              : (
                <>
                  {match
                    ? (
                      <>
                        <p>If you share, {who} sees:</p>
                        <Attributes attributes={match.attributes} />
                      </>
                    )
                    : <p className="muted">Accept a credential of this kind first.</p>}
                  {request.deadline && (
                    <Deadline deadline={request.deadline} who={who} testId="request-deadline" />
                  )}
                  <div className="wcard-actions">
                    <button
                      type="button"
                      disabled={busy || !match || !request.deadline || lapsed(request.deadline)}
                      onClick={() =>
                        act(request.apply, who, () => presentCredential(session, request, match!))}
                    >
                      {acting === request.apply ? "Sharing…" : "Share credential"}
                    </button>
                  </div>
                </>
              )}
            <details>
              <summary>Technical details</summary>
              <dl className="tech">
                <div className="kv">
                  <dt>Request id</dt>
                  <dd><code>{request.requestId}</code></dd>
                </div>
                <div className="kv">
                  <dt>Schema SAID</dt>
                  <dd><code>{request.schema}</code></dd>
                </div>
              </dl>
            </details>
          </article>
        );
      })}
      {offers.data?.map((offer) => (
        <article className="wcard" key={offer.grant} data-testid="credential-offer">
          <p className="wcard-lead">{names.participant(offer.issuer)} offered you a credential</p>
          <header className="wcard-head">
            <h3>{names.schema(offer.schema)}</h3>
            <span className="chip chip-info">
              {acting === offer.grant ? "Accepting…" : "Offered"}
            </span>
          </header>
          <Attributes attributes={offer.attributes} />
          <Deadline
            deadline={offer.deadline}
            who={names.participant(offer.issuer)}
            testId="offer-deadline"
          />
          <div className="wcard-actions">
            <button
              type="button"
              disabled={busy || lapsed(offer.deadline)}
              onClick={() =>
                act(
                  offer.grant,
                  names.participant(offer.issuer),
                  () => acceptCredential(session, offer),
                )}
            >
              {acting === offer.grant ? "Accepting…" : "Accept into wallet"}
            </button>
          </div>
        </article>
      ))}
      {credentials.map((credential) => (
        <article className="wcard" key={credential.grant} data-testid="credential-card">
          <header className="wcard-head">
            <h3>{names.schema(credential.schema)}</h3>
            <span className={`chip ${credential.status === "revoked" ? "chip-bad" : "chip-ok"}`}>
              {statusText[credential.status]}
            </span>
          </header>
          <p className="muted">Issued by {names.participant(credential.issuer)}</p>
          <Attributes attributes={credential.attributes} />
          <details>
            <summary>Technical details</summary>
            <dl className="tech">
              <div className="kv">
                <dt>Credential SAID</dt>
                <dd><code>{credential.credential}</code></dd>
              </div>
              <div className="kv">
                <dt>Schema SAID</dt>
                <dd><code>{credential.schema}</code></dd>
              </div>
              <div className="kv">
                <dt>Issuer AID</dt>
                <dd><code>{credential.issuer}</code></dd>
              </div>
            </dl>
          </details>
        </article>
      ))}
    </section>
  );
}
