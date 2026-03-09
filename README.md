# stophammer-importer

Bulk importer for the [stophammer](https://github.com/dardevelin/stophammer) V4V music index.

Reads candidate feeds from a [PodcastIndex](https://podcastindex.org) SQLite snapshot
(`podcastindex_feeds.db`), fetches each RSS feed, and submits it to a stophammer node's
`/ingest/feed` endpoint. Tracks progress in a local state database so restarts resume
where they left off.

## Requirements

- [Bun](https://bun.sh) runtime
- A PodcastIndex database snapshot (`podcastindex_feeds.db`)

PodcastIndex publishes daily snapshots at https://podcastindex.org/developers

## Usage

```bash
CRAWL_TOKEN=secret bun src/index.ts \
  --db /path/to/podcastindex_feeds.db \
  --ingest-url http://localhost:8008/ingest/feed
```

### Options

| Flag | Default | Description |
|---|---|---|
| `--db <path>` | `/Volumes/T7/hey-v4v/podcastindex-snapshots/podcastindex_feeds.db` | Path to the PodcastIndex snapshot |
| `--state <path>` | `./import_state.db` | Progress cursor database (created automatically) |
| `--ingest-url <url>` | `http://localhost:8008/ingest/feed` | Stophammer ingest endpoint |
| `--batch <n>` | `100` | Feeds per DB query batch |
| `--concurrency <n>` | `5` | Parallel fetch + ingest workers |
| `--dry-run` | off | Log candidates without fetching or ingesting |
| `--reset` | off | Clear cursor and restart from `id=0` |

### Environment variables

| Variable | Required | Description |
|---|---|---|
| `CRAWL_TOKEN` | yes (unless `--dry-run`) | Shared secret for stophammer ingest auth |
| `INGEST_URL` | no | Overrides `--ingest-url` |

## Resumable imports

Progress is stored in `--state` (default `./import_state.db`). If the process is
interrupted, the next run resumes from the last completed batch. A crash mid-batch
re-processes that batch — safe because stophammer deduplicates on content hash.

To restart from the beginning:

```bash
CRAWL_TOKEN=secret bun src/index.ts --db /path/to/snapshot.db --reset
```

## Dry run

Inspect which feeds would be submitted without making any network requests:

```bash
bun src/index.ts --db /path/to/snapshot.db --dry-run
```

## License

AGPL-3.0-only — see [LICENSE](LICENSE).
