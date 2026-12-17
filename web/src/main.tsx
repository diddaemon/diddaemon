import React, { type FormEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { call } from "effection";
import { validateAccountEmail } from "../../src/client/edge.ts";
import { TENANT_NAME } from "../../src/tenancy/name.ts";
import {
  type AccountSummary,
  ApiError,
  completeEnrollment,
  confirmRecovery,
  type EnrollmentStage,
  OperationFailedError,
  openSession,
  PasswordRequiredError,
  recover,
  type RotationStage,
  type Session,
  signIn,
  signOut,
  signRequest,
  signUp,
  verifyEmail,
} from "../../src/client/session.ts";
import { setRequestAuthorizer } from "./api";
import { AccountHome } from "./AccountHome";
import { useWorkflow } from "./useWorkflow";
import { BrandMark } from "./BrandMark";
import "./style.css";
import "./customer.css";

type Page = "signup" | "login" | "verify" | "recover" | "account";

/**
 * The tenant this page signs as, from its path: `/t/{tenant}/...` names one, and every other
 * path is the `default` tenant, whose self-service accounts this site serves. `base` is the path
 * prefix every page of the tenant sits under. An invalid tenant name is not found.
 */
const tenantMatch = /^\/t\/([^/]+)(\/.*)?$/.exec(location.pathname);
const tenant = tenantMatch?.[1] ?? "default";
const tenantFound = TENANT_NAME.test(tenant);
const base = tenantMatch ? `/t/${tenant}` : "";

function pageFromLocation(): Page {
  const path = location.pathname.slice(base.length);
  if (path === "/verify-email") return "verify";
  if (path === "/recover") return "recover";
  if (path === "/account") return "account";
  if (path === "/login") return "login";
  return "signup";
}

const stageText: Record<EnrollmentStage | RotationStage, string> = {
  preparing: "Preparing your account",
  signing: "Creating your account",
  settling: "Finishing up",
  joining: "Adding this device to your account",
  agent: "Connecting your agent",
  ready: "Ready",
  requesting: "Checking your request",
  authorizing: "Authorizing your new password",
  committing: "Switching to your new password",
};

function customerError(cause: unknown, page: Page): Error {
  if (cause instanceof OperationFailedError) {
    return new Error(`We couldn't finish setting up your account: ${cause.reason}`);
  }
  if (cause instanceof ApiError) {
    if (page === "login" && cause.status === 401) {
      return new Error("The email or password is incorrect.");
    }
    if (page === "signup" && cause.status === 409) {
      return new Error("An account already exists for this email. Sign in instead.");
    }
    if (page === "verify" && cause.status === 409 && /earlier sign-up/.test(cause.message)) {
      return new Error(cause.message);
    }
    if (page === "recover" && cause.status === 409 && !/link/.test(cause.message)) {
      return new Error(cause.message);
    }
    if (["verify", "recover"].includes(page) && [401, 403, 404, 409, 410].includes(cause.status)) {
      return new Error("This email link is invalid or expired. Request a new one and try again.");
    }
    if (cause.status === 429) {
      return new Error("Too many attempts. Wait a moment, then try again.");
    }
  }
  if (cause instanceof Error && /^password must contain at least 15/.test(cause.message)) {
    return new Error("Use a password with at least 15 characters.");
  }
  return new Error("We couldn't complete that request. Please try again.");
}

function CustomerApp() {
  const [page, setPage] = useState<Page>(pageFromLocation);
  const [email, setEmail] = useState(() => new URLSearchParams(location.search).get("email") ?? "");
  const [password, setPassword] = useState("");
  const [account, setAccount] = useState<AccountSummary | null>(null);
  const [stage, setStage] = useState<EnrollmentStage | RotationStage | null>(null);
  const [sent, setSent] = useState(false);
  const session = useRef<Session | null>(null);
  const { start, busy, error } = useWorkflow();
  const query = new URLSearchParams(location.search);
  const token = query.get("token") ?? "", operationId = query.get("operation_id") ?? "";
  // A recovery's emailed link carries a token; without one the page asks for a link.
  const confirming = page === "recover" && token !== "";

  /** Close the open session (wallet first, then the signer) and stop signing requests. */
  function endSession() {
    const open = session.current;
    session.current = null;
    setRequestAuthorizer(null);
    return open?.close() ?? Promise.resolve();
  }

  function adoptSession(next: Session) {
    session.current = next;
    setRequestAuthorizer((outgoing) => signRequest(next, outgoing));
  }

  useEffect(() => {
    const pop = () => setPage(pageFromLocation());
    // BFCache freezes the document immediately after pagehide; commit the signed-out view
    // synchronously so a restored page cannot display a closed session's account.
    const hide = () => {
      void endSession().catch(() => {});
      flushSync(() => {
        setAccount(null);
        setStage(null);
      });
    };
    const show = (event: PageTransitionEvent) => {
      if (session.current) return;
      if (pageFromLocation() === "account") {
        history.replaceState(null, "", `${base}/login` + location.search);
        setPage("login");
      }
      // A page restored from the back-forward cache signs in again as a load does.
      if (event.persisted && pageFromLocation() === "login") resume();
    };
    if (["login", "account"].includes(pageFromLocation())) resume();
    globalThis.addEventListener("popstate", pop);
    globalThis.addEventListener("pagehide", hide);
    globalThis.addEventListener("pageshow", show);
    return () => {
      globalThis.removeEventListener("popstate", pop);
      globalThis.removeEventListener("pagehide", hide);
      globalThis.removeEventListener("pageshow", show);
    };
  }, []);

  function navigate(path: string, next: Page) {
    history.pushState(null, "", base + path);
    setPage(next);
    setSent(false);
  }

  /**
   * Sign in with what the client library keeps on this device (the edge secret and the account
   * seed), with no password. When it keeps no edge secret the sign-in form stays.
   */
  function resume() {
    start(function* () {
      try {
        const opened = yield* call(() => openSession({ apiBase: location.origin, tenant }));
        adoptSession(opened);
        setEmail(opened.email);
        setStage("preparing");
        const ready = yield* call(() => signIn(opened, { onProgress: setStage }));
        setStage(null);
        setAccount(ready);
        if (pageFromLocation() !== "account") navigate("/account", "account");
      } catch (cause) {
        setStage(null);
        yield* call(() => endSession().catch(() => {}));
        // No edge secret here, or one this account no longer accepts (the library then forgot
        // it): the sign-in form asks for the password.
        if (cause instanceof PasswordRequiredError) return;
        if (cause instanceof ApiError && [401, 403].includes(cause.status)) return;
        console.error(cause instanceof Error ? cause.stack : cause);
        throw customerError(cause, "login");
      }
    });
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const enteredPassword = password;
    const submittedPage = page === "account" ? "login" : page;
    setPassword("");
    start(function* () {
      try {
        const canonicalEmail = validateAccountEmail(email);
        setEmail(canonicalEmail);
        yield* call(endSession);
        const opened = yield* call(() =>
          openSession({
            apiBase: location.origin,
            tenant,
            email: canonicalEmail,
            password: enteredPassword,
            existing: submittedPage === "login",
          })
        );
        adoptSession(opened);
        if (submittedPage === "recover" && !confirming) {
          // The same answer whether or not the email has an account.
          yield* call(() => recover(opened));
          yield* call(endSession);
          setSent(true);
          return;
        }
        if (submittedPage === "recover") {
          if (!operationId) throw new Error("This email link is incomplete or expired.");
          // The proof is presented once; do not leave the token in the address bar.
          history.replaceState(null, "", location.pathname);
          setStage("requesting");
          const ready = yield* call(() =>
            confirmRecovery(opened, { token, operationId }, { onProgress: setStage })
          );
          setStage(null);
          setAccount(ready);
          navigate("/account", "account");
          return;
        }
        if (submittedPage === "signup") {
          yield* call(() => signUp(opened, { operationId: operationId || undefined }));
          // The emailed link opens a new page, which opens its own session.
          yield* call(endSession);
          setSent(true);
          return;
        }
        if (submittedPage === "verify") {
          if (!operationId) throw new Error("This email link is incomplete or expired.");
          yield* call(() => verifyEmail(opened, { token, operationId }));
          // The proof has been presented; do not leave the token in the address bar.
          history.replaceState(null, "", location.pathname);
        }
        const follow = submittedPage === "verify" ? completeEnrollment : signIn;
        setStage("preparing");
        const ready = yield* call(() => follow(opened, { onProgress: setStage }));
        setStage(null);
        setAccount(ready);
        navigate("/account", "account");
      } catch (cause) {
        console.error(cause instanceof Error ? cause.stack : cause);
        setStage(null);
        yield* call(() => endSession().catch(() => {}));
        throw customerError(cause, submittedPage);
      }
    });
  }

  const formPage = page === "account" && !account ? "login" : page;
  const heading = sent
    ? "Check your email"
    : stage
    ? formPage === "recover" ? "Resetting your password" : "Setting up your account"
    : account
    ? "Your account is ready"
    : formPage === "signup"
    ? "Create your account"
    : formPage === "verify"
    ? "Confirm your email"
    : formPage === "recover"
    ? confirming ? "Choose your new password" : "Reset your password"
    : "Welcome back";

  const description = formPage === "signup"
    ? "Enter your email and choose a password."
    : formPage === "verify"
    ? "Enter your password to confirm this email address."
    : formPage === "recover"
    ? confirming
      ? "Enter the new password you chose when you asked for this link."
      : "Enter your email and choose a new password. We will email you a link to confirm it."
    : "Enter your email and password to sign in.";

  const buttonLabel = busy
    ? formPage === "login"
      ? "Signing in…"
      : formPage === "signup" || (formPage === "recover" && !confirming)
      ? "Sending email…"
      : "Confirming…"
    : formPage === "signup"
    ? "Create account"
    : formPage === "verify"
    ? "Confirm email"
    : formPage === "recover"
    ? confirming ? "Reset password" : "Send reset link"
    : "Sign in";

  return (
    <div className="customer-shell">
      <header className="customer-header">
        <a className="brand" href="/">
          <BrandMark />
          diddaemon
        </a>
        <span className="badge">Development preview</span>
      </header>
      <main id="main" className="customer-main">
        <section
          className={`card customer-card${account ? " customer-ready customer-wide" : ""}`}
        >
          <h1>{heading}</h1>
          {error && <p role="alert" className="error">{error}</p>}
          {sent
            ? (
              <div className="customer-message">
                <div className="customer-icon" aria-hidden="true">✉</div>
                {formPage === "recover"
                  ? (
                    <p>
                      If <strong>{email}</strong>{" "}
                      has an account, we sent it a link. Open it to continue.
                    </p>
                  )
                  : (
                    <p>
                      We sent a verification link to <strong>{email}</strong>. Open it to continue.
                    </p>
                  )}
                <a href={`${base}/login`}>Back to sign in</a>
              </div>
            )
            : stage
            ? (
              <div className="customer-progress" aria-live="polite">
                <div className="customer-spinner" aria-hidden="true" />
                <p data-testid="enrollment-stage">{stageText[stage]}</p>
              </div>
            )
            : account && session.current
            ? (
              <AccountHome
                email={email}
                account={account}
                session={session.current}
                onAccount={setAccount}
                onSignOut={() => {
                  start(function* () {
                    // Sign-out clears what the library keeps on this device.
                    const open = session.current;
                    session.current = null;
                    setRequestAuthorizer(null);
                    if (open) yield* call(() => signOut(open));
                    setAccount(null);
                    navigate("/login", "login");
                  });
                }}
              />
            )
            : (
              <>
                <p className="customer-intro">{description}</p>
                <form onSubmit={submit}>
                  <label htmlFor="email">Email</label>
                  <input
                    id="email"
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    required
                    autoFocus
                  />
                  <label htmlFor="password">
                    {formPage === "recover" ? "New password" : "Password"}
                  </label>
                  <input
                    id="password"
                    type="password"
                    autoComplete={["signup", "recover"].includes(formPage)
                      ? "new-password"
                      : "current-password"}
                    minLength={15}
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                  />
                  {(formPage === "signup" || (formPage === "recover" && !confirming)) && (
                    <p className="hint">
                      Use at least 15 characters. Your password never leaves this device.
                    </p>
                  )}
                  <button
                    type="submit"
                    disabled={busy || (["verify"].includes(formPage) && !operationId)}
                  >
                    {buttonLabel}
                  </button>
                </form>
                {formPage === "signup" && (
                  <p className="footlink">
                    Already have an account? <a href={`${base}/login`}>Sign in</a>
                  </p>
                )}
                {formPage === "login" && (
                  <p className="footlink">
                    Forgot your password? <a href={`${base}/recover`}>Reset it</a>
                  </p>
                )}
              </>
            )}
        </section>
        <p className="footer">Private by design. Simple to use.</p>
      </main>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  tenantFound ? <CustomerApp /> : <p role="alert">Not found.</p>,
);
