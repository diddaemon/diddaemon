import React from "react";
import { createRoot } from "react-dom/client";
import { request } from "../../../web/src/api";
import { useWorkflow } from "../../../web/src/useWorkflow";
/** Barrier that lets the browser scenario settle its deliberately pending request. */
let release: (() => void) | undefined;
/** Original fetch implementation restored after this synthetic transport is released. */
const original = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const path =
    new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
  if (path === "/delay") {
    document.documentElement.dataset.delay = "true";
    await new Promise((resolve) => setTimeout(resolve, 24000));
  }
  // Observed transport response; the caller decides whether its status establishes the claim.
  const response = await original(input, init);
  if (path === "/held") {
    document.documentElement.dataset.held = "true";
    init?.signal?.addEventListener("abort", () => {
      document.documentElement.dataset.aborted = "true";
    }, { once: true });
    await new Promise<void>((resolve) => {
      release = resolve;
    });
  }
  return response;
};
/** Fixture for the test scenario; keep the caller's assertions separate from this helper. */
function Fixture() {
  // Workflow operations and visible state rendered by this fixture page.
  const { start, busy, error, notice, setNotice } = useWorkflow();
  return (
    <>
      {["stall", "body", "delay", "held"].map((path) => (
        <button
          type="button"
          key={path}
          disabled={busy}
          onClick={() =>
            start(function* () {
              yield* request(
                "/" + path,
                {},
                "00000000-0000-4000-8000-000000000001",
              );
              setNotice("Complete");
            })}
        >
          {path}
        </button>
      ))}
      <button type="button" onClick={() => release?.()}>Release cleanup</button>
      <output aria-label="Busy">{String(busy)}</output>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Fixture />);
