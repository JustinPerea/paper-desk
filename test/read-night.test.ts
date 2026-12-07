import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubError, JUSTIN_PRINCIPAL_ID } from "../agent/lib/github";
import { refreshNightLock, releaseNightLock, takeNightLock } from "../agent/lib/night-steps";
import { setClock, todayInNewYork, yesterdayInNewYork } from "../agent/lib/night-io";
import readNight from "../agent/tools/read_night";
import { FakeGitHub } from "./support/fake-github";
import { FakeRenderSandbox } from "./support/local-sandbox";
import { APP_AUTH, runNight, withFakes } from "./support/night-sim";

/** Every date here is relative to a fixed moment, so no test depends on the day it runs. */
const NOW = new Date("2026-12-07T17:00:00Z");
const TODAY = "2026-12-07";
const YESTERDAY = "2026-12-06";
const ID = "2611.27106";

const justinAuth = { authenticator: "github-webhook", principalId: JUSTIN_PRINCIPAL_ID };
const newRepo = () => new FakeGitHub({ "README.md": "paper-desk\n" });

type Turn = () => Promise<unknown>;

/** A tool ctx whose subagent turns are the given functions (an unlisted agent throws), for runs that must stop early. */
function ctxWith(turns: Partial<Record<string, Turn>>, auth: unknown = APP_AUTH) {
  return {
    abortSignal: new AbortController().signal,
    session: { auth: { current: auth } },
    agent: (name: string) => ({
      send: async () => ({
        result: async () => {
          const turn = turns[name];
          if (!turn) throw new Error(`unexpected subagent call: ${name}`);
          return { status: "completed", data: await turn() };
        },
      }),
    }),
  };
}

async function withClock<T>(now: Date, fn: () => Promise<T>): Promise<T> {
  setClock(() => now);
  try {
    return await fn();
  } finally {
    setClock(null);
  }
}

async function night(opts: Partial<Parameters<typeof runNight>[0]> = {}) {
  const sandbox = new FakeRenderSandbox();
  try {
    return await runNight({ date: TODAY, now: NOW, sandbox, publish: false, ...opts });
  } finally {
    sandbox.dispose();
  }
}

type Result = { pr: number | null; verified: boolean; summary: string };

test("read_night refuses past and future dates before any GitHub or model call, on both paths", async () => {
  const github = newRepo();
  await withClock(NOW, () =>
    withFakes(github, async () => {
      const ctx = ctxWith({});
      await assert.rejects(async () => readNight.execute({ date: "2020-01-01" }, ctx as never), /today/i);
      await assert.rejects(async () => readNight.execute({ date: "2099-01-01", arxiv_id: ID }, ctx as never), /today's or yesterday's/i);
      await assert.rejects(async () => readNight.execute({ date: "2026-12-05", arxiv_id: ID }, ctx as never), /today's or yesterday's/i);
    }),
  );
  assert.deepEqual(github.calls, []);
});

test("the yesterday rule: a rerun may name yesterday's night, the scheduled run may not", async () => {
  const github = newRepo();
  await withClock(NOW, () =>
    withFakes(github, async () => {
      await assert.rejects(async () => readNight.execute({ date: YESTERDAY }, ctxWith({}) as never), /only today's date/i);
    }),
  );
  assert.deepEqual(github.calls, [], "the scheduled run is refused before any GitHub call");

  const rerun = await night({ date: YESTERDAY, arxiv_id: ID, github: newRepo() });
  assert.notEqual(rerun.night.pr, null, rerun.night.summary);
  assert.ok(rerun.github.refs.has(`night/${YESTERDAY}`));
});

test("read_night still checks the caller before the date", async () => {
  await assert.rejects(
    async () => readNight.execute({ date: "2020-01-01" }, ctxWith({}, { authenticator: "none", principalId: "anonymous" }) as never),
    /read_night runs only in the nightly session or for Justin/,
  );
});

test("a rerun on an open PR works: same branch, same PR, no night-branch claim, lock released", async () => {
  const first = await night();
  assert.equal(first.night.pr, 1, first.night.summary);
  assert.deepEqual(first.github.locks(), [], "the lock is released after a night that finished");
  const headBefore = first.github.refs.get(`night/${TODAY}`);

  const again = await night({ github: first.github, arxiv_id: ID });
  assert.equal(again.night.pr, 1, again.night.summary);
  assert.equal(first.github.pulls.size, 1, "the rerun reuses the open PR");
  assert.notEqual(first.github.refs.get(`night/${TODAY}`), headBefore, "the rerun wrote to the same branch");
  assert.deepEqual(first.github.locks(), []);
  assert.ok(!again.turns.some((t) => t.agent === "picker"), "a named paper skips the picker");
  // the scheduled run's night-branch claim is not taken on the rerun path: only the lock ref is created
  const creates = first.github.calls.filter((c) => c === "POST /git/refs");
  assert.equal(creates.length, 3, "first run: lock and branch claim; rerun: lock only");
});

test("the scheduled run is still refused when a PR is open for its date", async () => {
  const first = await night();
  assert.equal(first.night.pr, 1);
  const second = await night({ github: first.github });
  assert.equal(second.night.pr, null);
  assert.match(second.night.summary, /already has PR #1 open/);
  assert.deepEqual(first.github.locks(), [], "a refusal after taking the lock releases it");
});

test("two concurrent runs of one date: one wins and the other is refused", async () => {
  const github = newRepo();
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  // The first run holds the lock inside the picker's turn; it then returns no usable id, so the run ends without a night.
  const picker: Turn = async () => {
    enter();
    await gate;
    return { arxiv_ids: ["0000.00000"], reasons: "" };
  };
  await withClock(NOW, () =>
    withFakes(github, async () => {
      const run1 = readNight.execute({ date: TODAY }, ctxWith({ picker }) as never) as Promise<Result>;
      await entered;
      assert.deepEqual(github.locks(), [`night-lock/${TODAY}`]);
      const arxivCalls = github.calls.length;
      // a scheduled run and Justin's rerun are both refused while the lock is held
      for (const arxiv_id of [undefined, ID]) {
        const refused = (await readNight.execute({ date: TODAY, ...(arxiv_id ? { arxiv_id } : {}) }, ctxWith({}, justinAuth) as never)) as Result;
        assert.equal(refused.pr, null);
        assert.match(refused.summary, /Another run of night 2026-12-07 is in progress/);
      }
      assert.ok(github.calls.length > arxivCalls, "the refused runs only read GitHub");
      assert.equal(github.refs.has(`night/${TODAY}`), true, "the first run's branch claim is untouched by the refused runs");
      open();
      const done = await run1;
      assert.match(done.summary, /picker returned no id/);
    }),
  );
  assert.deepEqual(github.locks(), [], "the winner released the lock");
  assert.equal(github.refs.has(`night/${TODAY}`), false, "and its empty branch claim");
});

test("the lock is released when a step throws", async () => {
  const github = newRepo();
  await withClock(NOW, () =>
    withFakes(github, async () => {
      const boom: Turn = async () => {
        throw new Error("boom");
      };
      await assert.rejects(async () => readNight.execute({ date: TODAY }, ctxWith({ picker: boom }) as never), /boom/);
    }),
  );
  assert.deepEqual(github.locks(), []);
  assert.equal(github.refs.has(`night/${TODAY}`), false);
});

const MIN = 60 * 1000;
const LOCK_REF = `night-lock/${TODAY}`;

/** Runs fn with Date.now moved forward by whatever `advance` has added, so a test can let a lock age without waiting. */
async function withTimeTravel<T>(fn: (advance: (ms: number) => void) => Promise<T>): Promise<T> {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  try {
    return await fn((ms) => (offset += ms));
  } finally {
    Date.now = real;
  }
}

test("a lock older than 90 minutes is stale: the next run takes it over by a fast-forward update, never a delete", async () => {
  const github = newRepo();
  const stale = github.plantLock(TODAY, 91 * MIN);
  const run = await night({ github });
  assert.equal(run.night.pr, 1, run.night.summary);
  assert.deepEqual(github.locks(), [], "the new run's lock was released");
  assert.ok(github.calls.includes(`PATCH /git/refs/heads/night-lock/${TODAY}`));
  const firstPatch = github.calls.findIndex((c) => c.startsWith("PATCH "));
  const firstDelete = github.calls.findIndex((c) => c.startsWith("DELETE /git/refs/heads/night-lock"));
  assert.ok(firstPatch >= 0 && firstDelete > firstPatch, "the takeover is an update; the only delete is the run's own release, after it");
  assert.ok(github.commits.has(stale));
});

test("a lock younger than 90 minutes but older than 60 is still live", async () => {
  const github = newRepo();
  const held = github.plantLock(TODAY, 80 * MIN);
  const run = await night({ github });
  assert.equal(run.night.pr, null);
  assert.equal(github.refs.get(LOCK_REF), held);
});

test("a lock younger than 90 minutes is live: the run is refused and the lock is left alone", async () => {
  const github = newRepo();
  const held = github.plantLock(TODAY, 5 * 60 * 1000);
  const run = await night({ github });
  assert.equal(run.night.pr, null);
  assert.match(run.night.summary, /in progress/);
  assert.equal(github.refs.get(`night-lock/${TODAY}`), held);
  assert.equal(github.refs.has(`night/${TODAY}`), false, "nothing else was started");
  assert.equal(run.turns.length, 0);
});

test("two runs that both saw the same stale lock: exactly one takes it", async () => {
  const github = newRepo();
  const stale = github.plantLock(TODAY, 100 * MIN);
  const [a, b] = await withFakes(github, () => Promise.all([takeNightLock(TODAY, "run-a"), takeNightLock(TODAY, "run-b")]));
  const winners = [a, b].filter((x) => x !== null);
  assert.equal(winners.length, 1, "one wins and one is refused");
  assert.equal(github.refs.get(LOCK_REF), winners[0]);
  // The two runs interleaved: both read the stale commit before either moved the ref.
  const readsOfStale = github.calls.map((c, i) => (c === `GET /git/commits/${stale}` ? i : -1)).filter((i) => i >= 0);
  const firstPatch = github.calls.findIndex((c) => c.startsWith("PATCH "));
  assert.equal(readsOfStale.length, 2);
  assert.ok(Math.max(...readsOfStale) < firstPatch, "both saw the stale lock before the first update");
  assert.ok(!github.calls.some((c) => c.startsWith("DELETE ")), "a takeover never deletes");
  assert.deepEqual(github.commits.get(winners[0]!)!.parents, [stale]);
});

test("a heartbeat keeps a long run's lock from going stale", async () => {
  const github = newRepo();
  await withTimeTravel((advance) =>
    withFakes(github, async () => {
      let sha = (await takeNightLock(TODAY, "run-a"))!;
      advance(60 * MIN);
      sha = await refreshNightLock(TODAY, sha, "run-a");
      advance(60 * MIN); // 120 minutes since the lock was made, 60 since its heartbeat
      assert.equal(await takeNightLock(TODAY, "run-b"), null, "still live");
      assert.equal(github.refs.get(LOCK_REF), sha);
      advance(31 * MIN); // 91 minutes since the last heartbeat
      const taken = await takeNightLock(TODAY, "run-b");
      assert.notEqual(taken, null, "stale once the heartbeat is 90 minutes old");
    }),
  );
});

test("a heartbeat after another run took the lock stops the first run, and release leaves the new lock alone", async () => {
  const github = newRepo();
  await withTimeTravel((advance) =>
    withFakes(github, async () => {
      const mine = (await takeNightLock(TODAY, "run-a"))!;
      advance(91 * MIN);
      const theirs = (await takeNightLock(TODAY, "run-b"))!;
      assert.notEqual(theirs, null);
      await assert.rejects(() => refreshNightLock(TODAY, mine, "run-a"), /taken by another run/);
      assert.equal(github.refs.get(LOCK_REF), theirs, "the heartbeat did not touch the new lock");
      await releaseNightLock(TODAY, mine);
      assert.equal(github.refs.get(LOCK_REF), theirs, "release leaves another run's lock alone");
      await releaseNightLock(TODAY, theirs);
      assert.deepEqual(github.locks(), [], "the owner's release deletes it");
    }),
  );
});

test("read_night stops at its next heartbeat when another run took the lock, and does not release it", async () => {
  const github = newRepo();
  let foreign = "";
  github.intercept = (_method, path) => {
    if (!foreign && path.startsWith("/contents/")) {
      foreign = github.plantLock(TODAY, 0); // another run replaced the lock between our steps
    }
  };
  await withClock(NOW, () =>
    withFakes(github, async () => {
      await assert.rejects(async () => readNight.execute({ date: TODAY, arxiv_id: ID }, ctxWith({}) as never), /taken by another run/);
    }),
  );
  assert.ok(foreign);
  assert.equal(github.refs.get(LOCK_REF), foreign, "the other run's lock is still there");
  assert.ok(!github.calls.some((c) => c.startsWith("DELETE /git/refs/heads/night-lock")));
});

test("a step retry with the same token reuses its own lock; another token is refused", async () => {
  const github = newRepo();
  await withFakes(github, async () => {
    const first = (await takeNightLock(TODAY, "run-a"))!;
    // the create's response was lost and the step ran again
    assert.equal(await takeNightLock(TODAY, "run-a"), first);
    assert.equal(await takeNightLock(TODAY, "run-b"), null);
    assert.equal(github.refs.get(LOCK_REF), first);
    // a heartbeat retried after its update landed finds its own token on the lock
    const next = await refreshNightLock(TODAY, first, "run-a");
    assert.equal(await refreshNightLock(TODAY, first, "run-a"), github.refs.get(LOCK_REF), "the retry adopts the lock it already moved");
    assert.notEqual(next, first);
  });
});

test("a 422 on create that is not 'already exists' throws instead of reporting another run", async () => {
  const github = newRepo();
  github.intercept = (method, path) => (method === "POST" && path === "/git/refs" ? { status: 422, json: { message: "Object does not exist" } } : undefined);
  await withFakes(github, async () => {
    await assert.rejects(
      () => takeNightLock(TODAY, "run-a"),
      (e: unknown) => e instanceof GitHubError && e.status === 422 && /Object does not exist/.test(e.message),
    );
  });
});

test("a ref that vanishes mid-takeover is retried once, then refused", async () => {
  const github = newRepo();
  github.plantLock(TODAY, 100 * MIN);
  let patches = 0;
  let planted = false;
  github.intercept = (method, path) => {
    if (method === "PATCH" && path.includes("night-lock")) {
      patches++;
      github.refs.delete(LOCK_REF); // gone between our read and our update
    } else if (method === "POST" && path === "/git/refs" && patches > 0) {
      github.plantLock(TODAY, 0); // the retry's create loses to a run that got in first...
      planted = true;
    } else if (method === "GET" && path.endsWith(`/git/ref/heads/${LOCK_REF}`) && planted) {
      github.refs.delete(LOCK_REF); // ...and that lock is gone again by the time we read it
    }
  };
  await withFakes(github, async () => {
    assert.equal(await takeNightLock(TODAY, "run-a"), null);
  });
  assert.equal(patches, 1);
  assert.ok(planted, "the retry ran");
  assert.ok(!github.calls.some((c) => c.startsWith("DELETE ")));
});

test("a vanished ref on the first round is retried and the take succeeds", async () => {
  const github = newRepo();
  github.plantLock(TODAY, 100 * MIN);
  let once = true;
  github.intercept = (method, path) => {
    if (once && method === "PATCH") {
      once = false;
      github.refs.delete(LOCK_REF);
    }
  };
  await withFakes(github, async () => {
    const sha = await takeNightLock(TODAY, "run-a");
    assert.equal(github.refs.get(LOCK_REF), sha);
  });
});

test("todayInNewYork and yesterdayInNewYork follow New York's calendar, across UTC midnight and a 25-hour day", () => {
  assert.equal(todayInNewYork(new Date("2026-12-04T02:00:00Z")), "2026-12-03");
  assert.equal(todayInNewYork(new Date("2026-12-04T06:00:00Z")), "2026-12-04");
  assert.equal(yesterdayInNewYork(new Date("2026-12-04T02:00:00Z")), "2026-12-02");
  assert.equal(yesterdayInNewYork(new Date("2026-11-02T04:30:00Z")), "2026-10-31", "11-01 is 25 hours long; 04:30Z is its last hour");
  assert.equal(yesterdayInNewYork(new Date("2026-03-09T12:00:00Z")), "2026-03-08");
});
