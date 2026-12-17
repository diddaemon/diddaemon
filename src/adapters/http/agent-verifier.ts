import { signInternal } from "../../core/app/internal.ts";
import type { AgentVerifier } from "../../core/ports/agent-verifier.ts";
import type { Clock } from "../../core/ports/clock.ts";
import type { SigningIdentity } from "../../core/app/internal.ts";

/** What an agent's re-check answers. */
type VerifyResult = Awaited<ReturnType<AgentVerifier["verify"]>>;

/** How long the gateway waits for an agent's re-check before it gives up. */
const VERIFY_TIMEOUT_MS = 15_000;

/**
 * Asks an account's ServiceAgent to re-check presented bytes: one POST to the agent role's
 * internal route at its loopback URL, outside the `/keri/agent/*` prefix this gateway forwards,
 * signed with the gateway's service AID. The agent role refuses it unsigned.
 */
export class HttpAgentVerifier implements AgentVerifier {
  constructor(
    private readonly agentRole: string,
    private readonly identity: SigningIdentity,
    private readonly clock: Clock,
  ) {}

  async verify(tenant: string, account: string, presented: string): Promise<VerifyResult> {
    const url = `${this.agentRole}/internal/${tenant}/${account}/verify`;
    let response: Response;
    try {
      const request = await signInternal(
        new Request(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ presented }),
        }),
        this.identity,
        tenant,
        this.clock,
      );
      // Bounded like any agent answer: past it, the agent cannot answer.
      response = await fetch(request, { signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS) });
    } catch (error) {
      throw unanswered(account, error);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The agent answered HTTP ${response.status}`);
    }
    try {
      return await response.json() as VerifyResult;
    } catch (error) {
      throw unanswered(account, error);
    }
  }
}

/** The error a failed call to the agent throws, logged with the account it was for. */
function unanswered(account: string, error: unknown): Error {
  console.error("verify on the account's agent failed", account, error);
  return new Error("The agent did not answer the verification.");
}
