import React, { type FormEvent, useState } from "react";
import { call } from "effection";
import {
  type Directory,
  readPresentation,
  requestPresentation,
  type VerifierRequest,
  verifyStored,
  type VerifyResult,
} from "../../src/client/credentials.ts";
import type { Session } from "../../src/client/session.ts";
import { Attributes, namer } from "./Attributes";
import { useLive } from "./useLive";
import { useWorkflow } from "./useWorkflow";

const stateText: Record<VerifierRequest["state"], string> = {
  requested: "Requested",
  awaiting_offer: "Waiting for the holder",
  awaiting_presentation: "Waiting for the holder",
  verified: "Verified",
  failed: "Failed",
};

const checkText: Record<VerifyResult["status"], string> = {
  valid: "Valid",
  revoked: "Revoked",
  unknown: "Unknown",
  invalid: "Invalid",
  unavailable: "Unavailable",
};

/** One request: follows it until the holder answers, then shows the result and re-checks it. */
function RequestRow(
  { session, directory, requestId }: { session: Session; directory: Directory; requestId: string },
) {
  const live = useLive(() => readPresentation(session, requestId), 2000);
  const [check, setCheck] = useState<VerifyResult | null>(null);
  const { start, busy, error } = useWorkflow();
  const names = namer(directory);
  const request = live.data;
  if (!request) return null;
  const result = request.result;
  return (
    <li className="row" data-testid="request-row">
      <span className="row-main">
        <strong>{names.schema(request.schema)}</strong>
        <small className="muted">From {request.holder}</small>
      </span>
      <span
        className={`chip ${
          request.state === "verified"
            ? "chip-ok"
            : request.state === "failed"
            ? "chip-bad"
            : "chip-wait"
        }`}
        data-testid="request-state"
      >
        {stateText[request.state]}
      </span>
      {request.reason && <p className="error" data-testid="request-reason">{request.reason}</p>}
      {result && (
        <div className="verified" data-testid="verified-panel">
          <p className="verified-title">
            {result.status === "verified" ? "Verified" : `Not verified: ${result.reason}`}
          </p>
          <p>Issued by {names.participant(result.issuer)}</p>
          <Attributes attributes={result.attributes} />
          {error && <p role="alert" className="error">{error}</p>}
          <p>
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() =>
                start(function* () {
                  setCheck(yield* call(() => verifyStored(session, result.presented)));
                })}
            >
              {busy ? "Checking…" : "Re-check"}
            </button>{" "}
            {check && (
              <span
                className={`chip ${check.status === "valid" ? "chip-ok" : "chip-bad"}`}
                data-testid="recheck-status"
              >
                {checkText[check.status]}
              </span>
            )}
          </p>
          <details>
            <summary>Technical details</summary>
            <dl className="tech">
              <div className="kv">
                <dt>Credential SAID</dt>
                <dd><code>{result.credential}</code></dd>
              </div>
              <div className="kv">
                <dt>Issuer AID</dt>
                <dd><code>{result.issuer}</code></dd>
              </div>
              <div className="kv">
                <dt>Request id</dt>
                <dd><code>{request.request_id}</code></dd>
              </div>
            </dl>
          </details>
        </div>
      )}
    </li>
  );
}

/** A verifier account: ask a holder for a presentation and see what it presented. */
export function VerifierConsole(
  { session, directory, name }: { session: Session; directory: Directory; name: string },
) {
  const [schema, setSchema] = useState(directory.schemas[0].said);
  const [holder, setHolder] = useState("");
  const [requests, setRequests] = useState<string[]>([]);
  const { start, busy, error } = useWorkflow();

  function ask(event: FormEvent) {
    event.preventDefault();
    const requestId = crypto.randomUUID();
    start(function* () {
      yield* call(() => requestPresentation(session, { schema, holder: holder.trim(), requestId }));
      setRequests((known) => [requestId, ...known]);
      setHolder("");
    });
  }

  return (
    <section className="console">
      <h2>Verify credentials · {name}</h2>
      {error && <p role="alert" className="error">{error}</p>}
      <form className="console-form" onSubmit={ask}>
        <label htmlFor="request-schema">Credential</label>
        <select id="request-schema" value={schema} onChange={(e) => setSchema(e.target.value)}>
          {directory.schemas.map((s) => <option key={s.said} value={s.said}>{s.title}</option>)}
        </select>
        <label htmlFor="request-holder">Holder account identifier</label>
        <input
          id="request-holder"
          value={holder}
          onChange={(e) => setHolder(e.target.value)}
          required
        />
        <button type="submit" disabled={busy}>
          {busy ? "Requesting…" : "Request presentation"}
        </button>
      </form>
      <ul className="rows">
        {requests.map((id) => (
          <RequestRow key={id} session={session} directory={directory} requestId={id} />
        ))}
      </ul>
    </section>
  );
}
