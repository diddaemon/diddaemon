# diddaemon browser client

The browser presents a simple email-and-password flow on the client library in
`src/client/session.ts`. Each form submission opens a session: the edge key derived from the email
and password, and this device's keri-ts web wallet holding the edge. Passwords are never stored or
sent to the server. The wallet never stores the edge key: the session holds it in memory. The client library does keep the salt the key derives from in `localStorage` (see `SECURITY.md`). Email
confirmation tokens are submitted only when confirming and are then removed from the URL.

The customer routes are `/signup`, `/verify-email`, `/login`, and `/account`. Signup authorizes the
mailbox host for the edge and sends the confirmation email; the link opens a confirmation form that
asks for the password, and an explicit submission verifies the proof and follows enrollment until
the wallet has joined the account root. `/login` signs in (re-joining the root from the server's
pairing data in a new wallet), and the account page shows the root, the account's lead, the members by role and the wallet's health, then the wallet, the issuer console and the verifier console for the capabilities the account has (`hold`, `issue`, `verify`).

## Lifecycle

A mounted page owns an Effection scope. Leaving the page or signing out closes the session: the
wallet first, then the signer. Every authenticated API request is signed by the session's edge with
the versioned HTTP signature contract. The app does not use authentication cookies or transmit
passwords. Email-link visits show a confirmation form; only explicit submission redeems the token.

## Build and acceptance

```sh
npm ci --ignore-scripts
npm run build:web
npx playwright install chromium
DIDDAEMON_BASE_URL=http://127.0.0.1:8008 \
  npx playwright test tests/browser/signup-demo.spec.ts
```

The browser test uses the real backend and captured email; API responses are not mocked. Start the
backend with `ops/test-browser.sh` or point `DIDDAEMON_BASE_URL` at a running test service. Frontend
checks run separately:

```sh
npm run check:browser
deno fmt --no-config --line-width=100 --check web/src tests/browser playwright.config.ts
deno lint --no-config web/src tests/browser playwright.config.ts
```
