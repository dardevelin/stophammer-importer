// index.ts — CLI entry-point for the stophammer bulk importer.
//
// Usage:
//   bun src/index.ts [options]
//
// Options:
//   --db <path>         Path to podcastindex_feeds.db
//   --state <path>      Path to import_state.db
//   --ingest-url <url>  Stophammer ingest endpoint
//   --batch <n>         Feeds per DB query batch (default: 100)
//   --concurrency <n>   Parallel fetch+ingest workers (default: 5)
//   --dry-run           Log candidates without fetching or ingesting
//   --reset             Clear cursor and start from id=0
//
// Environment:
//   CRAWL_TOKEN  (required) — authenticates submissions to stophammer
//   INGEST_URL   (optional) — overrides --ingest-url

import { queryCandidates } from "./query.ts";
import { ProgressStore }   from "./progress.ts";
import { crawlAndIngest }  from "./crawl.ts";
import type { ImportConfig, Stats } from "./types.ts";

// ── Defaults ──────────────────────────────────────────────────────────────────

const DEFAULT_DB    = "/Volumes/T7/hey-v4v/podcastindex-snapshots/podcastindex_feeds.db";
const DEFAULT_STATE = "./import_state.db";
const DEFAULT_URL   = "http://localhost:8008/ingest/feed";
const DEFAULT_BATCH = 100;
const DEFAULT_CONC  = 5;

// ── CLI parsing ───────────────────────────────────────────────────────────────

function parseArgs(argv: string[]): { config: ImportConfig; reset: boolean } {
  const args = argv.slice(2); // drop "bun" and script path
  let dbPath    = DEFAULT_DB;
  let statePath = DEFAULT_STATE;
  let ingestUrl = process.env["INGEST_URL"] ?? DEFAULT_URL;
  let batchSize = DEFAULT_BATCH;
  let concurrency = DEFAULT_CONC;
  let dryRun  = false;
  let reset   = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    switch (a) {
      case "--db":
        dbPath = args[++i]!;
        break;
      case "--state":
        statePath = args[++i]!;
        break;
      case "--ingest-url":
        ingestUrl = args[++i]!;
        break;
      case "--batch":
        batchSize = parseInt(args[++i]!, 10);
        break;
      case "--concurrency":
        concurrency = parseInt(args[++i]!, 10);
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--reset":
        reset = true;
        break;
      default:
        console.error(`Unknown argument: ${a}`);
        process.exit(1);
    }
  }

  const crawlToken = process.env["CRAWL_TOKEN"] ?? "";
  if (!dryRun && !crawlToken) {
    console.error("CRAWL_TOKEN env var is required (unless --dry-run)");
    process.exit(1);
  }

  return {
    config: { dbPath, statePath, ingestUrl, batchSize, concurrency, dryRun, crawlToken },
    reset,
  };
}

// ── Stats display ─────────────────────────────────────────────────────────────

function printStats(stats: Stats): void {
  const { processed, accepted, rejected, no_change, errors } = stats;
  console.log(
    `  processed=${processed}  accepted=${accepted}  rejected=${rejected}  ` +
    `no_change=${no_change}  errors=${errors}`,
  );
}

// ── Pool helper ───────────────────────────────────────────────────────────────

/**
 * Runs `tasks` with at most `concurrency` active at once.
 * Resolves when all tasks complete.
 */
async function runPool<T>(
  tasks: (() => Promise<T>)[],
  concurrency: number,
): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const idx = next++;
      results[idx] = await tasks[idx]!();
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, worker);
  await Promise.all(workers);
  return results;
}

// ── Main import loop ──────────────────────────────────────────────────────────

async function run(): Promise<void> {
  const { config, reset } = parseArgs(process.argv);
  const { dbPath, statePath, ingestUrl, batchSize, concurrency, dryRun, crawlToken } = config;

  const progress = new ProgressStore(statePath);

  if (reset) {
    progress.reset();
    console.log("Cursor reset to 0.");
  }

  const startId = progress.getLastId();
  console.log(`Starting from id=${startId}  db=${dbPath}  dry-run=${dryRun}`);

  const stats: Stats = { processed: 0, accepted: 0, rejected: 0, no_change: 0, errors: 0 };
  let batchNum = 0;

  for await (const batch of queryCandidates(dbPath, startId, batchSize)) {
    batchNum++;
    const batchMaxId = batch[batch.length - 1]!.id;

    if (dryRun) {
      for (const row of batch) {
        console.log(`[dry-run] id=${row.id}  title=${row.title ?? "(no title)"}  url=${row.url}`);
      }
      stats.processed += batch.length;
      progress.setLastId(batchMaxId);
      console.log(`Batch ${batchNum}: ${batch.length} candidates (dry-run)`);
      printStats(stats);
      continue;
    }

    // Build tasks for this batch.
    const tasks = batch.map((candidate) => async () => {
      try {
        const resp = await crawlAndIngest(candidate, ingestUrl, crawlToken);
        stats.processed++;

        if (resp.no_change) {
          stats.no_change++;
        } else if (resp.accepted) {
          stats.accepted++;
        } else {
          // Distinguish network/parse errors from verifier rejections.
          const reason = resp.reason ?? "";
          if (reason.startsWith("fetch_error") || reason.startsWith("ingest_post_error")) {
            stats.errors++;
            console.warn(
              `  ERROR  id=${candidate.id}  url=${candidate.url}  reason=${reason}`,
            );
          } else {
            stats.rejected++;
          }
        }

        if (resp.warnings.length > 0) {
          console.warn(`  WARN   id=${candidate.id}  ${resp.warnings.join("; ")}`);
        }
      } catch (err: unknown) {
        stats.processed++;
        stats.errors++;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`  FATAL  id=${candidate.id}  ${msg}`);
      }
    });

    await runPool(tasks, concurrency);

    // Advance cursor after the whole batch so a crash mid-batch re-tries it
    // on next restart.  Partial re-processing is acceptable because stophammer
    // deduplicates on content_hash.
    progress.setLastId(batchMaxId);

    console.log(`Batch ${batchNum}: processed=${batch.length}  last_id=${batchMaxId}`);
    printStats(stats);
  }

  console.log("\nImport complete.");
  printStats(stats);
  progress.close();
}

run().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
