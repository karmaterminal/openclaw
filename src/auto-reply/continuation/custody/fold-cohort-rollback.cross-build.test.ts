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
  cancelPendingDelegates,
  classifyRecoverablePendingDelegates,
  clearRecoverableDelegatesChainTokensFold,
  consumePendingDelegates,
} from "../delegate-store.js";
import { resetContinuationCustodyProjection } from "./custody-projection.js";
import {
  createContinuationRecord,
  hydrateContinuationCustody,
  listContinuationRecords,
  resolveContinuationCustodyDatabasePath,
} from "./custody-store.js";

const phase = process.env.R4B_XBUILD_PHASE;
const root = process.env.R4B_XBUILD_DIR ?? "";
const build = process.env.R4B_XBUILD_BUILD ?? "";

const OWNER = "agent:main:subagent:fold-cohort-probe";
const HOUR_MS = 3_600_000;
const CONTENT_VERSION = "state.schema.contentVersion";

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

function databaseIn(stateDir: string): string {
  return path.join(stateDir, "state", "openclaw.sqlite");
}

function copyStateDir(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
  fs.rmSync(`${databaseIn(to)}.seal`, { force: true });
}

function withDatabase<T>(databasePath: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(databasePath);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

function dump(databasePath: string) {
  return withDatabase(databasePath, (db) => {
    const columns = (
      db.prepare("PRAGMA table_info(continuation_records)").all() as { name: string }[]
    ).map((column) => column.name);
    const cohortColumns = columns.filter((name) => name.startsWith("fold_cohort"));
    const rows = db
      .prepare(
        `SELECT record_id, status, revision, phase, failure_reason, state_json${cohortColumns
          .map((name) => `, ${name}`)
          .join("")} FROM continuation_records ORDER BY record_id`,
      )
      .all()
      .map((row) => {
        const text = String(row.state_json);
        return Object.assign(row, { state_json: text.startsWith("{") ? JSON.parse(text) : text });
      });
    const members = hasTable(db, "continuation_fold_cohort_members")
      ? db.prepare("SELECT * FROM continuation_fold_cohort_members ORDER BY record_id").all()
      : undefined;
    const version = db.prepare("PRAGMA user_version").get();
    const content = db
      .prepare("SELECT * FROM config_machine_state WHERE state_key = ?")
      .get(CONTENT_VERSION);
    return { version, content, columns, rows, members };
  });
}

function writeReport(name: string, report: unknown): void {
  const file = path.join(root, "reports", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}

async function attempt<T>(
  run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    };
  }
}

const VARIANTS: Record<string, (db: DatabaseSync) => void> = {
  baseline: () => {},
  "a-key": (db) => {
    db.exec(
      "UPDATE continuation_records SET state_json = json_set(state_json, '$.chainTokensFoldCohort', CASE record_id WHEN 'b' THEN 'cohort-b' ELSE 'cohort-a' END) WHERE record_id IN ('a1', 'a2', 'b')",
    );
  },
  "b-column": addCohortColumns,
  "c-table": (db) => {
    db.exec(
      `CREATE TABLE continuation_fold_cohort_members (
        record_id TEXT NOT NULL PRIMARY KEY REFERENCES continuation_records(record_id) ON DELETE CASCADE,
        cohort_id TEXT NOT NULL,
        record_revision INTEGER NOT NULL
      ) STRICT`,
    );
    db.exec(
      "INSERT INTO continuation_fold_cohort_members SELECT record_id, CASE record_id WHEN 'b' THEN 'cohort-b' ELSE 'cohort-a' END, revision FROM continuation_records WHERE record_id IN ('a1', 'a2', 'b')",
    );
  },
  "v43-nofloor": (db) => bumpStateVersion(db, 43, null),
  "v43-floor42": (db) => bumpStateVersion(db, 43, 42),
  "v43-floor42-b-column": (db) => {
    addCohortColumns(db);
    bumpStateVersion(db, 43, 42);
  },
};

function addCohortColumns(db: DatabaseSync): void {
  db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_id TEXT");
  db.exec("ALTER TABLE continuation_records ADD COLUMN fold_cohort_revision INTEGER");
  db.exec(
    "UPDATE continuation_records SET fold_cohort_id = CASE record_id WHEN 'b' THEN 'cohort-b' ELSE 'cohort-a' END, fold_cohort_revision = revision WHERE record_id IN ('a1', 'a2', 'b')",
  );
}

function bumpStateVersion(db: DatabaseSync, version: number, minReader: number | null): void {
  const columns = (
    db.prepare("PRAGMA table_info(config_machine_state)").all() as { name: string }[]
  ).map((column) => column.name);
  if (!columns.includes("min_reader")) {
    db.exec("ALTER TABLE config_machine_state ADD COLUMN min_reader INTEGER");
  }
  db.exec(`PRAGMA user_version = ${version}`);
  db.prepare("UPDATE schema_meta SET schema_version = ? WHERE meta_key = 'primary'").run(version);
  db.prepare(
    "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms, min_reader) VALUES (?, ?, ?, ?) ON CONFLICT (state_key) DO UPDATE SET value_json = excluded.value_json, min_reader = excluded.min_reader",
  ).run(CONTENT_VERSION, String(version), Date.now(), minReader);
}

describe.runIf(phase === "fixtures")("cross-build fold-cohort fixtures (new build)", () => {
  it("writes one state directory per candidate", async () => {
    const seedDir = tempDirs.make("openclaw-fold-cohort-xbuild-seed-");
    await openState(seedDir);
    const now = Date.now() - 1_000;
    for (const row of [
      { id: "a1", fold: 500 },
      { id: "a2", fold: 500 },
      { id: "b", fold: 500, delayMs: HOUR_MS },
      { id: "legacy", fold: 77 },
    ]) {
      const result = await createContinuationRecord({
        recordId: row.id,
        kind: "delegate",
        ownerSessionKey: OWNER,
        status: "queued",
        phase: "Queued for continuation dispatch",
        createdAt: now,
        dueAt: now + (row.delayMs ?? 0),
        stateJson: JSON.stringify({
          kind: "continuation_delegate",
          task: `fold cohort probe ${row.id}`,
          originRunId: "run-probe",
          ...(row.delayMs !== undefined ? { delayMs: row.delayMs, firstArmedAt: now } : {}),
          chainTokensFold: row.fold,
        }),
      });
      expect(result.outcome).toBe("created");
    }
    expect(resolveContinuationCustodyDatabasePath()).toBe(databaseIn(seedDir));
    await closeState();
    for (const [variant, write] of Object.entries(VARIANTS)) {
      const target = path.join(root, "fixtures", variant);
      copyStateDir(seedDir, target);
      withDatabase(databaseIn(target), write);
      writeReport(`fixtures/${variant}.json`, dump(databaseIn(target)));
    }
  });
});

describe.runIf(phase === "rollback")("cross-build fold-cohort rollback (old build)", () => {
  it.for(Object.keys(VARIANTS))("%s", async (variant) => {
    const work = tempDirs.make(`openclaw-fold-cohort-xbuild-${variant}-`);
    copyStateDir(path.join(root, "fixtures", variant), work);
    const steps: Record<string, unknown> = {};
    steps.open = await attempt(() => openState(work));
    if ((steps.open as { ok: boolean }).ok) {
      steps.bootClassify = await attempt(() => classifyRecoverablePendingDelegates({}));
      steps.afterBoot = dump(databaseIn(work));
      steps.claim = await attempt(async () =>
        (await consumePendingDelegates(OWNER)).map((delegate) => delegate.flowId),
      );
      steps.clear = await attempt(() => clearRecoverableDelegatesChainTokensFold(OWNER, {}));
      steps.annotate = await attempt(() => annotateQueuedDelegatesChainTokensFold(OWNER, 300));
      steps.insert = await attempt(
        async () =>
          (
            await createContinuationRecord({
              recordId: "inserted",
              kind: "delegate",
              ownerSessionKey: OWNER,
              status: "queued",
              phase: "Queued for continuation dispatch",
              createdAt: Date.now(),
              dueAt: Date.now() + HOUR_MS,
              stateJson: JSON.stringify({
                kind: "continuation_delegate",
                task: "fold cohort probe inserted",
                delayMs: HOUR_MS,
                chainTokensFold: 300,
              }),
            })
          ).outcome,
      );
      steps.afterWriters = dump(databaseIn(work));
      steps.cancel = await attempt(() => cancelPendingDelegates(OWNER));
      steps.decoded = Object.fromEntries(
        (await listContinuationRecords({ ownerSessionKey: OWNER })).map((record) => [
          record.recordId,
          decodeDelegateState(record) !== undefined,
        ]),
      );
    }
    await closeState();
    steps.final = dump(databaseIn(work));
    const after = path.join(root, "after", build, variant);
    copyStateDir(work, after);
    writeReport(`rollback-${build}/${variant}.json`, { build, variant, steps });
  });
});

describe.runIf(phase === "reupgrade")("cross-build fold-cohort re-upgrade (new build)", () => {
  const afterRoot = path.join(root, "after");
  const cases = fs.existsSync(afterRoot)
    ? fs
        .readdirSync(afterRoot)
        .flatMap((from) =>
          fs.readdirSync(path.join(afterRoot, from)).map((variant) => ({ from, variant })),
        )
    : [];
  it.for(cases)("$from/$variant", async ({ from, variant }) => {
    const work = tempDirs.make(`openclaw-fold-cohort-reupgrade-${variant}-`);
    copyStateDir(path.join(afterRoot, from, variant), work);
    const open = await attempt(() => openState(work));
    const decoded = open.ok
      ? Object.fromEntries(
          (await listContinuationRecords({ ownerSessionKey: OWNER })).map((record) => [
            record.recordId,
            decodeDelegateState(record) !== undefined,
          ]),
        )
      : undefined;
    await closeState();
    writeReport(`reupgrade-${build}/${from}/${variant}.json`, {
      build,
      from,
      variant,
      open,
      decoded,
      final: dump(databaseIn(work)),
    });
  });
});
