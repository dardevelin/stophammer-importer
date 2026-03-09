// progress.ts — persistent resume cursor stored in import_state.db.
//
// Uses a minimal key/value table so we can add more tracked keys later
// without a schema migration.  The only key written today is
// `last_processed_id`, which holds the highest PodcastIndex `id` that was
// submitted (or attempted) in a previous run.

import Database from "better-sqlite3";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS import_progress (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

const KEY_LAST_ID = "last_processed_id";

export class ProgressStore {
  private readonly db: InstanceType<typeof Database>;

  constructor(statePath: string) {
    this.db = new Database(statePath);
    this.db.exec(SCHEMA);
  }

  /** Returns the last successfully processed PodcastIndex id, or 0. */
  getLastId(): number {
    const row = this.db
      .prepare<[], { value: string }>(
        "SELECT value FROM import_progress WHERE key = ?",
      )
      .get(KEY_LAST_ID) as { value: string } | undefined;
    return row ? parseInt(row.value, 10) : 0;
  }

  /** Persists the cursor so the next run resumes after this id. */
  setLastId(id: number): void {
    this.db
      .prepare(
        "INSERT INTO import_progress (key, value) VALUES (?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(KEY_LAST_ID, String(id));
  }

  /** Wipes the cursor so the next run starts from id=0. */
  reset(): void {
    this.db
      .prepare("DELETE FROM import_progress WHERE key = ?")
      .run(KEY_LAST_ID);
  }

  close(): void {
    this.db.close();
  }
}
