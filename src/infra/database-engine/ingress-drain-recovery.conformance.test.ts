import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  admitFollowupRunLifecycle,
  enqueueFollowupRun,
  scheduleFollowupDrain,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { reserveSteerCandidate } from "../../auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import {
  bindIngressLifecycleToReplyOptions,
  type ChannelIngressDispatchLifecycle,
} from "../../channels/message/ingress-drain-lifecycle.js";
import {
  createChannelIngressDrain,
  isIngressAdoptionLostError,
  type CreateChannelIngressDrainOptions,
} from "../../channels/message/ingress-drain.js";
import { createChannelIngressQueue } from "../../channels/message/ingress-queue.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

type Payload = { text: string };
type Event = Parameters<CreateChannelIngressDrainOptions<Payload>["dispatchClaimedEvent"]>[0];

const MARKER = "channel_ingress_owner_exited";
const HELD = "recovery_cause_unknown";
const SETTINGS = { mode: "followup", debounceMs: 0, cap: 50, dropPolicy: "old" } as const;
const engines = mixedAgentConnection ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);

function fixture() {
  const accountId = randomUUID();
  const now = () => Date.now();
  const queue = createChannelIngressQueue<Payload>({ channelId: "test", accountId, now });
  const logs: string[] = [];
  const notices: Array<[string, string]> = [];
  const cleanups: Array<() => void> = [];
  const claimed = async (id: string) =>
    expectDefined(
      (await queue.listClaims()).find((row) => row.id === id),
      `claim ${id}`,
    );
  return {
    accountId,
    queue,
    logs,
    notices,
    claimed,
    dispose: () => cleanups.forEach((cleanup) => cleanup()),
    enqueue: async (id: string, laneKey: string, receivedAt: number) =>
      await queue.enqueue(id, { text: `private ${id}` }, { laneKey, receivedAt }),
    crashWhilePreparing: async (...ids: string[]) => {
      for (const id of ids) {
        expect(await queue.claim(id, { ownerId: "exited" })).not.toBeNull();
      }
      expect(
        await queue.recoverStaleClaims({
          staleMs: 0,
          now: Date.now() + 1,
          recordAbandonedAttempt: () => true,
        }),
      ).toBe(ids.length);
    },
    drain: (
      dispatchClaimedEvent: CreateChannelIngressDrainOptions<Payload>["dispatchClaimedEvent"],
      options: Partial<CreateChannelIngressDrainOptions<Payload>> = {},
    ) => {
      const drain = createChannelIngressDrain<Payload>({
        queue,
        now,
        dispatchClaimedEvent,
        onLog: (message) => logs.push(message),
        onDeadLetter: (event, failure) => {
          notices.push([event.id, failure.reason]);
        },
        ...options,
      });
      cleanups.push(() => drain.dispose());
      return drain;
    },
    mailbox: (execute: (run: FollowupRun) => Promise<void> = admitFollowupRunLifecycle) => {
      const key = `agent:main:${randomUUID()}`;
      cleanups.push(() => clearFollowupQueue(key, "reset"));
      const run = (event: Pick<Event, "id">, lifecycle?: ChannelIngressDispatchLifecycle) => {
        const bound =
          lifecycle && bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle;
        return createQueueTestRun(
          {
            prompt: event.id,
            messageId: event.id,
            turnAdoptionLifecycle: bound,
            abortSignal: bound?.abortSignal,
          },
          { sessionKey: key },
        );
      };
      const enqueue = (source: FollowupRun) =>
        expect(enqueueFollowupRun(key, source, SETTINGS, "none", execute, false)).toBe(true);
      return { key, run, enqueue, start: () => scheduleFollowupDrain(key, execute) };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

async function startProcess(f: Fixture, env: Record<string, string>) {
  const support = path.resolve(
    "src/infra/database-engine/ingress-drain-recovery.process.test-support.ts",
  );
  const child = spawn(
    process.execPath,
    ["--import", pathToFileURL(path.resolve("scripts/tsx.mjs")).href, support],
    {
      env: { ...process.env, NODE_OPTIONS: "", TEST_ACCOUNT: f.accountId, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  child.stderr.on("data", (chunk) => (output += String(chunk)));
  const guard = setTimeout(() => child.kill("SIGTERM"), 45_000);
  const [code, signal] = await once(child, "close");
  clearTimeout(guard);
  const ran = [...output.matchAll(/^ran=(.*)$/gmu)].map(
    (match): { id: string; attempts?: number; recovery?: unknown } => JSON.parse(match[1]!),
  );
  return { end: signal ?? code, ran, output };
}

describe.each(engines)("%s ingress drain recovery", (engine) => {
  useMixedAgentPair(engine, "sqlite");
  const fixtures: Fixture[] = [];
  const open = () => {
    const f = fixture();
    fixtures.push(f);
    return f;
  };
  afterEach(() => {
    for (const f of fixtures.splice(0)) {
      f.dispose();
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("charges only the message that kills the process, not the ones queued behind it", async () => {
    const f = open();
    for (const [index, id] of ["killer", "waiter-1", "waiter-2"].entries()) {
      await f.enqueue(id, "room", index + 1);
    }
    const env = { TEST_KILLER: "killer", TEST_WAITERS: "waiter-1,waiter-2" };

    const first = await startProcess(f, env);
    expect(first.end, first.output).toBe("SIGKILL");
    expect(first.ran.map(({ id }) => id)).toEqual(["killer"]);

    const second = await startProcess(f, env);
    expect(second.end, second.output).toBe("SIGKILL");
    expect(second.ran).toMatchObject([
      { id: "killer", attempts: 1, recovery: { needsIsolation: true, attemptIsolated: true } },
    ]);

    const third = await startProcess(f, env);
    expect(third.end, third.output).toBe(0);
    expect(third.ran).toMatchObject([
      { id: "waiter-1", attempts: 0 },
      { id: "waiter-2", attempts: 0 },
    ]);
    expect(await f.queue.listFailed!()).toMatchObject([
      { id: "killer", attempts: 2, reason: MARKER },
    ]);
  }, 150_000);

  it("sets a killer aside after its own try, even when it first waited behind a turn", async () => {
    const f = open();
    await f.enqueue("killer", "room", 1);

    const bystander = await startProcess(f, { TEST_KILLER: "local", TEST_LOCAL_TURN: "killer" });
    expect(bystander.end, bystander.output).toBe("SIGKILL");
    for (const attempts of [0, 1]) {
      const killed = await startProcess(f, { TEST_KILLER: "killer", TEST_LOCAL_TURN: "killer" });
      expect(killed.end, killed.output).toBe("SIGKILL");
      expect(killed.ran).toMatchObject([
        { id: "local" },
        { id: "killer", attempts, recovery: { attemptIsolated: attempts === 1 } },
      ]);
    }
    const last = await startProcess(f, {});
    expect(last.end, last.output).toBe(0);
    expect(last.ran).toEqual([]);
    expect(await f.queue.listFailed!()).toMatchObject([
      { id: "killer", attempts: 2, reason: MARKER },
    ]);
  }, 200_000);

  it.each([
    { path: "gated queue", phase: "waiting" },
    { path: "copied without the gate", phase: "preparing" },
    { path: "steer candidate", phase: "preparing" },
  ] as const)("records a source on the $path as $phase", async ({ path: route, phase }) => {
    const f = open();
    await f.enqueue("source", "room", 1);
    const mark = vi.spyOn(f.queue, "markWaiting");
    const mailbox = f.mailbox();
    let parked: ReturnType<typeof reserveSteerCandidate>;
    const drain = f.drain((event, lifecycle) => {
      if (route === "copied without the gate") {
        const { queuedPreparation: _gate, ...copied } = lifecycle;
        mailbox.enqueue(mailbox.run(event, copied));
      } else if (route === "steer candidate") {
        parked = reserveSteerCandidate(
          mailbox.key,
          mailbox.run(event, lifecycle),
          SETTINGS,
          admitFollowupRunLifecycle,
        );
      } else {
        mailbox.enqueue(mailbox.run(event, lifecycle));
      }
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await drain.waitForIdle();
    if (phase === "waiting") {
      await vi.waitFor(async () =>
        expect((await f.claimed("source")).recovery).toMatchObject({ phase: "waiting" }),
      );
      return;
    }
    await f.queue.listPending();
    expect(mark).not.toHaveBeenCalled();
    expect((await f.claimed("source")).recovery?.phase ?? "preparing").toBe("preparing");
    if (route === "steer candidate") {
      expectDefined(parked!, "parked steer");
      const order: string[] = [];
      mark.mockImplementation(async () => {
        order.push("waiting");
        return true;
      });
      const preparing = f.queue.markPreparing!.bind(f.queue);
      vi.spyOn(f.queue, "markPreparing").mockImplementation(async (...args) => {
        order.push("preparing");
        return await preparing(...args);
      });
      const completed = vi.spyOn(f.queue, "complete");
      parked!.fallback();
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(order.at(-1)).toBe("preparing");
    }
  });

  it("writes waiting only after the dispatch callback has returned", async () => {
    const f = open();
    await f.enqueue("source", "room", 1);
    const mark = vi.spyOn(f.queue, "markWaiting");
    const mailbox = f.mailbox();
    const callback = createDeferred();
    const queued = createDeferred();
    const drain = f.drain(async (event, lifecycle) => {
      mailbox.enqueue(mailbox.run(event, lifecycle));
      queued.resolve();
      await callback.promise;
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await queued.promise;
    await f.queue.listPending();
    expect(mark).not.toHaveBeenCalled();
    callback.resolve();
    await vi.waitFor(() => expect(mark).toHaveBeenCalledOnce());
    expect(await mark.mock.results[0]!.value).toBe(true);
    expect((await f.claimed("source")).recovery).toMatchObject({ phase: "waiting" });
  });

  it.each(["waiting first", "preparing first"] as const)(
    "never lets a late waiting write land after preparing (%s)",
    async (order) => {
      const f = open();
      await f.enqueue("source", "room", 1);
      const writing = createDeferred();
      const release = createDeferred();
      const markWaiting = f.queue.markWaiting!.bind(f.queue);
      const waiting = vi.spyOn(f.queue, "markWaiting").mockImplementation(async (claim) => {
        writing.resolve();
        await release.promise;
        return await markWaiting(claim);
      });
      const preparing = vi.spyOn(f.queue, "markPreparing");
      let lifecycle: ChannelIngressDispatchLifecycle | undefined;
      const drain = f.drain((_event, given) => {
        lifecycle = given;
        return { kind: "deferred" };
      });
      await drain.drainOnce();
      await drain.waitForIdle();
      const gate = expectDefined(lifecycle?.queuedPreparation, "gate");
      if (order === "waiting first") {
        gate.markWaiting!();
        await writing.promise;
        const prepared = gate.markPreparing();
        await f.queue.listPending();
        expect(preparing).not.toHaveBeenCalled();
        release.resolve();
        expect(await prepared).toBe(true);
      } else {
        const prepared = gate.markPreparing();
        gate.markWaiting!();
        expect(await prepared).toBe(true);
        await f.queue.listPending();
        expect(waiting).not.toHaveBeenCalled();
      }
      expect((await f.claimed("source")).recovery).toMatchObject({ phase: "preparing" });
    },
  );

  it("keeps a source counted as preparing when its waiting write fails", async () => {
    const f = open();
    await f.enqueue("source", "room", 1);
    vi.spyOn(f.queue, "markWaiting").mockRejectedValue(new Error("disk full"));
    const mailbox = f.mailbox();
    const drain = f.drain((event, lifecycle) => {
      mailbox.enqueue(mailbox.run(event, lifecycle));
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await vi.waitFor(() => expect(f.logs.join("\n")).toContain("waiting write failed"));
    expect((await f.claimed("source")).recovery?.phase ?? "preparing").toBe("preparing");
  });

  it("clears a source whose claim is gone and runs the next one of its lane", async () => {
    const f = open();
    await f.enqueue("stale", "room", 1);
    await f.enqueue("next", "room", 2);
    const ran: string[] = [];
    const mailbox = f.mailbox(async (run) => {
      ran.push(run.messageId!);
      await admitFollowupRunLifecycle(run);
    });
    const lifecycles: ChannelIngressDispatchLifecycle[] = [];
    const drain = f.drain((event, lifecycle) => {
      lifecycles.push(lifecycle);
      mailbox.enqueue(mailbox.run(event, lifecycle));
      return { kind: "deferred" };
    });
    expect(await drain.drainOnce()).toEqual({ started: 1 });
    await drain.waitForIdle();
    expect(await drain.drainOnce()).toEqual({ started: 0 });
    expect(await f.queue.yieldClaim!(await f.claimed("stale"))).toBe(true);
    const other = expectDefined(await f.queue.claim("stale", { ownerId: "other" }), "other claim");

    mailbox.start();
    await vi.waitFor(() => expect(drain.activeLaneKeys().size).toBe(0));
    expect(lifecycles[0]!.abortSignal.aborted).toBe(true);
    await expect(Promise.resolve(lifecycles[0]!.onAdopted())).rejects.toSatisfy(
      isIngressAdoptionLostError,
    );
    expect(await f.queue.complete(other)).toBe(true);
    expect(await drain.drainOnce()).toEqual({ started: 1 });
    mailbox.start();
    await vi.waitFor(() => expect(ran).toEqual(["next"]));
    await vi.waitFor(async () => expect(await f.queue.listClaims()).toEqual([]));
    expect(other).toMatchObject({ attempts: 0 });
  });

  const useDeadlineTimers = () =>
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  const until = async (check: () => Promise<void> | void) =>
    await vi.waitFor(check, { interval: 0 });

  it("holds a hanging and an untried message at the deadline and lets the rest go", async () => {
    const f = open();
    useDeadlineTimers();
    await f.enqueue("hanging", "one", 1);
    await f.enqueue("untried", "two", 2);
    await f.crashWhilePreparing("hanging", "untried");
    await f.enqueue("after-untried-1", "two", 3);
    await f.enqueue("after-untried-2", "two", 4);
    await f.enqueue("after-hanging", "one", 5);
    await f.enqueue("fresh", "three", 6);
    const finish = createDeferred();
    const ran: string[] = [];
    let hanging: ChannelIngressDispatchLifecycle | undefined;
    const drain = f.drain(async (event, lifecycle) => {
      ran.push(event.id);
      if (event.id === "hanging") {
        hanging = lifecycle;
        await finish.promise;
      }
      await lifecycle.onAdopted();
    });
    const pass = async () => {
      await drain.drainOnce();
      await drain.waitForIdle();
    };
    expect(await drain.drainOnce()).toEqual({ started: 1 });
    expect((await f.claimed("hanging")).recovery).toMatchObject({ attemptIsolated: true });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(await drain.drainOnce()).toEqual({ started: 0 });
    expect(ran).toEqual(["hanging"]);
    await vi.advanceTimersByTimeAsync(1);
    await until(async () => expect(await f.queue.listFailed!()).toHaveLength(1));
    await until(async () => {
      await pass();
      expect(ran).toEqual(["hanging", "fresh", "after-untried-1", "after-untried-2"]);
    });
    const held = [
      { id: "hanging", attempts: 1, reason: HELD, recovery: { started: "unknown" } },
      { id: "untried", attempts: 1, reason: HELD, recovery: { started: "never" } },
    ];
    const failedById = async () =>
      (await f.queue.listFailed!()).toSorted((a, b) => a.id.localeCompare(b.id));
    expect(await failedById()).toMatchObject(held);
    expect(f.notices).toEqual([
      ["hanging", HELD],
      ["untried", HELD],
    ]);
    expect(f.logs.join("\n")).not.toContain("private");

    await expect(Promise.resolve(hanging!.onAdopted())).rejects.toSatisfy(
      isIngressAdoptionLostError,
    );
    await hanging!.onAbandoned();
    await hanging!.onFailed!(new Error("late"));
    expect(await failedById()).toMatchObject(held);
    await pass();
    expect(ran).not.toContain("after-hanging");
    finish.resolve();
    await until(async () => {
      await pass();
      expect(ran.at(-1)).toBe("after-hanging");
    });
    expect(await failedById()).toMatchObject(held);
  });

  it.each(["only waited", "could not be prepared"] as const)(
    "holds an isolated message that %s as never started",
    async (reason) => {
      const f = open();
      useDeadlineTimers();
      await f.enqueue("marked", "room", 1);
      await f.crashWhilePreparing("marked");
      const ran: string[] = [];
      const mailbox = f.mailbox(async (run) => {
        if (!run.abortSignal?.aborted) {
          ran.push(run.messageId!);
        }
      });
      const preparing = vi
        .spyOn(f.queue, "markPreparing")
        .mockRejectedValue(new Error("write failed"));
      const drain = f.drain((event, lifecycle) => {
        mailbox.enqueue(mailbox.run(event, lifecycle));
        if (reason === "could not be prepared") {
          mailbox.start();
        }
        return { kind: "deferred" };
      });
      expect(await drain.drainOnce()).toEqual({ started: 1 });
      await drain.waitForIdle();
      await vi.advanceTimersByTimeAsync(29_999);
      if (reason === "could not be prepared") {
        expect(preparing.mock.calls.length).toBeGreaterThan(3);
      }
      await vi.advanceTimersByTimeAsync(1);
      await until(async () => expect(await f.queue.listFailed!()).toHaveLength(1));
      expect(await f.queue.listFailed!()).toMatchObject([
        {
          id: "marked",
          attempts: 1,
          reason: HELD,
          recovery: { needsIsolation: true, started: "never" },
        },
      ]);
      const calls = preparing.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(preparing).toHaveBeenCalledTimes(calls);
      expect(ran).toEqual([]);
    },
  );

  it.each([
    { earlier: "no earlier attempt", started: "never" },
    { earlier: "an earlier attempt of unknown outcome", started: "unknown" },
  ])("holds as $started when only the waiting write fails after $earlier", async ({ started }) => {
    const f = open();
    useDeadlineTimers();
    await f.enqueue("marked", "room", 1);
    await f.crashWhilePreparing("marked");
    if (started === "unknown") {
      const earlier = expectDefined(await f.queue.claim("marked", { isolated: true }), "earlier");
      expect(await f.queue.release(earlier, { recordAttempt: false })).toBe(true);
    }
    expect(await f.queue.listPending()).toMatchObject([{ id: "marked", recovery: { started } }]);
    const waiting = vi.spyOn(f.queue, "markWaiting").mockRejectedValue(new Error("disk full"));
    const mailbox = f.mailbox();
    const drain = f.drain((event, lifecycle) => {
      mailbox.enqueue(mailbox.run(event, lifecycle));
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await drain.waitForIdle();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(async () => expect(await f.queue.listFailed!()).toHaveLength(1));
    expect(waiting).toHaveBeenCalled();
    expect(await f.queue.listFailed!()).toMatchObject([
      { id: "marked", attempts: 1, reason: HELD, recovery: { needsIsolation: true, started } },
    ]);
  });

  it.each([
    { write: "markPreparing", id: "active" },
    { write: "holdForReview", id: "active" },
    { write: "holdForReview", id: "untried" },
  ] as const)(
    "lets other conversations go at the deadline while $write of the $id message is pending",
    async ({ write, id }) => {
      const f = open();
      useDeadlineTimers();
      await f.enqueue("active", "one", 1);
      await f.enqueue("untried", "two", 2);
      await f.crashWhilePreparing("active", "untried");
      await f.enqueue("after-active", "one", 3);
      await f.enqueue("after-untried", "two", 4);
      await f.enqueue("fresh", "three", 5);
      const settle = createDeferred();
      const asked: string[] = [];
      const block = async (claim: string | { id: string }) => {
        const target = typeof claim === "string" ? claim : claim.id;
        if (target === id) {
          asked.push(target);
          await settle.promise;
        }
      };
      if (write === "markPreparing") {
        const prepare = f.queue.markPreparing!.bind(f.queue);
        vi.spyOn(f.queue, write).mockImplementation(async (claim, options) => {
          await block(claim);
          return await prepare(claim, options);
        });
      } else {
        const hold = f.queue.holdForReview!.bind(f.queue);
        vi.spyOn(f.queue, write).mockImplementation(async (claim, options) => {
          await block(claim);
          return await hold(claim, options);
        });
      }
      const ran: string[] = [];
      const mailbox = f.mailbox(async (run) => {
        if (!run.abortSignal?.aborted) {
          ran.push(run.messageId!);
        }
      });
      let prepared: Promise<boolean> | undefined;
      const drain = f.drain(async (event, lifecycle) => {
        if (event.id !== "active") {
          ran.push(event.id);
          await lifecycle.onAdopted();
          return undefined;
        }
        const gate = expectDefined(lifecycle.queuedPreparation, "gate");
        const markPreparing = gate.markPreparing;
        gate.markPreparing = () => (prepared = markPreparing());
        mailbox.enqueue(mailbox.run(event, lifecycle));
        if (write === "markPreparing") {
          mailbox.start();
        }
        return { kind: "deferred" };
      });
      const pass = async () => {
        const result = await drain.drainOnce();
        await drain.waitForIdle();
        return result;
      };
      expect(await pass()).toEqual({ started: 1 });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(await pass()).toEqual({ started: 0 });
      await vi.advanceTimersByTimeAsync(1);
      const other = id === "active" ? "after-untried" : "after-active";
      await until(async () => {
        await pass();
        expect(ran.toSorted()).toEqual([other, "fresh"].toSorted());
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await pass();
      expect(asked).toEqual([id]);
      expect(ran).toHaveLength(2);
      expect((await f.queue.listFailed!()).map((row) => row.id)).not.toContain(id);

      settle.resolve();
      await until(async () => {
        await pass();
        expect(ran).toHaveLength(3);
      });
      expect(ran.at(-1)).toBe(`after-${id}`);
      expect(await f.queue.listFailed!()).toHaveLength(2);
      for (const row of await f.queue.listFailed!()) {
        expect(row).toMatchObject({ attempts: 1, reason: HELD, recovery: { started: "never" } });
      }
      if (write === "markPreparing") {
        expect(await prepared).toBe(false);
      }
    },
  );

  it("replays a held message alone after a restart, never in a newer batch", async () => {
    const f = open();
    useDeadlineTimers();
    await f.enqueue("held", "room", 1);
    await f.crashWhilePreparing("held");
    await f.enqueue("follower", "room", 2);
    const before = f.drain(async () => ({ kind: "deferred" }));
    await before.drainOnce();
    await vi.advanceTimersByTimeAsync(30_000);
    await until(async () => expect(await f.queue.listFailed!()).toHaveLength(1));
    before.dispose();
    vi.useRealTimers();

    const batches: string[] = [];
    const settings = { ...SETTINGS, mode: "collect" as const };
    const mailbox = f.mailbox();
    const execute = async (run: FollowupRun) => {
      batches.push(run.prompt);
      await run.turnAdoptionLifecycle!.onAdopted!();
    };
    const isolated: boolean[] = [];
    const after = f.drain(
      (event, lifecycle) => {
        if (event.id === "held") {
          isolated.push(event.claim.ownerId.endsWith(":isolated-replay"));
        }
        expect(
          enqueueFollowupRun(
            mailbox.key,
            mailbox.run(event, lifecycle),
            settings,
            "none",
            execute,
            false,
          ),
        ).toBe(true);
        return { kind: "deferred" };
      },
      { deferredLaneOccupancy: "release" },
    );
    await after.drainOnce();
    scheduleFollowupDrain(mailbox.key, execute);
    await vi.waitFor(() => expect(batches).toEqual(["follower"]));
    await vi.waitFor(async () => expect(await f.queue.listClaims()).toEqual([]));

    expect((await f.queue.resubmit!("held")).kind).toBe("resubmitted");
    for (const [index, id] of ["newer-1", "newer-2"].entries()) {
      await f.enqueue(id, "room", Date.now() + index);
    }
    await after.drainOnce();
    await after.drainOnce();
    expect((await f.queue.listClaims()).map(({ id }) => id)).toEqual(["held"]);
    scheduleFollowupDrain(mailbox.key, execute);
    await vi.waitFor(async () => expect(await f.queue.listClaims()).toEqual([]));
    await vi.waitFor(async () => {
      await after.drainOnce();
      scheduleFollowupDrain(mailbox.key, execute);
      expect(batches.join("\n")).toContain("newer-2");
    });
    expect(isolated).toEqual([true]);
    expect(batches[1]).toBe("held");
    expect(batches.slice(2).join("\n")).not.toContain("held");
  });

  it("gives a resubmitted message without isolation its own turn", async () => {
    const f = open();
    await f.enqueue("delayed", "room", 1);
    await f.queue.holdForReview!("delayed");
    await f.queue.resubmit!("delayed");
    let needsIsolation: boolean | undefined;
    const drain = f.drain((_event, lifecycle) => {
      needsIsolation = lifecycle.queuedPreparation?.needsIsolation;
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await drain.waitForIdle();
    expect((await f.claimed("delayed")).recovery).toMatchObject({
      needsIsolation: false,
      delayedReplay: true,
    });
    expect(needsIsolation).toBe(true);
  });

  it.each(["hanging", "untried"] as const)(
    "lets nobody of its conversation pass the %s message until its hold is saved",
    async (failing) => {
      const f = open();
      useDeadlineTimers();
      await f.enqueue("hanging", "one", 1);
      await f.enqueue("untried", "two", 2);
      await f.crashWhilePreparing("hanging", "untried");
      await f.enqueue(`after-${failing}`, failing === "hanging" ? "one" : "two", 3);
      await f.enqueue("uninvolved", "three", 4);
      const hold = f.queue.holdForReview!.bind(f.queue);
      const progress = { failures: 0 };
      vi.spyOn(f.queue, "holdForReview").mockImplementation(async (value) => {
        if ((typeof value === "string" ? value : value.id) === failing && progress.failures < 2) {
          progress.failures += 1;
          throw new Error("disk full");
        }
        return await hold(value);
      });
      const ran: string[] = [];
      const drain = f.drain(
        async (event, lifecycle) => {
          ran.push(event.id);
          if (event.id === "hanging") {
            return { kind: "deferred" };
          }
          await lifecycle.onAdopted();
          return undefined;
        },
        { prioritizePending: (event) => event.id.startsWith("after-") },
      );
      const pass = async () => {
        await drain.drainOnce();
        await drain.waitForIdle();
      };
      await pass();
      await vi.advanceTimersByTimeAsync(30_000);
      await until(async () => {
        await pass();
        expect(ran).toContain("uninvolved");
      });
      for (let retry = 0; retry < 5 && progress.failures < 2; retry += 1) {
        expect(ran).toEqual(["hanging", "uninvolved"]);
        await vi.advanceTimersByTimeAsync(1_000);
        await pass();
      }
      expect(progress.failures).toBe(2);
      expect(ran).toEqual(["hanging", "uninvolved"]);
      expect((await f.queue.listFailed!()).map(({ id }) => id)).not.toContain(failing);
      await vi.advanceTimersByTimeAsync(2_000);
      await until(async () => {
        await pass();
        expect(ran.at(-1)).toBe(`after-${failing}`);
      });
      expect(await f.queue.listFailed!()).toHaveLength(2);
      expect(f.logs.filter((line) => line.includes("hold write failed"))).toHaveLength(2);
    },
  );

  it.each([
    { end: "abandoned", callback: "returned", waitingWrite: "works" },
    { end: "abandoned", callback: "running", waitingWrite: "works" },
    { end: "abandoned", callback: "returned", waitingWrite: "fails" },
    { end: "cancelled", callback: "returned", waitingWrite: "works" },
  ] as const)(
    "keeps the crash marker of a queued message that is $end before it starts (callback $callback, waiting write $waitingWrite)",
    async ({ end, callback, waitingWrite }) => {
      const f = open();
      if (waitingWrite === "fails") {
        vi.spyOn(f.queue, "markWaiting").mockRejectedValue(new Error("disk full"));
      }
      await f.enqueue("marked", "room", 1);
      await f.crashWhilePreparing("marked");
      let lifecycle: ChannelIngressDispatchLifecycle | undefined;
      const queued = createDeferred();
      const finish = createDeferred();
      const mailbox = f.mailbox();
      const drain = f.drain(async (event, given) => {
        lifecycle = given;
        mailbox.enqueue(mailbox.run(event, given));
        queued.resolve();
        if (callback === "running") {
          await finish.promise;
        }
        return { kind: "deferred" };
      });
      await drain.drainOnce();
      await queued.promise;
      if (callback === "returned") {
        await drain.waitForIdle();
      }
      await (end === "abandoned" ? lifecycle!.onAbandoned() : lifecycle!.onCancelled!());
      expect(await f.queue.listPending()).toMatchObject([
        {
          id: "marked",
          attempts: end === "abandoned" ? 2 : 1,
          recovery: { needsIsolation: true, started: "never" },
        },
      ]);
      finish.resolve();
    },
  );

  it("still replays a marked message alone after a later error replaced the crash error", async () => {
    const f = open();
    await f.enqueue("marked", "one", 1);
    await f.crashWhilePreparing("marked");
    await f.enqueue("fresh", "two", 2);
    const claim = expectDefined(await f.queue.claim("marked", { isolated: true }), "claim");
    await f.queue.markWaiting!(claim);
    await f.queue.release(claim, { lastError: "channel offline", recordAttempt: false });
    const owners: Array<[string, boolean]> = [];
    const drain = f.drain(
      async (event, lifecycle) => {
        owners.push([event.id, event.claim.ownerId.endsWith(":isolated-replay")]);
        await lifecycle.onAdopted();
      },
      { now: () => Date.now() + 60_000 },
    );
    expect(await drain.drainOnce()).toEqual({ started: 1 });
    await drain.waitForIdle();
    expect(await drain.drainOnce()).toEqual({ started: 1 });
    await drain.waitForIdle();
    expect(owners).toEqual([
      ["marked", true],
      ["fresh", false],
    ]);
  });

  it("calls an attempt isolated only while nothing else of the drain is active", async () => {
    const f = open();
    await f.enqueue("marked", "room", 1);
    await f.crashWhilePreparing("marked");
    const lifecycles: ChannelIngressDispatchLifecycle[] = [];
    const drain = f.drain((_event, lifecycle) => {
      lifecycles.push(lifecycle);
      return { kind: "deferred" };
    });
    await drain.drainOnce();
    await drain.waitForIdle();
    const gate = expectDefined(lifecycles[0]?.queuedPreparation, "gate");
    expect(gate.needsIsolation).toBe(true);
    expect(await gate.markPreparing()).toBe(true);
    expect((await f.claimed("marked")).recovery).toMatchObject({ attemptIsolated: true });

    await f.enqueue("ordinary", "other", 2);
    await lifecycles[0]!.onAdopted();
    await drain.drainOnce();
    await drain.waitForIdle();
    const ordinary = expectDefined(lifecycles[1]?.queuedPreparation, "ordinary gate");
    expect(ordinary.needsIsolation).toBe(false);
    expect(await ordinary.markPreparing()).toBe(true);
    expect((await f.claimed("ordinary")).recovery).toMatchObject({ attemptIsolated: false });
  });
});
