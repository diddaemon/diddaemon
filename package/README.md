# @diddaemon/client

DIDDaemon's client library: the browser client (`src/client`), signed HTTP requests
(`src/signing/http.ts`) and the Tenancy API caller of a tenant's manager (`src/tenancy/client.ts`).
The contract is `docs/integration.md` of the diddaemon commit the version was built from.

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

## Releasing

From a clean checkout of the commit to release, with `version` in `package/package.json` set:

```sh
bash ops/build-package.sh
cd package && npm publish
```

`publishConfig.access` is `public`. A version is never republished; fix forward with the next one.

## License

Licensed under the Apache License, Version 2.0. See `LICENSE`.
