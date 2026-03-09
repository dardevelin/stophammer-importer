// query.ts — reads candidate feeds from the PodcastIndex snapshot DB.
//
// Yields batches of CandidateRow via an async generator so the caller can
// process each batch and advance the cursor before requesting the next one.
// Only `id` (the primary key) is used as a cursor; no secondary index is
// required because SQLite can satisfy `id > :last_id ORDER BY id ASC` with
// the rowid B-tree.

import Database from "better-sqlite3";
import type { CandidateRow } from "./types.ts";

const CANDIDATE_SQL = `
  SELECT id, url, podcastGuid, title, host
  FROM   podcasts
  WHERE  dead = 0
    AND (
      category1 LIKE '%music%'
      OR category2 LIKE '%music%'
      OR itunesType = 'serial'
    )
    AND  id > ?
  ORDER BY id ASC
  LIMIT ?
`;

/**
 * Opens the PodcastIndex snapshot DB in read-only mode and yields successive
 * batches of candidate rows.  Iteration stops when a batch comes back empty,
 * meaning the full candidate set has been exhausted.
 */
export async function* queryCandidates(
  dbPath: string,
  startId: number,
  batchSize: number,
): AsyncGenerator<CandidateRow[]> {
  // Read-only flag keeps our queries from accidentally taking a write lock on
  // the shared snapshot file.
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });

  try {
    const stmt = db.prepare<[number, number], CandidateRow>(CANDIDATE_SQL);
    let cursor = startId;

    while (true) {
      const rows = stmt.all(cursor, batchSize) as CandidateRow[];
      if (rows.length === 0) break;
      yield rows;
      cursor = rows[rows.length - 1]!.id;
    }
  } finally {
    db.close();
  }
}
