import React, { type FormEvent, useState } from "react";
import { call } from "effection";
import {
  type Directory,
  discoverRecipient,
  type IssuedCredential,
  issueCredential,
  listIssued,
  revokeCredential,
} from "../../src/client/credentials.ts";
import type { Session } from "../../src/client/session.ts";
import { Attributes, fieldLabel, namer, nest } from "./Attributes";
import { useLive } from "./useLive";
import { useWorkflow } from "./useWorkflow";

const stateText: Record<IssuedCredential["state"], string> = {
  pending: "Waiting for the holder",
  issued: "Issued",
  failed: "Failed",
  revoking: "Revoking",
  revoked: "Revoked",
};

/** An issuer account: issue a credential of a configured schema to a holder, list, revoke. */
export function IssuerConsole(
  { session, directory, name }: { session: Session; directory: Directory; name: string },
) {
  const [schema, setSchema] = useState(directory.schemas[0].said);
  const [recipient, setRecipient] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const issued = useLive(() => listIssued(session), 2000);
  const { start, busy, error } = useWorkflow();
  const fields = directory.schemas.find((s) => s.said === schema)!.fields;
  const names = namer(directory);

  function issue(event: FormEvent) {
    event.preventDefault();
    const attributes = nest(Object.fromEntries(fields.map((f) => [f, values[f] ?? ""])));
    start(function* () {
      // An email is only a way to find the holder's OOBI; the credential goes to the OOBI.
      const to = recipient.includes("@")
        ? { oobi: (yield* call(() => discoverRecipient(session, { email: recipient }))).oobi }
        : /^https?:\/\//.test(recipient)
        ? { oobi: recipient }
        : { aid: recipient };
      yield* call(() => issueCredential(session, { schema, recipient: to, attributes }));
      setValues({});
      setRecipient("");
      issued.refresh();
    });
  }

  return (
    <section className="console">
      <h2>Issue credentials · {name}</h2>
      {error && <p role="alert" className="error">{error}</p>}
      <form className="console-form" onSubmit={issue}>
        <label htmlFor="issue-schema">Credential</label>
        <select id="issue-schema" value={schema} onChange={(e) => setSchema(e.target.value)}>
          {directory.schemas.map((s) => <option key={s.said} value={s.said}>{s.title}</option>)}
        </select>
        <label htmlFor="issue-recipient">Recipient email, OOBI or identifier</label>
        <input
          id="issue-recipient"
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          required
        />
        {fields.map((field) => (
          <React.Fragment key={field}>
            <label htmlFor={`issue-${field}`}>{fieldLabel(field)}</label>
            <input
              id={`issue-${field}`}
              value={values[field] ?? ""}
              onChange={(e) => setValues({ ...values, [field]: e.target.value })}
            />
          </React.Fragment>
        ))}
        <button type="submit" disabled={busy}>{busy ? "Issuing…" : "Issue credential"}</button>
      </form>
      <h3>Issued</h3>
      <ul className="rows">
        {issued.data?.slice().reverse().map((row) => (
          <li className="row" key={row.operation_id} data-testid="issued-row">
            <span className="row-main">
              <strong>{names.schema(row.credential!.schema)}</strong>
              <small className="muted">To {row.credential!.holder}</small>
            </span>
            <span
              className={`chip ${
                row.state === "issued" ? "chip-ok" : row.state === "pending" ? "chip-wait" : "chip-bad"
              }`}
              data-testid="issued-status"
            >
              {stateText[row.state]}
            </span>
            {row.reason && (
              <p className="error" data-testid="issued-reason">{row.reason}</p>
            )}
            <Attributes attributes={row.credential!.attributes} />
            {row.state === "issued" && (
              <p>
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  onClick={() =>
                    start(function* () {
                      yield* call(() => revokeCredential(session, row.operation_id));
                      issued.refresh();
                    })}
                >
                  Revoke
                </button>
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
