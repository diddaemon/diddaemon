/**
 * An HTTPS source for the registry role's observers, which pull only over HTTPS: a CA and a
 * certificate it signs for `localhost` and 127.0.0.1 (made with `openssl`, which must be on the
 * PATH), and a listener that forwards every request unchanged to the registry role, as Caddy does
 * in a deployment.
 */
import { strict as assert } from "node:assert";
import { call, type Operation, resource } from "effection";
import { useTempDirectory } from "../fixtures/directory.ts";

export interface HttpsSource {
  /** `https://127.0.0.1:{port}/keri/registry`: the observers' source base. */
  url: string;
  /** The CA that signs the listener's certificate. */
  caFile: string;
  /** The certificate's DNS name. */
  certName: string;
}

/** Make a CA and a `localhost` certificate it signs in `dir`. */
function* certificate(dir: string): Operation<{ cert: string; key: string }> {
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  const ca = [
    "-keyout",
    `${dir}/ca.key`,
    "-out",
    `${dir}/ca.pem`,
    "-subj",
    "/CN=diddaemon-test-ca",
  ];
  const request = [
    "-keyout",
    `${dir}/key.pem`,
    "-out",
    `${dir}/leaf.csr`,
    "-subj",
    "/CN=localhost",
  ];
  const signing = ["-in", `${dir}/leaf.csr`, "-CA", `${dir}/ca.pem`, "-CAkey", `${dir}/ca.key`];
  const leaf = ["-CAcreateserial", "-out", `${dir}/cert.pem`, "-extfile", `${dir}/ext.cnf`];
  const steps = [
    ["req", "-x509", ...ec, ...ca, "-days", "1"],
    ["req", ...ec, ...request],
    ["x509", "-req", ...signing, ...leaf, "-days", "1"],
  ];
  yield* call(() =>
    Deno.writeTextFile(
      `${dir}/ext.cnf`,
      "basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n" +
        "extendedKeyUsage=serverAuth\n",
    )
  );
  for (const args of steps) {
    const out = yield* call(() =>
      new Deno.Command("openssl", { args, stdout: "null", stderr: "piped" }).output()
    );
    assert.equal(out.code, 0, new TextDecoder().decode(out.stderr));
  }
  return {
    cert: yield* call(() => Deno.readTextFile(`${dir}/cert.pem`)),
    key: yield* call(() => Deno.readTextFile(`${dir}/key.pem`)),
  };
}

/** Serve HTTPS before the registry role listening at `target()` (read per request). */
export function useHttpsSource(target: () => string): Operation<HttpsSource> {
  return resource<HttpsSource>(function* (provide) {
    const dir = yield* useTempDirectory("diddaemon-tls-");
    const { cert, key } = yield* certificate(dir);
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, cert, key, onListen() {} },
      async (req) => {
        const url = new URL(req.url);
        try {
          return await fetch(`${target()}${url.pathname}${url.search}`, {
            method: req.method,
            headers: req.headers,
            body: req.body,
            // @ts-ignore Deno takes duplex for streamed request bodies; lib.dom does not list it.
            duplex: "half",
          });
        } catch {
          return new Response("The registry role is down", { status: 502 });
        }
      },
    );
    try {
      yield* provide({
        url: `https://127.0.0.1:${server.addr.port}/keri/registry`,
        caFile: `${dir}/ca.pem`,
        certName: "localhost",
      });
    } finally {
      yield* call(() => server.shutdown());
    }
  });
}
