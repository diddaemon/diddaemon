# Self-hosting diddaemon

This runs diddaemon on one Linux host with Docker Compose: the app, PostgreSQL and the Caddy proxy.
Read [SECURITY.md](../SECURITY.md) first. It lists what is known to be weak.

## What you need

- A host with Docker and the Compose plugin, and ports 80 and 443 open.
- A DNS name that points at the host. Caddy gets a certificate for it.
- A [Resend](https://resend.com) API key for a domain you control. Signup and recovery links are
  sent by email from `no-reply@` your host name, or from `DIDDAEMON_EMAIL_FROM`.

## Start

From a checkout of this repository:

```sh
docker build --target runtime -t diddaemon:local .

cd ops
cp app.env.example app.env
```

Edit `app.env`:

- Set `RESEND_API_KEY`.
- Keep `DIDDAEMON_INITIALIZE_SECRETS=1` for the first start only. It creates the vault key. Remove
  it afterwards.
- Set `DIDDAEMON_SIGNUP_GRANTS` for the issuers and verifiers you want, or delete the line.
- Set `DIDDAEMON_ALLOWED_ORIGINS` to the web applications that call the service from the browser, or
  delete the line.

Create `ops/.env` for Compose:

```sh
DIDDAEMON_SITE=diddaemon.example.org
POSTGRES_PASSWORD=<output of: openssl rand -hex 32>
```

Start it:

```sh
docker compose up -d --wait
curl -fsS https://diddaemon.example.org/readyz
```

`DIDDAEMON_SITE` is the host name only, with no scheme. The service uses `https://` plus that name
as its public origin. Every setting the code reads is named in
[`ops/app.env.example`](../ops/app.env.example).

## Run only one

Run exactly one `app` container against a database and its volumes. Never scale it, and never start
a second copy beside it. See [ops/README.md](../ops/README.md).

## State and backup

All state is in two Docker volumes: `protocol_data` (the vault key file and every account's
keystores) and `postgres_data`. The vault key opens every keystore. Back up and restore the two
volumes together, or neither. Stop the app before you copy them. Keep the backup encrypted: it holds
keys.

Losing `protocol_data` loses every account's keystore. Losing only the vault key file makes the
keystores unreadable.

## Upgrade

Build the new image, then restart:

```sh
docker build --target runtime -t diddaemon:local .
docker compose up -d --wait
```

Take a backup first. There is no automatic rollback across a change of stored state.

## Optional parts

- Billing is off. [ops/stripe-setup.md](../ops/stripe-setup.md) turns it on with Stripe.
- The browser client and request signing are published as `@diddaemon/client`. To call the service
  from your own web application, read [integration.md](integration.md).
- The app serves a landing page at `/landing` (source in `web/landing`). Its links point at the
  project's own hosted service. Change them in `web/landing/art/landing.template.html` and run
  `node web/landing/art/gen.mjs` before you use that page.
