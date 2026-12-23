# Load harness

Drives a local diddaemon with many holders (edge-led accounts) and measures where it degrades.
Nothing here runs in CI or in production; the `perf` lines it reads are off unless
`DIDDAEMON_PERF_SAMPLE_MS` is set.

```sh
PERF_PG_ADMIN_URL=postgres://localhost:5432/postgres \
  ops/perf/ramp.sh /tmp/perf/run1 --levels 10,50,100,250,500,1000 --concurrency 8
```

`ramp.sh` (`PERF_PG_ADMIN_URL`'s role must be able to create databases) starts a fresh instance
(`run-server.sh --reset`: its own `_test` database, email capture, tenant `default` with signup
grants for a service-led issuer and a service-led verifier, the custody and agent roles listening
for an inspector on 9230 and 9231), starts `sample.ts`, and runs `load.ts`. At each level `load.ts`
enrolls holders up to the level, waits `--idle-ms` so the sampler sees the idle processes, then runs
the credential lane (issue, accept, present, verify) for `--sample` new holders and `--issuances`
repeated issuances by the one issuer to the first of them.

| File            | What it does                                                                              |
| --------------- | ----------------------------------------------------------------------------------------- |
| `run-server.sh` | one instance on `PERF_PORT` (default 8700) and the two role ports after it                |
| `pin-schema.ts` | pins the test address schema in tenant `default`; `ramp.sh` runs it once the server is up |
| `load.ts`       | the driver; one JSON line per enrollment, credential flow and level mark                  |
| `sample.ts`     | per process every 5 s: CPU since the last sample, RSS, fds, LMDB envs, PG connections     |
| `profile.ts`    | a CPU profile of a role through its inspector, with the top frames                        |
| `idle.sh`       | what each process costs with no traffic: `idle.sh <state-dir> [tenants] [seconds]`        |
| `wake.ts`       | keeps enrolled holders' CustodyAgents open by reading their OOBIs, as open tabs do        |

With `DIDDAEMON_PERF_SAMPLE_MS` set, every process logs `perf {...}` (event-loop lag, memory, open
agents) each interval, the kernel loops log `perf-step {...}` per claimed operation (lease and step
time, outcome), and the Agency logs `perf-agent-open {...}` per opening (`src/runtime/perf.ts`).

## What the driver skips

Each holder's browser is a device Habery as the kernel tests drive it (`tests/helpers/kernel.ts`):
the same edge key, inception, signed requests, seed request, root adoption and IPEX calls, but in
Deno with LMDB instead of the browser's IndexedDB, no page, no service worker, no Argon2 password
stretching in a page. A holder's tab closes once its account is ready, so its CustodyAgent idles
out; `wake.ts` stands in for open tabs without their mailbox poll streams. The driver runs on the
same machine and its own event-loop lag is logged as `process: "driver"`: a slow driver inflates the
latencies it records.

## Result fields

An `enroll` record has `lead: "edge" | "service"` (edge-led holders, service-led issuer and
verifier). It replaces the `kind` field of runs taken before the account model changed; the old
value for a holder maps to `edge`, for the issuer and the verifier to `service`. No other field,
option or timing changed, so results stay comparable with earlier runs; `wake.ts` reads only the
`edge` records.
