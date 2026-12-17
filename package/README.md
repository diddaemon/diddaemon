# @diddaemon/client

DIDDaemon's client library: the browser client (`src/client`), the issuer client of an
organization's server (`src/client/issuer.ts`), signed HTTP requests (`src/signing/http.ts`) and the
Tenancy API caller of a tenant's manager (`src/tenancy/client.ts`). The contract is
`docs/integration.md` of the diddaemon commit the version was built from.

## Install

```sh
npm install @diddaemon/client
```

It ships JavaScript with declarations. No alias and no TypeScript setting is needed: the `cesr`
import of the sources is `cesr-ts` here.

## Modules

| Import                             | Source                        | Where it runs                            |
| ---------------------------------- | ----------------------------- | ---------------------------------------- |
| `@diddaemon/client/session`        | `src/client/session.ts`       | browser; Node 24 before the wallet opens |
| `@diddaemon/client/credentials`    | `src/client/credentials.ts`   | browser (IndexedDB)                      |
| `@diddaemon/client/device-store`   | `src/client/device-store.ts`  | browser and Node 24                      |
| `@diddaemon/client/edge`           | `src/client/edge.ts`          | browser and Node 24                      |
| `@diddaemon/client/edge-evidence`  | `src/client/edge-evidence.ts` | browser and Node 24                      |
| `@diddaemon/client/email`          | `src/client/email.ts`         | browser and Node 24                      |
| `@diddaemon/client/issuer`         | `src/client/issuer.ts`        | Node 24, Deno, Bun (an issuer's server)  |
| `@diddaemon/client/signing/http`   | `src/signing/http.ts`         | browser and Node 24                      |
| `@diddaemon/client/tenancy/client` | `src/tenancy/client.ts`       | Node 24 (a manager's server)             |
| `@diddaemon/client/tenancy/name`   | `src/tenancy/name.ts`         | anywhere                                 |

The dependencies are pinned to the versions diddaemon pins (`keri-ts`, `@keri-ts/wallet`, `cesr-ts`,
`effection`, `@noble/hashes`); `ops/check-package-deps.mjs` fails the build when they differ. A page
using the session needs the CSP `script-src 'self' 'wasm-unsafe-eval'` (`docs/integration.md`
section 5).

Under Node, `openSession` keeps the edge secret and the seed in process memory unless given a
`storage` (`DeviceStorage`: Web Storage's `getItem`, `setItem`, `removeItem`, `key`, `length`), and
`authorizeAgent` needs no wallet, so a manager's server can authorize a service-led account's agent
as its edge. Opening the wallet itself (`signIn`, `completeEnrollment`) needs IndexedDB.

`@diddaemon/client/issuer` signs in as an organization's service-led account from its tenant, email
and password, and issues, lists and revokes its credentials. It issues to any holder by an OOBI of
the holder's root, from any host, or by an AID its agent already resolved; `discover` finds a
holder's OOBI by email, in the organization's tenant or in another tenant that granted the
organization's root (`{ tenant, email }`). Every refusal is one `DiddaemonError` with the HTTP
status and the service's code. Its import graph has no browser global and no `node:` module;
`ops/check-package.mjs` checks the built package for that.

```ts
import { createIssuerClient } from "@diddaemon/client/issuer";
import { run } from "effection";

const issuer = await run(() => createIssuerClient({ origin, tenant, email, password }));
const { oobi } = await run(() =>
  issuer.discover({ tenant: "residents", email: "alex@example.test" })
);
const issued = await run(() =>
  issuer.issue({
    schema,
    attributes,
    operationId: crypto.randomUUID(),
    recipient: { oobi },
  })
);
```

The Tenancy caller's `grantRecipient`, `listRecipientGrants`, `readRecipientGrant` and
`deleteRecipientGrant` manage which outside issuers may discover the tenant's holders by email
(issuing to an OOBI needs no grant); `pinIssuer`, `listPinnedIssuers`, `readPinnedIssuer` and
`unpinIssuer` the issuers its relying parties trust.

## Releasing

From a clean checkout of the commit to release, with `version` in `package/package.json` set:

```sh
bash ops/build-package.sh
cd package && npm publish
```

`bash ops/build-package.sh <directory>` also writes the `npm pack` tarball there, for a consumer
that depends on it by `file:` before a release.

`publishConfig.access` is `public`. A version is never republished; fix forward with the next one.

## License

Licensed under the Apache License, Version 2.0. See `LICENSE`.
