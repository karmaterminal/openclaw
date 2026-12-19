import { afterEach, expect, it } from "vitest";
import { requireNodeSqlite } from "./node-sqlite.js";
import {
  discardSqliteTransactionState,
  readSqliteRootTransactionScope,
  stageSqliteRootTransactionState,
  stageSqliteTransactionState,
} from "./sqlite-post-commit.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";

const databases: import("node:sqlite").DatabaseSync[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) {
    if (database.isOpen) {
      database.close();
    }
  }
});

function fixture() {
  const { DatabaseSync } = requireNodeSqlite();
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  database.exec("CREATE TABLE root_state (id TEXT PRIMARY KEY)");
  const write = (id: string) => database.prepare("INSERT INTO root_state VALUES (?)").run(id);
  const rows = () => database.prepare("SELECT id FROM root_state ORDER BY id").all();
  const settlements: string[] = [];
  const root = (label: string) =>
    stageSqliteRootTransactionState(database, {
      commit: () => settlements.push(`${label}:commit`),
      rollback: () => settlements.push(`${label}:rollback`),
      unknown: () => settlements.push(`${label}:unknown`),
    });
  return { database, write, rows, settlements, root };
}

it("keeps root state through an inner savepoint rollback and settles it once at the outer commit", () => {
  const { database, write, rows, settlements, root } = fixture();
  const delta: string[] = [];
  runSqliteImmediateTransactionSync(database, () => {
    write("outer");
    expect(root("bracket")).toBe(true);
    const scope = readSqliteRootTransactionScope(database);
    expect(() =>
      runSqliteImmediateTransactionSync(database, () => {
        write("inner");
        expect(readSqliteRootTransactionScope(database)).toBe(scope);
        stageSqliteTransactionState(database, {
          stage: () => delta.push("inner"),
          commit: () => {},
          rollback: () => delta.splice(delta.indexOf("inner"), 1),
        });
        throw new Error("inner failed");
      }),
    ).toThrow("inner failed");
    expect(settlements).toEqual([]);
    expect(delta).toEqual([]);
  });
  expect(rows()).toEqual([{ id: "outer" }]);
  expect(settlements).toEqual(["bracket:commit"]);
  expect(readSqliteRootTransactionScope(database)).toBeUndefined();
});

it("keeps root state first staged inside a savepoint that rolls back until the outer commit", () => {
  const { database, write, rows, settlements, root } = fixture();
  runSqliteImmediateTransactionSync(database, () => {
    write("outer");
    expect(() =>
      runSqliteImmediateTransactionSync(database, () => {
        write("inner");
        expect(root("bracket")).toBe(true);
        throw new Error("inner failed");
      }),
    ).toThrow("inner failed");
    expect(settlements).toEqual([]);
  });
  expect(rows()).toEqual([{ id: "outer" }]);
  expect(settlements).toEqual(["bracket:commit"]);
});

it("settles root state as a rollback when the outer transaction fails after an inner success", () => {
  const { database, write, rows, settlements, root } = fixture();
  expect(() =>
    runSqliteImmediateTransactionSync(database, () => {
      runSqliteImmediateTransactionSync(database, () => {
        write("inner");
        root("bracket");
      });
      expect(settlements).toEqual([]);
      throw new Error("outer failed");
    }),
  ).toThrow("outer failed");
  expect(rows()).toEqual([]);
  expect(settlements).toEqual(["bracket:rollback"]);
});

it("settles root state as unknown when the transaction state is discarded", () => {
  const { database, write, settlements, root } = fixture();
  expect(() =>
    runSqliteImmediateTransactionSync(database, () => {
      write("outer");
      root("bracket");
      discardSqliteTransactionState(database, new Error("connection lost"));
      throw new Error("connection lost");
    }),
  ).toThrow("connection lost");
  expect(settlements).toEqual(["bracket:unknown"]);
});

it("treats a failing root commit as an unknown outcome", () => {
  const { database, write, settlements } = fixture();
  runSqliteImmediateTransactionSync(database, () => {
    write("outer");
    stageSqliteRootTransactionState(database, {
      commit: () => {
        throw new Error("publish failed");
      },
      rollback: () => settlements.push("rollback"),
      unknown: () => settlements.push("unknown"),
    });
  });
  expect(settlements).toEqual(["unknown"]);
});

it("refuses root state outside a post-commit scope", () => {
  const { database, root } = fixture();
  expect(root("raw")).toBe(false);
  database.exec("BEGIN");
  try {
    expect(root("raw")).toBe(false);
  } finally {
    database.exec("ROLLBACK");
  }
});
