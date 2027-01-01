import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { Client } from "pg";
import { describe, expect, it } from "vitest";
import { createIngressDrainOwnerId } from "../../channels/message/ingress-claim-owner.js";
import { createChannelIngressDrain } from "../../channels/message/ingress-drain.js";
import {
  createChannelIngressQueue,
  type ChannelIngressQueueClaim,
} from "../../channels/message/ingress-queue.js";
import { backupRestoreCommand } from "../../commands/backup-restore.js";
import { createTestRuntime } from "../../commands/test-runtime-config-helpers.js";
import { resetConfigRuntimeState } from "../../config/runtime-snapshot.js";
import { installGatewayDatabaseEngine } from "../../gateway/server-database-engine.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { buildBackupArchivePath } from "../backup-archive-path-policy.js";
import { createBackupArchive } from "../backup-create.js";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

const OWNER = "core:channel-ingress-recovery";
const MARKER = "channel_ingress_owner_exited";
const HELD = "recovery_cause_unknown";
const ORDINARY = {
  phase: "waiting",
  needsIsolation: false,
  attemptIsolated: false,
  started: "never",
  delayedReplay: false,
};
const STRICT = { phase: "preparing", needsIsolation: true };
const engines = mixedAgentConnection ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);

type Payload = { text: string } | null;

function withDatabase<T>(run: (db: EngineConnection) => T): T {
  return withEngineStoreAdmission(() => run(openOpenClawStateDatabase().db));
}

function fixture(stateDir?: string, accountId: string = randomUUID()) {
  let clock = 1_000;
  const now = () => clock;
  const queue = createChannelIngressQueue<Payload, { source: string }>({
    channelId: "test",
    accountId,
    stateDir,
    now,
  });
  const queueName = JSON.stringify(["test", accountId]);
  const claim = async (id: string, isolated?: boolean) =>
    expectDefined(await queue.claim(id, { ownerId: "worker", isolated }), `claim ${id}`);
  return {
    queue,
    queueName,
    accountId,
    claim,
    tick: (ms = 1) => (clock += ms),
    now,
    enqueue: async (id: string, receivedAt = clock) => {
      await queue.enqueue(
        id,
        { text: id },
        { receivedAt, laneKey: "lane", metadata: { source: "attachment-1" } },
      );
    },
    pending: async (id: string) =>
      expectDefined(
        (await queue.listPending()).find((row) => row.id === id),
        `pending ${id}`,
      ),
    crash: async () =>
      await queue.recoverStaleClaims({ now: ++clock, recordAbandonedAttempt: () => true }),
    records: () =>
      withDatabase((db) =>
        db
          .prepare(
            "SELECT entry_key, value_json FROM plugin_state_entries WHERE plugin_id = ? ORDER BY entry_key",
          )
          .all(OWNER),
      ).filter((row) => String(row.entry_key).startsWith(`[${JSON.stringify(queueName)},`)),
    dump: () =>
      withDatabase((db) =>
        db
          .prepare("SELECT * FROM channel_ingress_events WHERE queue_name = ? ORDER BY event_id")
          .all(queueName),
      ),
    sql: (statement: string, ...values: Array<string | number | null>) =>
      withDatabase((db) => db.prepare(statement).run(...values)),
  };
}

type Fixture = ReturnType<typeof fixture>;

async function markNeedsIsolation(f: Fixture, id: string) {
  await f.claim(id);
  await f.crash();
  expect((await f.pending(id)).recovery).toMatchObject({ needsIsolation: true, started: "never" });
}

describe.each(engines)("%s channel ingress recovery record", (engine) => {
  const state = useMixedAgentPair(engine, "sqlite");

  it("uses the selected engine", () => {
    expect(withDatabase(isPostgresSqlConnection)).toBe(engine === "postgres");
    expect(fixture().records()).toEqual([]);
  });

  it.each([false, true])(
    "moves a claim between waiting and preparing under one token (isolated=%s)",
    async (isolated) => {
      const f = fixture();
      await f.enqueue("a");
      const claim = await f.claim("a");
      expect(claim.recovery).toBeUndefined();

      f.tick();
      expect(await f.queue.markWaiting!(claim)).toBe(true);
      expect((await f.queue.listClaims())[0]).toMatchObject({
        claim: claim.claim,
        attempts: 0,
        recovery: ORDINARY,
      });
      f.tick();
      expect(await f.queue.markPreparing!(claim, { isolated })).toBe(true);
      expect((await f.queue.listClaims())[0]).toMatchObject({
        claim: claim.claim,
        recovery: {
          ...ORDINARY,
          phase: "preparing",
          attemptIsolated: isolated,
          started: isolated ? "unknown" : "never",
        },
      });
      f.tick();
      expect(await f.queue.refreshClaim!(claim)).toBe(true);
      expect((await f.queue.listClaims())[0]?.recovery).toMatchObject({
        phase: "preparing",
        attemptIsolated: isolated,
        needsIsolation: false,
      });
      expect(f.records()).toHaveLength(1);
      expect(f.records()[0]?.value_json).not.toMatch(/attachment-1|"text"/u);
    },
  );

  it.each(
    [false, true].flatMap((needsIsolation) =>
      [false, true].map((isolated) => ({ needsIsolation, isolated })),
    ),
  )(
    "repeats marks without counting them (needsIsolation=$needsIsolation, isolated=$isolated)",
    async ({ needsIsolation, isolated }) => {
      const f = fixture();
      await f.enqueue("a");
      if (needsIsolation) {
        await markNeedsIsolation(f, "a");
      }
      const claim = await f.claim("a");
      const read = async () => {
        const { updatedAt: _updatedAt, ...row } = expectDefined(
          (await f.queue.listClaims())[0],
          "live claim",
        );
        return row;
      };
      const waiting = { ...ORDINARY, needsIsolation };
      const preparing = {
        ...waiting,
        phase: "preparing",
        attemptIsolated: isolated,
        started: isolated ? "unknown" : "never",
      };
      for (let round = 0; round < 2; round++) {
        expect(await f.queue.markWaiting!(claim)).toBe(true);
        const first = await read();
        expect(first).toMatchObject({
          attempts: needsIsolation ? 1 : 0,
          claim: claim.claim,
          recovery: { ...waiting, attemptIsolated: round === 1 && isolated },
        });
        f.tick();
        expect(await f.queue.markWaiting!(claim)).toBe(true);
        expect(await read()).toEqual(first);

        expect(await f.queue.markPreparing!(claim, { isolated })).toBe(true);
        const started = await read();
        expect(started).toEqual({ ...first, recovery: preparing });
        f.tick();
        expect(await f.queue.markPreparing!(claim, { isolated })).toBe(true);
        expect(await read()).toEqual(started);
      }
    },
  );

  it("never raises a repeated preparing mark to isolated", async () => {
    const f = fixture();
    await f.enqueue("a");
    await markNeedsIsolation(f, "a");
    const claim = await f.claim("a");
    const mark = async (isolated: boolean) => {
      expect(await f.queue.markPreparing!(claim, { isolated })).toBe(true);
      return (await f.queue.listClaims())[0]?.recovery;
    };
    expect(await mark(false)).toMatchObject({ attemptIsolated: false, started: "never" });
    expect(await mark(true)).toMatchObject({ attemptIsolated: false, started: "never" });
    expect(await f.queue.markWaiting!(claim)).toBe(true);
    expect(await mark(true)).toMatchObject({ attemptIsolated: true, started: "unknown" });
    expect(await mark(false)).toMatchObject({ attemptIsolated: false, started: "unknown" });
    expect(await mark(true)).toMatchObject({ attemptIsolated: false, started: "unknown" });
    await f.crash();
    expect(await f.queue.listFailed!()).toEqual([]);
    expect(await f.pending("a")).toMatchObject({
      attempts: 2,
      recovery: { needsIsolation: true, started: "unknown" },
    });
  });

  it.each(["claim", "claimNext"] as const)("%s records an isolated attempt", async (method) => {
    const f = fixture();
    await f.enqueue("a");
    const claim =
      method === "claim"
        ? await f.queue.claim("a", { isolated: true })
        : await f.queue.claimNext({ isolated: true });
    const recovery = { ...ORDINARY, phase: "preparing", attemptIsolated: true, started: "unknown" };
    expect(claim?.recovery).toEqual(recovery);
    expect((await f.queue.listClaims())[0]?.recovery).toEqual(recovery);
  });

  it.each(
    [false, true].flatMap((needsIsolation) =>
      (["waiting", "preparing", "isolated"] as const).map((phase) => ({ needsIsolation, phase })),
    ),
  )(
    "yields from $phase without an attempt (needsIsolation=$needsIsolation)",
    async ({ needsIsolation, phase }) => {
      const f = fixture();
      await f.enqueue("a", 10);
      await f.enqueue("b", 20);
      if (needsIsolation) {
        await markNeedsIsolation(f, "a");
      }
      const before = await f.pending("a");
      const claim = await f.claim("a");
      expect(await f.queue.markWaiting!(claim)).toBe(true);
      if (phase !== "waiting") {
        expect(await f.queue.markPreparing!(claim, { isolated: phase === "isolated" })).toBe(true);
      }
      f.tick();
      expect(await f.queue.yieldClaim!(claim)).toBe(true);
      const pending = await f.queue.listPending();
      expect(pending.map((row) => row.id)).toEqual(["a", "b"]);
      expect(pending[0]).toEqual({
        ...before,
        updatedAt: f.now(),
        recovery: { ...ORDINARY, needsIsolation },
      });
      expect(await f.queue.listClaims()).toEqual([]);
      expect(await f.queue.yieldClaim!(claim)).toBe(false);
    },
  );

  it("keeps an earlier isolated start when a later batch attempt yields", async () => {
    const f = fixture();
    await f.enqueue("a");
    await f.claim("a", true);
    await f.crash();
    expect((await f.pending("a")).recovery).toMatchObject({
      needsIsolation: true,
      started: "unknown",
    });
    const claim = await f.claim("a");
    expect(await f.queue.markWaiting!(claim)).toBe(true);
    expect(await f.queue.markPreparing!(claim, { isolated: true })).toBe(true);
    expect(await f.queue.yieldClaim!(claim)).toBe(true);
    expect(await f.pending("a")).toMatchObject({
      attempts: 1,
      recovery: { needsIsolation: true, started: "unknown" },
    });
  });

  it.each(["markWaiting", "markPreparing", "yieldClaim", "holdForReview"] as const)(
    "%s refuses a stale token and changes nothing",
    async (operation) => {
      const f = fixture();
      await f.enqueue("a");
      const stale = await f.claim("a");
      expect(await f.queue.yieldClaim!(stale)).toBe(true);
      const live = await f.claim("a", true);
      const before = [f.dump(), f.records()];
      f.tick();
      const attempt = (claim: ChannelIngressQueueClaim<Payload, { source: string }>) =>
        operation === "markPreparing"
          ? f.queue.markPreparing!(claim, { isolated: false })
          : f.queue[operation]!(claim);
      expect(await attempt(stale)).toBe(false);
      expect([f.dump(), f.records()]).toEqual(before);
      expect(await attempt(live)).toBe(true);
      expect([f.dump(), f.records()]).not.toEqual(before);
    },
  );

  it("holds by id only while pending and holds a claim only by its token", async () => {
    const f = fixture();
    for (const id of ["pending", "claimed"]) {
      await f.enqueue(id);
    }
    expect(await f.queue.holdForReview!("pending")).toBe(true);
    expect(await f.queue.holdForReview!("pending")).toBe(false);
    expect(await f.queue.holdForReview!("missing")).toBe(false);

    const stale = await f.claim("claimed");
    expect(await f.queue.yieldClaim!(stale)).toBe(true);
    const claim = await f.claim("claimed");
    const before = [f.dump(), f.records()];
    expect(await f.queue.holdForReview!("claimed")).toBe(false);
    expect(await f.queue.holdForReview!(stale)).toBe(false);
    expect([f.dump(), f.records()]).toEqual(before);
    expect(await f.queue.holdForReview!(claim)).toBe(true);
    for (const held of await f.queue.listFailed!()) {
      expect(held).toMatchObject({
        reason: HELD,
        payload: { text: held.id },
        metadata: { source: "attachment-1" },
        attempts: 0,
        recovery: ORDINARY,
      });
    }
    expect(await f.queue.listFailed!()).toHaveLength(2);
  });

  it.each([
    { isolated: false, neverStarted: false, started: "never" },
    { isolated: true, neverStarted: false, started: "unknown" },
    { isolated: true, neverStarted: true, started: "never" },
  ])("reports $started for a hold after %o", async ({ isolated, neverStarted, started }) => {
    const f = fixture();
    await f.enqueue("a");
    await markNeedsIsolation(f, "a");
    const claim = await f.claim("a", isolated);
    expect(await f.queue.holdForReview!(claim, { neverStarted })).toBe(true);
    expect((await f.queue.listFailed!())[0]?.recovery).toMatchObject({
      needsIsolation: true,
      started,
    });
  });

  it.each([false, true])(
    "returns a crashed waiting claim uncharged (needsIsolation=%s)",
    async (needsIsolation) => {
      const f = fixture();
      await f.enqueue("a", 10);
      if (needsIsolation) {
        await markNeedsIsolation(f, "a");
      }
      const before = await f.pending("a");
      const claim = await f.claim("a", needsIsolation);
      expect(await f.queue.markWaiting!(claim)).toBe(true);
      expect(await f.crash()).toBe(1);
      expect(await f.pending("a")).toEqual({
        ...before,
        updatedAt: f.now(),
        recovery: { ...ORDINARY, needsIsolation },
      });
      expect(before.lastError).toBe(needsIsolation ? MARKER : undefined);
    },
  );

  it.each(["isolated option", "owner suffix"] as const)(
    "sets a message aside only when marked and isolated (%s)",
    async (style) => {
      const f = fixture();
      await f.enqueue("a", 10);
      const isolatedClaim = () =>
        style === "isolated option"
          ? f.claim("a", true)
          : f.queue.claim("a", { ownerId: "worker:isolated-replay" });
      await isolatedClaim();
      await f.crash();
      expect(await f.pending("a")).toMatchObject({
        attempts: 1,
        lastError: MARKER,
        receivedAt: 10,
        recovery: { needsIsolation: true, attemptIsolated: false, started: "unknown" },
      });
      await f.claim("a", false);
      await f.crash();
      expect(await f.pending("a")).toMatchObject({
        attempts: 2,
        recovery: { needsIsolation: true },
      });
      await isolatedClaim();
      await f.crash();
      expect(await f.queue.listPending()).toEqual([]);
      expect(await f.queue.listFailed!()).toMatchObject([
        { id: "a", reason: MARKER, attempts: 3, payload: { text: "a" } },
      ]);
    },
  );

  it.each([true, false])(
    "attributes an isolated crash beside a neighbor only when it was waiting (%s)",
    async (neighborWaiting) => {
      const f = fixture();
      await f.enqueue("suspect");
      await markNeedsIsolation(f, "suspect");
      await f.enqueue("neighbor");
      const neighbor = await f.claim("neighbor");
      if (neighborWaiting) {
        expect(await f.queue.markWaiting!(neighbor)).toBe(true);
      }
      const suspect = await f.claim("suspect");
      expect(await f.queue.markWaiting!(suspect)).toBe(true);
      expect(await f.queue.markPreparing!(suspect, { isolated: true })).toBe(true);
      await f.crash();
      expect((await f.queue.listFailed!()).map((row) => row.id)).toEqual(
        neighborWaiting ? ["suspect"] : [],
      );
      expect(await f.pending("neighbor")).toMatchObject({ attempts: neighborWaiting ? 0 : 1 });
    },
  );

  it("treats a missing record as ordinary but keeps an older crash marker strict", async () => {
    const f = fixture();
    await f.enqueue("plain");
    await f.enqueue("marked");
    f.sql(
      "UPDATE channel_ingress_events SET last_error = ?, attempts = 1 WHERE queue_name = ? AND event_id = 'marked'",
      MARKER,
      f.queueName,
    );
    expect(await f.pending("plain")).not.toHaveProperty("recovery");
    expect((await f.pending("marked")).recovery).toMatchObject({ ...STRICT, started: "unknown" });
    await f.queue.claim("marked", { ownerId: "worker:isolated-replay" });
    await f.crash();
    expect(await f.queue.listFailed!()).toMatchObject([{ id: "marked", attempts: 2 }]);
  });

  it.each([
    {
      name: "unreadable",
      sql: "UPDATE plugin_state_entries SET value_json = '{' WHERE plugin_id = ? AND entry_key = ?",
      record: true,
    },
    {
      name: "unknown version",
      sql: `UPDATE plugin_state_entries SET value_json = replace(value_json, '"version":1', '"version":2') WHERE plugin_id = ? AND entry_key = ?`,
      record: true,
    },
    {
      name: "invalid phase",
      sql: `UPDATE plugin_state_entries SET value_json = replace(value_json, '"waiting"', '"resting"') WHERE plugin_id = ? AND entry_key = ?`,
      record: true,
    },
    {
      name: "older release",
      sql: "UPDATE channel_ingress_events SET status = 'pending', claim_token = NULL, claim_owner = NULL, claimed_at = NULL, updated_at = 5000 WHERE queue_name = ? AND event_id = ?",
    },
    {
      name: "older reclaim",
      sql: "UPDATE channel_ingress_events SET claim_token = 'older-token', updated_at = 5000, claimed_at = 5000 WHERE queue_name = ? AND event_id = ?",
    },
    {
      name: "older attempt",
      sql: "UPDATE channel_ingress_events SET attempts = attempts + 1 WHERE queue_name = ? AND event_id = ?",
    },
  ])("treats a waiting claim with $name data as preparing", async ({ sql, record }) => {
    const f = fixture();
    await f.enqueue("a");
    const claim = await f.claim("a");
    expect(await f.queue.markWaiting!(claim)).toBe(true);
    expect(
      f.sql(sql, ...(record ? [OWNER, JSON.stringify([f.queueName, "a"])] : [f.queueName, "a"]))
        .changes,
    ).toBe(1);
    const { pending, claims } = await f.queue.listUnsettled!();
    const [row] = [...pending, ...claims];
    expect(row?.recovery).toMatchObject(STRICT);
    if (claims.length) {
      const attempts = claims[0]!.attempts;
      f.tick(10_000);
      expect(await f.crash()).toBe(1);
      expect(await f.pending("a")).toMatchObject({
        attempts: attempts + 1,
        lastError: MARKER,
        recovery: { needsIsolation: true },
      });
    } else {
      const reclaimed = await f.claim("a");
      expect(reclaimed.recovery).toMatchObject(STRICT);
      expect(await f.queue.markWaiting!(reclaimed)).toBe(true);
      expect((await f.queue.listClaims())[0]?.recovery).toMatchObject({
        phase: "waiting",
        needsIsolation: true,
      });
    }
  });

  it("detects an older release and reclaim of a pending record", async () => {
    const f = fixture();
    await f.enqueue("a");
    const claim = await f.claim("a");
    expect(await f.queue.markWaiting!(claim)).toBe(true);
    expect(await f.queue.yieldClaim!(claim)).toBe(true);
    expect((await f.pending("a")).recovery).toEqual(ORDINARY);
    f.sql(
      "UPDATE channel_ingress_events SET updated_at = updated_at + 1 WHERE queue_name = ?",
      f.queueName,
    );
    expect((await f.pending("a")).recovery).toMatchObject(STRICT);
  });

  it.each([{ text: "a" }, null])("resubmits a held row in place (%j)", async (payload) => {
    const f = fixture();
    await f.queue.enqueue("a", payload, { receivedAt: 10, metadata: { source: "kept" } });
    await markNeedsIsolation(f, "a");
    expect(await f.queue.holdForReview!("a")).toBe(true);
    f.tick(100);
    const result = await f.queue.resubmit!("a");
    expect(result).toMatchObject({
      kind: "resubmitted",
      previous: { reason: HELD, recovery: { started: "never", delayedReplay: false } },
    });
    expect(await f.pending("a")).toMatchObject({
      payload,
      metadata: { source: "kept" },
      receivedAt: 10,
      attempts: 1,
      lastError: MARKER,
      recovery: { ...ORDINARY, needsIsolation: true, delayedReplay: true },
    });
    const claim = await f.claim("a", true);
    expect(claim.recovery).toMatchObject({ needsIsolation: true, delayedReplay: true });
    await f.crash();
    expect(await f.queue.listFailed!()).toMatchObject([{ id: "a", reason: MARKER, attempts: 2 }]);
  });

  it.each(["ordinary failure", "attributed crash"] as const)(
    "resubmits an %s as a new ordinary message",
    async (kind) => {
      const f = fixture();
      await f.enqueue("a", 10);
      await markNeedsIsolation(f, "a");
      const claim = await f.claim("a", true);
      if (kind === "ordinary failure") {
        expect(await f.queue.fail(claim, { reason: "handler-error" })).toBe(true);
      } else {
        await f.crash();
      }
      expect((await f.queue.listFailed!())[0]?.recovery).toMatchObject({ started: "unknown" });
      f.tick(100);
      await f.queue.resubmit!("a");
      const pending = await f.pending("a");
      expect(pending).toMatchObject({ receivedAt: f.now(), attempts: 0 });
      expect(pending).not.toHaveProperty("recovery");
      expect(pending).not.toHaveProperty("lastError");
      expect(f.records()).toEqual([]);
    },
  );

  it("keeps the isolation requirement through an uncharged release", async () => {
    const f = fixture();
    await f.enqueue("a");
    await markNeedsIsolation(f, "a");
    expect(await f.queue.release(await f.claim("a", true), { recordAttempt: false })).toBe(true);
    expect(await f.pending("a")).toMatchObject({
      attempts: 1,
      recovery: { needsIsolation: true, attemptIsolated: false },
    });
    expect(await f.queue.release(await f.claim("a", false), { lastError: "retry" })).toBe(true);
    expect((await f.pending("a")).recovery).toMatchObject({ needsIsolation: true });
    expect(await f.queue.release(await f.claim("a", true), { lastError: "retry" })).toBe(true);
    expect((await f.pending("a")).recovery).toMatchObject({
      needsIsolation: false,
      started: "unknown",
    });
  });

  it.each([
    "complete claim",
    "complete id",
    "delete claim",
    "delete id",
    "purge",
    "prune age",
    "prune count",
    "prune leftover",
    "fresh enqueue",
    "corrupt payload",
  ] as const)("leaves no record after %s", async (cleanup) => {
    const f = fixture();
    const other = fixture(undefined, `${f.accountId}-other`);
    await f.enqueue("a");
    await other.enqueue("a");
    for (const scope of [f, other]) {
      await markNeedsIsolation(scope, "a");
    }
    f.tick(100);
    switch (cleanup) {
      case "complete claim":
        expect(await f.queue.complete(await f.claim("a", true))).toBe(true);
        break;
      case "complete id":
        expect(await f.queue.complete("a")).toBe(true);
        break;
      case "delete claim":
        expect(await f.queue.delete(await f.claim("a", true))).toBe(true);
        break;
      case "delete id":
        expect(await f.queue.delete("a")).toBe(true);
        break;
      case "purge":
        expect(await f.queue.purge!()).toBe(1);
        break;
      case "prune age":
        expect(await f.queue.prune({ pendingTtlMs: 10 })).toBe(1);
        break;
      case "prune count":
        expect(await f.queue.prune({ pendingMaxEntries: 0 })).toBe(1);
        break;
      case "prune leftover":
      case "fresh enqueue":
        f.sql("DELETE FROM channel_ingress_events WHERE queue_name = ?", f.queueName);
        expect(f.records()).toHaveLength(1);
        if (cleanup === "prune leftover") {
          expect(await f.queue.prune({ pendingMaxEntries: 10 })).toBe(0);
        } else {
          await f.enqueue("a");
          expect(await f.pending("a")).not.toHaveProperty("recovery");
        }
        break;
      case "corrupt payload":
        f.sql(
          "UPDATE channel_ingress_events SET payload_json = '{' WHERE queue_name = ?",
          f.queueName,
        );
        expect(await f.queue.claim("a")).toBeNull();
        expect(await f.queue.listFailed!()).toMatchObject([{ reason: "corrupt_payload" }]);
        break;
    }
    expect(f.records()).toEqual([]);
    expect(other.records()).toHaveLength(1);
  });

  it("sweeps leftover records across pages without touching live ones", async () => {
    const f = fixture();
    await f.enqueue("live");
    await markNeedsIsolation(f, "live");
    const [live] = f.records();
    withDatabase((db) => {
      const insert = db.prepare(
        "INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES (?, '@retained.ingress-recovery.v1', ?, ?, 1)",
      );
      for (let index = 0; index < 1_100; index++) {
        const id = `${index % 2 ? "a" : "z"}-${index}`;
        insert.run(OWNER, JSON.stringify([f.queueName, id]), String(live?.value_json));
      }
    });
    expect(f.records()).toHaveLength(1_101);
    await f.queue.prune({ pendingMaxEntries: 10 });
    expect(f.records()).toEqual([live]);
  });

  it("keeps held rows and their records through age and count pruning", async () => {
    const f = fixture();
    for (const id of ["held", "ordinary"]) {
      await f.enqueue(id);
      await markNeedsIsolation(f, id);
    }
    expect(await f.queue.holdForReview!("held")).toBe(true);
    await f.queue.fail("ordinary", { reason: "handler-error" });
    f.tick(1_000);
    expect(await f.queue.prune({ failedTtlMs: 0, failedMaxEntries: 0 })).toBe(1);
    expect(await f.queue.prune({ failedTtlMs: 0, failedMaxEntries: 0 })).toBe(0);
    expect(await f.queue.listFailed!()).toMatchObject([
      { id: "held", reason: HELD, recovery: { needsIsolation: true, started: "never" } },
    ]);
    expect(f.records()).toHaveLength(1);
  });

  const rejectRecordWrites = (operation: "INSERT" | "DELETE") => {
    const row = operation === "INSERT" ? "NEW" : "OLD";
    const execute = (...statements: string[]) =>
      withDatabase((db) => {
        for (const statement of statements) {
          db.exec(statement);
        }
      });
    if (engine === "postgres") {
      execute(
        `CREATE FUNCTION reject_ingress_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'record write rejected'; END $$`,
        `CREATE TRIGGER reject_ingress_recovery BEFORE ${operation} ON plugin_state_entries FOR EACH ROW WHEN (${row}.plugin_id = '${OWNER}') EXECUTE FUNCTION reject_ingress_recovery()`,
      );
      return () =>
        execute(
          "DROP TRIGGER reject_ingress_recovery ON plugin_state_entries",
          "DROP FUNCTION reject_ingress_recovery()",
        );
    }
    execute(
      `CREATE TRIGGER reject_ingress_recovery BEFORE ${operation} ON plugin_state_entries WHEN ${row}.plugin_id = '${OWNER}' BEGIN SELECT RAISE(ABORT, 'record write rejected'); END`,
    );
    return () => execute("DROP TRIGGER reject_ingress_recovery");
  };

  it.each([
    "claim",
    "markWaiting",
    "markPreparing",
    "yieldClaim",
    "holdForReview",
    "release",
    "fail",
    "crash",
    "resubmit",
    "complete",
    "delete",
    "purge",
    "prune",
  ] as const)("rolls back the row when the %s record write fails", async (operation) => {
    const f = fixture();
    await f.enqueue("a");
    await markNeedsIsolation(f, "a");
    if (operation === "resubmit") {
      expect(await f.queue.holdForReview!("a")).toBe(true);
    }
    const claim = ["claim", "prune", "resubmit"].includes(operation)
      ? undefined
      : await f.claim("a", true);
    f.tick(100);
    const run = async (): Promise<unknown> => {
      switch (operation) {
        case "claim":
          return f.queue.claim("a", { isolated: true });
        case "markPreparing":
          return f.queue.markPreparing!(claim!, { isolated: false });
        case "markWaiting":
        case "yieldClaim":
        case "holdForReview":
          return f.queue[operation]!(claim!);
        case "release":
        case "complete":
        case "delete":
          return f.queue[operation](claim!);
        case "fail":
          return f.queue.fail(claim!, { reason: "handler-error" });
        case "crash":
          return f.crash();
        case "resubmit":
          return f.queue.resubmit!("a");
        case "purge":
          return f.queue.purge!();
        case "prune":
          return f.queue.prune({ pendingMaxEntries: 0 });
      }
      return operation satisfies never;
    };
    const before = [f.dump(), f.records()];
    const removes = ["complete", "delete", "purge", "prune"].includes(operation);
    const restore = rejectRecordWrites(removes ? "DELETE" : "INSERT");
    try {
      await expect(run()).rejects.toThrow("record write rejected");
      expect([f.dump(), f.records()]).toEqual(before);
    } finally {
      restore();
    }
    expect(await run()).toBeTruthy();
    expect([f.dump(), f.records()]).not.toEqual(before);
  });

  it("recovers a killed process by what each claim was doing", async () => {
    const f = fixture(state.root);
    for (const id of ["preparing", "waiting"]) {
      await f.enqueue(id, 10);
    }
    const source = (file: string) => JSON.stringify(pathToFileURL(path.resolve("src", file)).href);
    const script = `
      import { installGatewayDatabaseEngine } from ${source("gateway/server-database-engine.ts")};
      import { createIngressDrainOwnerId } from ${source("channels/message/ingress-claim-owner.ts")};
      import { createChannelIngressQueue } from ${source("channels/message/ingress-queue.ts")};
      await installGatewayDatabaseEngine();
      const queue = createChannelIngressQueue({ channelId: "test", accountId: process.env.TEST_ACCOUNT });
      const ownerId = createIngressDrainOwnerId();
      await queue.claim("preparing", { ownerId });
      const claim = await queue.claim("waiting", { ownerId });
      console.log("marked=" + (await queue.markWaiting(claim)));
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(path.resolve("scripts/tsx.mjs")).href,
        "--input-type=module",
        "--eval",
        script,
      ],
      {
        env: { ...process.env, NODE_OPTIONS: "", TEST_ACCOUNT: f.accountId },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = once(child, "exit");
    let output = "";
    try {
      await new Promise<void>((resolve, reject) => {
        child.stderr.on("data", (chunk) => (output += String(chunk)));
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          if (output.includes("marked=")) {
            resolve();
          }
        });
        child.once("exit", () => reject(new Error(`child exited early: ${output}`)));
      });
    } finally {
      child.kill("SIGKILL");
      await exited;
    }
    expect(output).toContain("marked=true");
    expect((await f.queue.listClaims()).find((row) => row.id === "waiting")).toMatchObject({
      recovery: ORDINARY,
    });
    const drain = createChannelIngressDrain({
      queue: f.queue,
      ownerId: createIngressDrainOwnerId(),
      dispatchClaimedEvent: () => undefined,
    });
    try {
      expect(await drain.recoverStaleClaims()).toBe(2);
    } finally {
      drain.dispose();
    }
    const waiting = await f.pending("waiting");
    expect(waiting).toMatchObject({ attempts: 0, receivedAt: 10, recovery: ORDINARY });
    expect(waiting).not.toHaveProperty("lastError");
    expect(await f.pending("preparing")).toMatchObject({
      attempts: 1,
      lastError: MARKER,
      receivedAt: 10,
      recovery: { needsIsolation: true, started: "never" },
    });
  }, 60_000);
});

describe.each(engines)("%s channel ingress recovery backup", (engine) => {
  it("restores rows together with their records", async () => {
    await withOpenClawTestState(
      { layout: "state-only", scenario: "minimal", prefix: "ingress-recovery-backup-" },
      async (testState) => {
        const suffix = randomUUID().replaceAll("-", "");
        const databases = { source: `ingress_src_${suffix}`, restored: `ingress_dst_${suffix}` };
        const connectionFor = (name: string) => {
          const url = new URL(mixedAgentConnection!);
          url.pathname = `/${name}`;
          return url.href;
        };
        const admin =
          engine === "postgres"
            ? new Client({ connectionString: mixedAgentConnection })
            : undefined;
        await admin?.connect();
        const select = async (name?: string) => {
          await closeStateDatabaseForTest();
          resetDatabaseEngineSelectionForTest();
          resetConfigRuntimeState();
          if (name) {
            process.env.OPENCLAW_INGRESS_TEST_PG = connectionFor(name);
            await testState.writeConfig({
              database: {
                engine: "sqlite",
                families: { state: { engine: "postgres" } },
                postgres: {
                  connection: {
                    source: "env",
                    provider: "default",
                    id: "OPENCLAW_INGRESS_TEST_PG",
                  },
                },
              },
            });
          }
          await installGatewayDatabaseEngine();
        };
        try {
          for (const name of admin ? Object.values(databases) : []) {
            await admin!.query(`CREATE DATABASE "${name}"`);
            const client = new Client({ connectionString: connectionFor(name) });
            await client.connect();
            await client.query(
              "CREATE EXTENSION vector; CREATE EXTENSION pg_trgm; CREATE EXTENSION unaccent",
            );
            await client.end();
          }
          await select(admin && databases.source);
          const f = fixture(testState.stateDir);
          for (const id of ["held", "marked", "waiting"]) {
            await f.enqueue(id, 10);
          }
          await markNeedsIsolation(f, "held");
          expect(await f.queue.holdForReview!("held")).toBe(true);
          await markNeedsIsolation(f, "marked");
          expect(await f.queue.markWaiting!(await f.claim("waiting"))).toBe(true);
          const snapshot = async (queue: Fixture["queue"]) => ({
            pending: await queue.listPending(),
            claims: await queue.listClaims(),
            failed: await queue.listFailed!(),
          });
          const before = await snapshot(f.queue);
          expect(before).toMatchObject({
            pending: [{ id: "marked", recovery: { needsIsolation: true } }],
            claims: [{ id: "waiting", recovery: ORDINARY }],
            failed: [{ id: "held", recovery: { needsIsolation: true, started: "never" } }],
          });
          const backup = await createBackupArchive({
            output: testState.path("archive.tar.gz"),
            includeWorkspace: false,
          });
          await closeStateDatabaseForTest();
          resetDatabaseEngineSelectionForTest();
          resetConfigRuntimeState();
          await fs.rm(testState.statePath("state"), { recursive: true });
          if (admin) {
            process.env.OPENCLAW_INGRESS_TEST_PG = connectionFor(databases.restored);
            await testState.writeConfig({ database: { engine: "sqlite" } });
          }
          const target = testState.path("restored");
          await backupRestoreCommand(createTestRuntime(), { archive: backup.archivePath, target });
          const restoredState = path.join(
            target,
            buildBackupArchivePath(backup.archiveRoot, testState.stateDir),
          );
          await closeStateDatabaseForTest();
          await fs.rm(testState.statePath("state"), { recursive: true, force: true });
          await fs.cp(path.join(restoredState, "state"), testState.statePath("state"), {
            recursive: true,
          });
          await select(admin && databases.restored);
          const restored = fixture(testState.stateDir, f.accountId);
          expect(withDatabase(isPostgresSqlConnection)).toBe(engine === "postgres");
          expect(await snapshot(restored.queue)).toEqual(before);
          restored.tick(1_000);
          expect(await restored.crash()).toBe(1);
          expect(await restored.pending("waiting")).toMatchObject({ attempts: 0 });
        } finally {
          await closeStateDatabaseForTest();
          resetDatabaseEngineSelectionForTest();
          resetConfigRuntimeState();
          delete process.env.OPENCLAW_INGRESS_TEST_PG;
          for (const name of admin ? Object.values(databases) : []) {
            await admin!.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
          }
          await admin?.end();
        }
      },
    );
  }, 60_000);
});
