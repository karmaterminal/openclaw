// Memory Core (karmaterminal #1536): records a held reindex resource failure through the database
// owner's publication lane. Kept beside MemoryIndexDatabase rather than on it; tests replace
// `write` to lose one record.
import type { MemoryIndexDatabase } from "./manager-database-context.js";
import type { MemoryReindexResourceFailure } from "./manager-reindex-failure.js";

export const reindexFailureWriter = {
  async write(database: MemoryIndexDatabase, failure: MemoryReindexResourceFailure): Promise<void> {
    await database.settlePublication(() =>
      database.executePublication({ type: "index.writeReindexFailure", input: failure }, () => {
        if (!database.isOpen) {
          throw new Error("Memory database owner closed before recording a reindex failure");
        }
      }),
    );
  },
};
