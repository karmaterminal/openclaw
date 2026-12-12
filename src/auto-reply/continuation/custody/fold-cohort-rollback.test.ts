import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { captureRuntimeConfigAsyncReader } from "../../../config/io.runtime.js";
import { clearRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { decodeDelegateState } from "../delegate-flow-store.js";
import {
  annotateQueuedDelegatesChainTokensFold,
  annotateQueuedDelegatesInheritedPolicy,
  cancelPendingDelegates,
  classifyRecoverablePendingDelegates,
  clearRecoverableDelegatesChainTokensFold,
  consumePendingDelegates,
  markPendingDelegateFailed,
} from "../delegate-store.js";
import { resetContinuationCustodyProjection } from "./custody-projection.js";
import {
  createContinuationRecord,
  hydrateContinuationCustody,
  listContinuationRecords,
  resolveContinuationCustodyDatabasePath,
} from "./custody-store.js";
import type { ContinuationRecord } from "./custody-store.types.js";

const OWNER = "agent:main:subagent:fold-cohort-probe";
const HOUR_MS = 3_600_000;

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeState();
    cleanup();
  }),
);

async function openState(stateDir: string): Promise<void> {
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  await captureRuntimeConfigAsyncReader()();
  await hydrateContinuationCustody();
}

async function closeState(): Promise<void> {
  resetContinuationCustodyProjection();
  clearRuntimeConfigSnapshot();
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
}

type SeedRow = {
  id: string;
  fold?: number;
  delayMs?: number;
  extra?: Record<string, unknown>;
};

async function seed(rows: readonly SeedRow[], now: number): Promise<void> {
  for (const row of rows) {
    const state = {
      kind: "continuation_delegate",
      task: `fold cohort probe ${row.id}`,
      originRunId: "run-probe",
      ...(row.delayMs !== undefined ? { delayMs: row.delayMs, firstArmedAt: now } : {}),
      ...(row.fold !== undefined ? { chainTokensFold: row.fold } : {}),
      ...row.extra,
    };
    const result = await createContinuationRecord({
      recordId: row.id,
      kind: "delegate",
      ownerSessionKey: OWNER,
      status: "queued",
      phase: "Queued for continuation dispatch",
      createdAt: now,
      dueAt: now + (row.delayMs ?? 0),
      stateJson: JSON.stringify(state),
    });
    expect(result.outcome).toBe("created");
  }
}

async function records(): Promise<Map<string, ContinuationRecord>> {
  const rows = await listContinuationRecords({ ownerSessionKey: OWNER });
  return new Map(rows.map((record) => [record.recordId, record]));
}

function foldOf(record: ContinuationRecord | undefined): number | undefined {
  return record ? decodeDelegateState(record)?.chainTokensFold : undefined;
}

/** Close this build's handle and hand the database to a raw writer at a new path, as a seat restart on another binary would find it. */
async function reopenAfterRawWrite(
  stateDir: string,
  write: (db: DatabaseSync) => void,
): Promise<{ stateDir: string; databasePath: string }> {
  const databasePath = resolveContinuationCustodyDatabasePath();
  await closeState();
  const moved = tempDirs.make("openclaw-fold-cohort-rollback-");
  fs.cpSync(stateDir, moved, { recursive: true });
  const movedDatabase = path.join(moved, path.relative(stateDir, databasePath));
  // A clean-close seal would let a same-schema binary skip validation of the raw write.
  fs.rmSync(`${movedDatabase}.seal`, { force: true });
  const db = new DatabaseSync(movedDatabase);
  try {
    write(db);
  } finally {
    db.close();
  }
  await openState(moved);
  expect(resolveContinuationCustodyDatabasePath()).toBe(movedDatabase);
  return { stateDir: moved, databasePath: movedDatabase };
}

function rawRows(databasePath: string, sql: string): Record<string, unknown>[] {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

describe("(a) an optional state-JSON key on a delegate row", () => {
  it("is refused by the strict decoder, skipped by every re-encoding writer, kept by patch-only writers, and failed with its state erased by boot recovery", async () => {
    const stateDir = tempDirs.make("openclaw-fold-cohort-a-");
    await openState(stateDir);
    const now = Date.now() - 1_000;
    await seed(
      [
        { id: "keyed", fold: 500, extra: { chainTokensFoldCohort: "cohort-a" } },
        {
          id: "keyed-later",
          fold: 500,
          delayMs: HOUR_MS,
          extra: { chainTokensFoldCohort: "cohort-a" },
        },
        { id: "plain", fold: 77 },
      ],
      now,
    );
    const seeded = await records();
    const keyed = seeded.get("keyed")!;
    expect(decodeDelegateState(keyed)).toBeUndefined();
    expect(foldOf(seeded.get("plain"))).toBe(77);

    await annotateQueuedDelegatesChainTokensFold(OWNER, 300);
    await annotateQueuedDelegatesInheritedPolicy(OWNER, { inheritedSilent: true });
    await clearRecoverableDelegatesChainTokensFold(OWNER, {});
    const rewritten = await records();
    expect(rewritten.get("keyed")).toMatchObject({
      revision: keyed.revision,
      stateJson: keyed.stateJson,
    });
    expect(foldOf(rewritten.get("plain"))).toBeUndefined();
    expect(rewritten.get("plain")!.revision).toBeGreaterThan(seeded.get("plain")!.revision);

    const later = rewritten.get("keyed-later")!;
    await markPendingDelegateFailed(
      { flowId: later.recordId, expectedRevision: later.revision, task: "probe" },
      "probe patch-only write",
    );
    expect((await records()).get("keyed-later")).toMatchObject({
      status: "failed",
      stateJson: later.stateJson,
    });

    await classifyRecoverablePendingDelegates({});
    const booted = await records();
    expect(booted.get("keyed")).toMatchObject({
      status: "failed",
      stateJson: "{}",
      phase: "Rejected invalid continuation payload",
      failureReason: "Pending continuation delegate payload could not be decoded.",
    });
    expect(booted.get("plain")!.status).toBe("queued");
  });

  it("is failed with its state erased by the claim path", async () => {
    const stateDir = tempDirs.make("openclaw-fold-cohort-a-claim-");
    await openState(stateDir);
    await seed(
      [{ id: "keyed", fold: 500, extra: { chainTokensFoldCohort: "cohort-a" } }, { id: "plain" }],
      Date.now() - 1_000,
    );
    const claimed = await consumePendingDelegates(OWNER, { ignoreDelay: true });
    expect(claimed.map((delegate) => delegate.flowId)).toEqual(["plain"]);
    expect((await records()).get("keyed")).toMatchObject({ status: "failed", stateJson: "{}" });
  });
});

const COHORT_ROWS: readonly SeedRow[] = [
  { id: "a1", fold: 500 },
  { id: "a2", fold: 500 },
  { id: "b", fold: 500, delayMs: HOUR_MS },
  { id: "legacy", fold: 77 },
];

/**
 * Drive this build's own fold writers over rows that carry cohort data it never
 * wrote: claim the due rows, clear folds, annotate a new fold, insert a row,
 * cancel the queue. Returns the revisions the cohort data was written at.
 */
async function runOldBuildWriters(): Promise<Map<string, number>> {
  const before = await records();
  const claimed = await consumePendingDelegates(OWNER);
  expect(claimed.map((delegate) => delegate.flowId).toSorted()).toEqual(["a1", "a2", "legacy"]);
  await clearRecoverableDelegatesChainTokensFold(OWNER, {});
  expect(foldOf((await records()).get("b"))).toBeUndefined();
  await annotateQueuedDelegatesChainTokensFold(OWNER, 300);
  expect(foldOf((await records()).get("b"))).toBe(300);
  await seed([{ id: "inserted", fold: 300, delayMs: HOUR_MS }], Date.now());
  return new Map([...before].map(([id, record]) => [id, record.revision]));
}

describe("(b) a nullable cohort column on continuation_records", () => {
  it.for([
    { variant: "bare columns", index: false },
    { variant: "bare columns with an owner+cohort index", index: true },
  ])(
    "$variant: this build admits the database and its custody writes keep the column, insert NULL, and delete it with the row",
    async ({ index }) => {
      const first = tempDirs.make("openclaw-fold-cohort-b-");
      await openState(first);
      await seed(COHORT_ROWS, Date.now() - 1_000);
      const { stateDir, databasePath } = await reopenAfterRawWrite(first, (db) => {
        db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_id TEXT");
        db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_revision INTEGER");
        if (index) {
          db.exec(
            "CREATE INDEX idx_continuation_records_fold_cohort ON continuation_records(owner_session_key, fold_cohort_id)",
          );
        }
        db.exec(
          "UPDATE continuation_records SET fold_cohort_id = CASE record_id WHEN 'b' THEN 'cohort-b' ELSE 'cohort-a' END, fold_cohort_revision = revision WHERE record_id IN ('a1', 'a2', 'b')",
        );
      });
      const written = await runOldBuildWriters();
      await cancelPendingDelegates(OWNER);
      const after = new Map(
        rawRows(
          databasePath,
          "SELECT record_id, status, revision, fold_cohort_id, fold_cohort_revision FROM continuation_records",
        ).map((row) => [row.record_id, row]),
      );
      expect([...after.keys()].toSorted()).toEqual(["a1", "a2", "legacy"]);
      for (const id of ["a1", "a2"]) {
        expect(after.get(id)).toMatchObject({
          status: "running",
          fold_cohort_id: "cohort-a",
          fold_cohort_revision: written.get(id),
        });
        expect(after.get(id)!.revision).not.toBe(written.get(id));
      }
      expect(after.get("legacy")).toMatchObject({ fold_cohort_id: null });

      // A restart on the same build admits the column it kept.
      await closeState();
      await openState(stateDir);
      expect((await records()).size).toBe(3);
    },
  );

  it("control: this build's reopen validates the moved database and refuses a non-nullable addition", async () => {
    const first = tempDirs.make("openclaw-fold-cohort-b-refused-");
    await openState(first);
    await seed(COHORT_ROWS, Date.now() - 1_000);
    await expect(
      reopenAfterRawWrite(first, (db) => {
        db.exec(
          "ALTER TABLE continuation_records ADD COLUMN fold_cohort_id TEXT NOT NULL DEFAULT 'none'",
        );
      }),
    ).rejects.toThrow(/continuation_records/);
  });

  it("an old build's clear and replacement annotation leave the column naming the cohort the row no longer carries", async () => {
    const first = tempDirs.make("openclaw-fold-cohort-b-stale-");
    await openState(first);
    await seed(COHORT_ROWS, Date.now() - 1_000);
    const { databasePath } = await reopenAfterRawWrite(first, (db) => {
      db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_id TEXT");
      db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_revision INTEGER");
      db.exec(
        "UPDATE continuation_records SET fold_cohort_id = 'cohort-b', fold_cohort_revision = revision WHERE record_id = 'b'",
      );
    });
    const written = await runOldBuildWriters();
    const [b] = rawRows(
      databasePath,
      "SELECT revision, state_json, fold_cohort_id, fold_cohort_revision FROM continuation_records WHERE record_id = 'b'",
    );
    expect(JSON.parse(String(b.state_json)).chainTokensFold).toBe(300);
    expect(b).toMatchObject({ fold_cohort_id: "cohort-b", fold_cohort_revision: written.get("b") });
    expect(b.revision).toBe(written.get("b")! + 2);
    const [inserted] = rawRows(
      databasePath,
      "SELECT fold_cohort_id FROM continuation_records WHERE record_id = 'inserted'",
    );
    expect(inserted).toEqual({ fold_cohort_id: null });
  });
});

describe("(c) a cohort side table keyed by record ID", () => {
  it.for([
    { variant: "no foreign key", foreignKey: false },
    { variant: "foreign key with ON DELETE CASCADE", foreignKey: true },
  ])(
    "$variant: this build admits the database and never touches the table; its deletes orphan or cascade",
    async ({ foreignKey }) => {
      const first = tempDirs.make("openclaw-fold-cohort-c-");
      await openState(first);
      await seed(COHORT_ROWS, Date.now() - 1_000);
      const { databasePath } = await reopenAfterRawWrite(first, (db) => {
        db.exec(
          `CREATE TABLE continuation_fold_cohort_members (
            record_id TEXT NOT NULL PRIMARY KEY${
              foreignKey ? " REFERENCES continuation_records(record_id) ON DELETE CASCADE" : ""
            },
            cohort_id TEXT NOT NULL,
            record_revision INTEGER NOT NULL
          ) STRICT`,
        );
        db.exec(
          "INSERT INTO continuation_fold_cohort_members SELECT record_id, CASE record_id WHEN 'b' THEN 'cohort-b' ELSE 'cohort-a' END, revision FROM continuation_records WHERE record_id IN ('a1', 'a2', 'b')",
        );
      });
      const written = await runOldBuildWriters();
      await cancelPendingDelegates(OWNER);
      const members = rawRows(
        databasePath,
        "SELECT m.record_id, m.cohort_id, m.record_revision, r.revision AS row_revision FROM continuation_fold_cohort_members m LEFT JOIN continuation_records r USING (record_id) ORDER BY m.record_id",
      );
      expect(members).toEqual([
        {
          record_id: "a1",
          cohort_id: "cohort-a",
          record_revision: written.get("a1"),
          row_revision: written.get("a1")! + 2,
        },
        {
          record_id: "a2",
          cohort_id: "cohort-a",
          record_revision: written.get("a2"),
          row_revision: written.get("a2")! + 2,
        },
        ...(foreignKey
          ? []
          : [
              {
                record_id: "b",
                cohort_id: "cohort-b",
                record_revision: written.get("b"),
                row_revision: null,
              },
            ]),
      ]);
    },
  );
});
