import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  continuationCustodyWriters,
  type ContinuationCustodyWriterId,
} from "./continuation-custody-writers.js";
import { SCHEMA_MIGRATION_BACKUP_TABLES } from "./schema-migration-backup-tables.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const productionFiles = execFileSync("git", ["ls-files", "-z", "--", "src"], {
  cwd: repoRoot,
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
})
  .split("\0")
  .filter(
    (file) =>
      file.endsWith(".ts") &&
      !/\.test\.ts$|test-support|test-helpers|\.fixture|\/postgres-schema\.generated\//u.test(file),
  );
const sources = new Map(
  productionFiles.map((file) => [file, fs.readFileSync(path.join(repoRoot, file), "utf8")]),
);

const custodyTables = ["agent_delivery_adoptions", "agent_turn_effect_inventory"];
const rosterTable = "agent_databases";

function statementSites(tables: readonly string[]): string[] {
  const names = tables.join("|");
  const raw = new RegExp(
    `(INSERT( OR [A-Z]+)? INTO|UPDATE|DELETE FROM|REPLACE INTO)\\s+(${names})\\b`,
    "gu",
  );
  const kysely = new RegExp(
    `(insertInto|updateTable|deleteFrom|replaceInto)\\(\\s*"(${names})"`,
    "gu",
  );
  const sites: string[] = [];
  for (const [file, text] of sources) {
    for (const pattern of [raw, kysely]) {
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index).split("\n").length;
        sites.push(`${file}:${match[0].replace(/\s+/gu, " ")}#${line}`);
      }
    }
  }
  return sites.map((site) => site.replace(/#\d+$/u, "")).toSorted();
}

const registeredCustodyStatements: Record<string, ContinuationCustodyWriterId | "W10-seal-row"> = {
  "src/state/continuation-lineage-adoption.ts:INSERT INTO agent_delivery_adoptions": "W1",
  "src/state/continuation-lineage-adoption.ts:UPDATE agent_delivery_adoptions#W2": "W2",
  "src/state/continuation-effect-ledger.ts:INSERT INTO agent_turn_effect_inventory": "W3",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_delivery_adoptions#W4": "W4",
  "src/state/continuation-lineage-adoption.ts:UPDATE agent_delivery_adoptions#W5": "W5",
  "src/config/sessions/session-accessor.sqlite-entry-store.ts:UPDATE agent_delivery_adoptions":
    "W6",
  "src/state/continuation-owner-decisions.ts:UPDATE agent_delivery_adoptions": "W7",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_delivery_adoptions#W8": "W8",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_delivery_adoptions#W9": "W9",
  "src/state/continuation-settlement-boot.ts:INSERT INTO agent_turn_effect_inventory":
    "W10-seal-row",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_turn_effect_inventory#seq": "W10",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_turn_effect_inventory#seal": "W10",
  "src/state/continuation-settlement-boot.ts:UPDATE agent_delivery_adoptions#W11": "W11",
  "src/state/continuation-effect-ledger.ts:UPDATE agent_turn_effect_inventory#W12a": "W12",
  "src/state/continuation-effect-ledger.ts:UPDATE agent_turn_effect_inventory#W12b": "W12",
};

const registeredRosterStatements = [
  'src/infra/update-candidate-state.ts:deleteFrom("agent_databases"',
  'src/infra/update-candidate-state.ts:updateTable("agent_databases"',
  'src/state/openclaw-agent-db-path-repair.ts:deleteFrom("agent_databases"',
  'src/state/openclaw-agent-db-path-repair.ts:insertInto("agent_databases"',
  'src/state/openclaw-agent-db-registry.ts:deleteFrom("agent_databases"',
  'src/state/openclaw-agent-db-registry.ts:deleteFrom("agent_databases"',
  'src/state/openclaw-agent-db-registry.ts:insertInto("agent_databases"',
  "src/state/openclaw-state-db-schema-repair.ts:DELETE FROM agent_databases",
  "src/state/openclaw-state-db-schema-repair.ts:UPDATE agent_databases",
  "src/state/openclaw-state-db-schema-repair.ts:UPDATE agent_databases",
];

const computedTableSites: Record<
  string,
  { count: number; coverage: "M" | "F" | "X" | "not an agent store" }
> = {
  "src/gateway/operator-approval-standing-grants.worker.ts": {
    count: 1,
    coverage: "not an agent store",
  },
  "src/infra/database-engine/port-command.worker.ts": { count: 2, coverage: "F" },
  "src/infra/database-engine/port.worker.ts": { count: 3, coverage: "F" },
  "src/infra/database-engine/postgres-search-schema.ts": { count: 10, coverage: "M" },
  "src/infra/database-engine/postgres-vector.ts": { count: 2, coverage: "M" },
  "src/infra/database-engine/search-extension.ts": { count: 1, coverage: "M" },
  "src/infra/database-engine/sqlite-search-schema.ts": { count: 10, coverage: "M" },
  "src/infra/database-engine/sqlite-vector.ts": { count: 5, coverage: "M" },
  "src/infra/gateway-lock-recovery-postgres.ts": { count: 1, coverage: "not an agent store" },
  "src/infra/sqlite-migration-scoped-snapshot.ts": { count: 5, coverage: "M" },
  "src/infra/sqlite-strict.ts": { count: 3, coverage: "M" },
  "src/infra/sqlite-temp-generation-schema.ts": { count: 2, coverage: "M" },
  "src/snapshot/database-backup.operations.ts": { count: 4, coverage: "F" },
  "src/snapshot/git-backup-codec.ts": { count: 2, coverage: "F" },
  "src/state/continuation-postgres-retirement.ts": { count: 1, coverage: "M" },
  "src/state/openclaw-agent-board-schema.ts": { count: 2, coverage: "M" },
  "src/state/openclaw-agent-participants-migration.ts": { count: 2, coverage: "M" },
  "src/state/openclaw-agent-transcript-fts-schema.ts": { count: 1, coverage: "M" },
  "src/state/openclaw-agent-transcript-payload-migration.ts": { count: 3, coverage: "M" },
  "src/state/openclaw-state-db-schema-helpers.ts": { count: 1, coverage: "not an agent store" },
  "src/state/openclaw-state-db-schema-repair.ts": { count: 4, coverage: "not an agent store" },
  "src/state/openclaw-state-db-schema-v12-foldin.ts": { count: 1, coverage: "not an agent store" },
  "src/state/openclaw-state-db-schema-v13-widerow.ts": { count: 4, coverage: "not an agent store" },
  "src/state/openclaw-state-db-schema-v22-columns.ts": { count: 3, coverage: "not an agent store" },
  "src/state/openclaw-state-db-schema-v31-workspace-manifests.ts": {
    count: 3,
    coverage: "not an agent store",
  },
  "src/state/openclaw-state-db-schema-v36-template-names.ts": {
    count: 10,
    coverage: "not an agent store",
  },
  "src/state/openclaw-state-db-table-retirements.ts": { count: 3, coverage: "not an agent store" },
  "src/state/openclaw-state-snapshot-sanitizer.ts": { count: 1, coverage: "not an agent store" },
  "src/state/sqlite-table-layout-migration.ts": { count: 3, coverage: "M" },
};

const maintenanceCallers: Record<string, string> = {
  "src/commands/doctor-migration-backup.ts":
    "prepareDoctorDatabaseMigrations' custodyBrackets (backup through the agent migrations)",
  "src/commands/doctor-session-sqlite-compact.ts": "compactTarget (the compaction it guards)",
  "src/commands/doctor-sqlite-reclamation.ts":
    "the per-target loop body (conversion and its verification)",
  "src/infra/state-migrations.media-persistence.ts":
    "the per-store migration, under runWithAgentDatabaseMaintenanceAuthority",
  "src/state/openclaw-agent-db-maintenance.ts": "runWithAgentDatabaseMaintenanceAuthority",
  "src/state/openclaw-agent-db-media-migration.ts": "the media prerequisite schema generator",
  "src/state/openclaw-agent-db-schema.ts": "the schema-ensure generator",
  "src/state/openclaw-agent-session-window-repair.ts": "the repair transaction, through commit",
};

const authorityOwnedMaintenanceCallers = new Set(["src/state/openclaw-agent-db-maintenance.ts"]);

function custodyStatementKeys(): string[] {
  const keys: string[] = [];
  for (const site of statementSites(custodyTables)) {
    const [file, statement] = site.split(/:(.*)/su);
    const text = sources.get(file!)!;
    if (file === "src/state/continuation-lineage-adoption.ts" && statement!.startsWith("UPDATE")) {
      keys.push(`${site}#${keys.some((key) => key.endsWith("#W2")) ? "W5" : "W2"}`);
    } else if (
      file === "src/state/continuation-settlement-boot.ts" &&
      statement === "UPDATE agent_delivery_adoptions"
    ) {
      const seen = keys.filter((key) =>
        key.startsWith(`${file}:UPDATE agent_delivery_adoptions`),
      ).length;
      keys.push(`${site}#${["W11", "W8", "W9", "W4"][seen]}`);
    } else if (
      file === "src/state/continuation-settlement-boot.ts" &&
      statement === "UPDATE agent_turn_effect_inventory"
    ) {
      const seen = keys.filter((key) =>
        key.startsWith(`${file}:UPDATE agent_turn_effect_inventory`),
      ).length;
      keys.push(`${site}#${["seq", "seal"][seen]}`);
    } else if (
      file === "src/state/continuation-effect-ledger.ts" &&
      statement === "UPDATE agent_turn_effect_inventory"
    ) {
      const seen = keys.filter((key) =>
        key.startsWith(`${file}:UPDATE agent_turn_effect_inventory`),
      ).length;
      keys.push(`${site}#${["W12a", "W12b"][seen]}`);
    } else {
      keys.push(site);
    }
    expect(text).toBeDefined();
  }
  return keys;
}

describe("continuation custody writer ratchet (G0, design v6 §11.1)", () => {
  it("(a) registers every production statement that writes a custody table, with its bracket", () => {
    expect(statementSites(custodyTables).length).toBe(
      Object.keys(registeredCustodyStatements).length,
    );
    expect(new Set(custodyStatementKeys())).toEqual(
      new Set(Object.keys(registeredCustodyStatements)),
    );
    for (const [id, effect] of Object.entries(continuationCustodyWriters)) {
      const writer = id as ContinuationCustodyWriterId;
      const files = Object.entries(registeredCustodyStatements)
        .filter(([, registered]) => registered === writer)
        .map(([key]) => key.split(":")[0]!);
      expect(files.length, writer).toBeGreaterThan(0);
      for (const file of new Set(files)) {
        const text = sources.get(file)!;
        if (effect === "add" || effect === "mixed") {
          expect(text, `${writer} opens its bracket in ${file}`).toMatch(
            new RegExp(`openContinuationCustodyAddition\\([^)]*"${writer}"`, "u"),
          );
        }
        if (effect === "remove" || effect === "mixed") {
          expect(text, `${writer} proves its removal in ${file}`).toMatch(
            new RegExp(`proveContinuationCustodyRemoval\\([^)]*"${writer}"`, "u"),
          );
        }
      }
    }
  });

  it("(a) registers every production statement that writes the roster table", () => {
    expect(statementSites([rosterTable])).toEqual(registeredRosterStatements.toSorted());
    const rosterBrackets: Record<string, number> = {
      "src/infra/update-candidate-state.ts": 1,
      "src/state/openclaw-agent-db-path-repair.ts": 1,
      "src/state/openclaw-agent-db-registry.ts": 3,
      "src/state/openclaw-state-db-schema-repair.ts": 1,
    };
    for (const file of new Set(registeredRosterStatements.map((site) => site.split(":")[0]!))) {
      expect(
        [...sources.get(file)!.matchAll(/openContinuationCustodyRoster(?:Bracket|Addition)\(/gu)]
          .length,
        `${file} brackets each roster write`,
      ).toBe(rosterBrackets[file]);
    }
  });

  it("(b) registers every production SQL site with a computed table name and its coverage class", () => {
    const pattern =
      /(INSERT( OR [A-Z]+)? INTO|DELETE FROM|DROP TABLE( IF EXISTS)?|ALTER TABLE|UPDATE|REPLACE INTO)\s+["`]?\$\{/gu;
    const counts: Record<string, number> = {};
    for (const [file, text] of sources) {
      const matches = [...text.matchAll(pattern)].length;
      if (matches > 0) {
        counts[file] = matches;
      }
    }
    expect(counts).toEqual(
      Object.fromEntries(
        Object.entries(computedTableSites).map(([file, site]) => [file, site.count]),
      ),
    );
  });

  it("(c) names no custody table in any schema-migration backup scope", () => {
    const named = JSON.stringify(SCHEMA_MIGRATION_BACKUP_TABLES);
    for (const table of custodyTables) {
      expect(named).not.toContain(table);
    }
  });

  it("(d) lets only the ACP spawn hint declare sessionAgentId", () => {
    const declaring = [...sources]
      .filter(([, text]) =>
        /(routeHint:\s*\{[^}]*sessionAgentId|assertActiveContinuationTurnNotFenced\(\{[^}]*sessionAgentId)/su.test(
          text,
        ),
      )
      .map(([file]) => file);
    expect(declaring).toEqual(["src/agents/subagents/spawn/acp-spawn.ts"]);
  });

  it("(e) registers every maintenance choke-point caller with the scope that owns its bracket", () => {
    const callers = [...sources]
      .filter(
        ([file, text]) =>
          file !== "src/state/openclaw-agent-db-lease.ts" &&
          /invalidateOpenClawAgentDatabaseIntegrityBeforeMutation\(/u.test(text),
      )
      .map(([file]) => file)
      .toSorted();
    expect(callers).toEqual(Object.keys(maintenanceCallers).toSorted());
    for (const file of callers) {
      const text = sources.get(file)!;
      for (const match of text.matchAll(
        /invalidateOpenClawAgentDatabaseIntegrityBeforeMutation\(/gu,
      )) {
        const before = text.slice(Math.max(0, match.index - 80), match.index);
        if (authorityOwnedMaintenanceCallers.has(file)) {
          expect(text, `${file} asserts its maintenance authority`).toContain(
            "assertAgentDatabaseMaintenanceAuthority(",
          );
          continue;
        }
        expect(before, `${file} binds the bracket to its mutation`).toMatch(
          /\.use\(\s*(?:\w+\.)?$/u,
        );
      }
    }
  });

  it("(f) registers no writer that adds in one store and removes from another", () => {
    const writerFiles = new Set(
      Object.keys(registeredCustodyStatements).map((key) => key.split(":")[0]!),
    );
    for (const file of writerFiles) {
      const text = sources.get(file)!;
      for (const match of text.matchAll(
        /(openContinuationCustodyAddition|proveContinuationCustodyRemoval)\(\s*([\w.]+)/gu,
      )) {
        expect(["db", "database.db"], `${file} brackets on ${match[2]}`).toContain(match[2]);
      }
    }
  });
});
