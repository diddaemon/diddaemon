/**
 * The HTTPS source ops/run-local.sh gives the registry role's observers, which pull only over
 * HTTPS: a listener at a FIXED port in front of the registry role's loopback port, as Caddy is in
 * a deployment.
 *
 * Usage: deno run -A ops/local-registry-source.ts <listen-port> <registry-port> <tls-dir> <out-file>
 *
 * A registry keeps the source URL in effect when it was made, and observers keep calling it. A
 * source on a new port, or with a new CA, after a restart would leave every credential issued
 * before it unverifiable. So the port is the caller's, and the CA and the certificate it signs
 * for `localhost` and 127.0.0.1 are made once with `openssl` in <tls-dir> and kept (loopback only,
 * never shipped). ops/browser-registry-source.ts is the throwaway source of one test run.
 *
 * Writes `{"url", "caFile"}` to <out-file> once it listens, then serves until stopped.
 */
const [listen, registry, dir, outFile] = Deno.args;
if (!/^\d+$/.test(listen ?? "") || !/^\d+$/.test(registry ?? "") || !dir || !outFile) {
  console.error(
    "Usage: local-registry-source.ts <listen-port> <registry-port> <tls-dir> <out-file>",
  );
  Deno.exit(2);
}

async function openssl(...args: string[]): Promise<void> {
  const out = await new Deno.Command("openssl", { args, stdout: "null", stderr: "piped" })
    .output();
  if (!out.success) {
    throw new Error(`openssl ${args[0]} failed: ${new TextDecoder().decode(out.stderr)}`);
  }
}

const exists = (path: string) => Deno.stat(path).then(() => true, () => false);

/** The kept CA and loopback certificate in `dir`, made on the first start. */
async function certificate(): Promise<{ cert: string; key: string }> {
  const kept = await Promise.all(
    ["ca.pem", "cert.pem", "key.pem"].map((f) => exists(`${dir}/${f}`)),
  );
  if (!kept.every(Boolean)) {
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
    await Deno.writeTextFile(
      `${dir}/ext.cnf`,
      "basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n" +
        "extendedKeyUsage=serverAuth\n",
    );
    const ca = ["-keyout", `${dir}/ca.key`, "-out", `${dir}/ca.pem`];
    await openssl("req", "-x509", ...ec, ...ca, "-subj", "/CN=diddaemon-local-ca", "-days", "825");
    const leaf = ["-keyout", `${dir}/key.pem`, "-out", `${dir}/leaf.csr`, "-subj", "/CN=localhost"];
    await openssl("req", ...ec, ...leaf);
    await openssl(
      "x509",
      "-req",
      ...["-in", `${dir}/leaf.csr`, "-CA", `${dir}/ca.pem`, "-CAkey", `${dir}/ca.key`],
      ...["-CAcreateserial", "-out", `${dir}/cert.pem`, "-extfile", `${dir}/ext.cnf`],
      ...["-days", "825"],
    );
  }
  return {
    cert: await Deno.readTextFile(`${dir}/cert.pem`),
    key: await Deno.readTextFile(`${dir}/key.pem`),
  };
}

const { cert, key } = await certificate();
const target = `http://127.0.0.1:${registry}`;
const server = Deno.serve(
  { hostname: "127.0.0.1", port: Number(listen), cert, key, onListen() {} },
  async (request) => {
    const url = new URL(request.url);
    try {
      // Deno takes duplex for a streamed request body; RequestInit does not list it.
      const init = { method: request.method, headers: request.headers, body: request.body };
      return await fetch(`${target}${url.pathname}${url.search}`, {
        ...init,
        duplex: "half",
      } as RequestInit);
    } catch {
      return new Response("The registry role is down", { status: 502 });
    }
  },
);
const url = `https://127.0.0.1:${listen}/keri/registry`;
await Deno.writeTextFile(`${outFile}.tmp`, JSON.stringify({ url, caFile: `${dir}/ca.pem` }));
await Deno.rename(`${outFile}.tmp`, outFile);
await server.finished;
