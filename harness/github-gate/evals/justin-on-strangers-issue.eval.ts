import { randomUUID } from "node:crypto";
import { defineEval } from "eve/evals";
import type { GateRecord } from "../agent/lib/record";
import { STRANGER_OPENED_ISSUE } from "../agent/lib/record";
import { equals, satisfies } from "eve/evals/expect";
import { freshInstallation, issueComment, JUSTIN, waitFor, webhookInit } from "./webhook";

const QUIET_MS = 15_000;

/**
 * Justin's own signed comment on an issue a stranger opened reaches the gate, which asks the (fake) API who opened
 * it, gets a stranger, and starts nothing: no turn and no reply. The opener check is what keeps a stranger's issue
 * text out of the agent's context.
 */
export default defineEval({
  timeoutMs: 120_000,
  async test(t) {
    const installation = freshInstallation();
    const init = webhookInit(JSON.stringify(issueComment(JUSTIN, STRANGER_OPENED_ISSUE, randomUUID(), installation)));
    const res = await t.target.fetch("/eve/v1/github", init);
    t.check(res.status, equals(200));
    t.check(await res.json(), equals({ ok: true }));

    const gate = await waitFor((r) => r.kind === "gate" && r.deliveryId === init.deliveryId, 30_000);
    t.check(
      gate[0],
      satisfies((g: GateRecord | undefined) => g?.kind === "gate" && g.dispatched === false && g.authorId === JUSTIN.id, "the gate refused Justin on a stranger's issue"),
    );

    await new Promise((r) => setTimeout(r, QUIET_MS));
    const turns = await waitFor((r) => r.kind === "turn.started" && r.issueNumber === STRANGER_OPENED_ISSUE, 1);
    t.check(turns, satisfies((a: typeof turns) => a.length === 0, "no turn started"));
    const replies = await waitFor((r) => r.kind === "api" && r.method === "POST" && r.path.endsWith(`/issues/${STRANGER_OPENED_ISSUE}/comments`), 1);
    t.check(replies, satisfies((a: typeof replies) => a.length === 0, "nothing was posted"));
  },
});
