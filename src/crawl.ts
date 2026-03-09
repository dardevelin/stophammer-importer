// crawl.ts — fetch a live RSS feed, parse it, and POST to stophammer.
//
// Parsing is intentionally minimal: only the fields required by
// IngestFeedData / IngestTrackData are extracted.  Full namespace support
// (e.g. podcast:*, atom:*) is not needed here because stophammer's own
// verifiers re-parse the live feed.  We only need enough to populate the
// wire payload.

import type {
  CandidateRow,
  IngestFeedData,
  IngestFeedRequest,
  IngestPaymentRoute,
  IngestResponse,
  IngestTrackData,
  IngestValueTimeSplit,
} from "./types.ts";

const FETCH_TIMEOUT_MS = 10_000;

// ── XML helpers ───────────────────────────────────────────────────────────────

/** Extract the text content of the first matching tag (case-sensitive). */
function tag(xml: string, name: string): string | undefined {
  // Match <name ...>content</name> — greedy within the tag, non-greedy body.
  const re = new RegExp(
    `<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`,
    "i",
  );
  const m = re.exec(xml);
  return m ? m[1]!.trim() : undefined;
}

/** Extract a named attribute from the first occurrence of a tag. */
function attr(xml: string, tagName: string, attrName: string): string | undefined {
  const re = new RegExp(`<${tagName}[^>]*\\s${attrName}="([^"]*)"`, "i");
  const m = re.exec(xml);
  return m ? m[1]!.trim() : undefined;
}

/** Extract all <item> blocks from the channel. */
function extractItems(channelXml: string): string[] {
  const items: string[] = [];
  const re = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(channelXml)) !== null) {
    items.push(m[1]!);
  }
  return items;
}

/** Strip CDATA wrappers and decode basic HTML entities. */
function clean(s: string | undefined): string | undefined {
  if (!s) return undefined;
  return s
    .replace(/^<!\[CDATA\[([\s\S]*?)]]>$/, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim() || undefined;
}

/** Parse an RFC-822 / ISO-8601 date string into Unix seconds, or undefined. */
function parseDate(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const ms = Date.parse(s);
  return isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

// ── Value block parsers ────────────────────────────────────────────────────────

/**
 * Parse <podcast:value> payment routes from an XML block.
 *
 * Only the first <podcast:value> element is examined; nested
 * <podcast:valueRecipient> elements are extracted from it.
 */
function parsePaymentRoutes(xml: string): IngestPaymentRoute[] {
  const valueBlock = /<podcast:value[\s>]([\s\S]*?)<\/podcast:value>/i.exec(xml);
  if (!valueBlock) return [];

  const routes: IngestPaymentRoute[] = [];
  const recipRe =
    /<podcast:valueRecipient([^>]*)\/>/gi;
  let m: RegExpExecArray | null;

  while ((m = recipRe.exec(valueBlock[1]!)) !== null) {
    const attrs = m[1]!;
    const get = (a: string) => {
      const am = new RegExp(`\\s${a}="([^"]*)"`, "i").exec(attrs);
      return am ? am[1]!.trim() : undefined;
    };

    const rawType = get("type") ?? "node";
    const route_type: IngestPaymentRoute["route_type"] =
      rawType === "lnaddress" ? "lnaddress" : "node";
    const address = get("address");
    if (!address) continue;

    const splitStr = get("split");
    const split = splitStr ? parseInt(splitStr, 10) : 1;

    routes.push({
      recipient_name: get("name"),
      route_type,
      address,
      custom_key:   get("customKey"),
      custom_value: get("customValue"),
      split:        isNaN(split) ? 1 : split,
      fee:          get("fee") === "true",
    });
  }

  return routes;
}

/**
 * Parse <podcast:valueTimeSplit> elements from an item XML block.
 */
function parseValueTimeSplits(xml: string): IngestValueTimeSplit[] {
  const splits: IngestValueTimeSplit[] = [];
  const re =
    /<podcast:valueTimeSplit([^>]*)>([\s\S]*?)<\/podcast:valueTimeSplit>/gi;
  let m: RegExpExecArray | null;

  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1]!;
    const get = (a: string) => {
      const am = new RegExp(`\\s${a}="([^"]*)"`, "i").exec(attrs);
      return am ? am[1]!.trim() : undefined;
    };

    const startStr = get("startTime");
    const start_time_secs = startStr ? parseInt(startStr, 10) : NaN;
    if (isNaN(start_time_secs)) continue;

    const remFeed = get("remotePercentage") ?? ""; // not the right attr — keep below
    const remote_feed_guid = get("remoteFeedGuid") ?? "";
    const remote_item_guid = get("remoteItemGuid") ?? "";
    if (!remote_feed_guid || !remote_item_guid) continue;

    const durStr = get("duration");
    const duration_secs = durStr ? parseInt(durStr, 10) : undefined;

    const splitStr = get("split");
    const split = splitStr ? parseInt(splitStr, 10) : 100;

    splits.push({
      start_time_secs,
      duration_secs: duration_secs && !isNaN(duration_secs) ? duration_secs : undefined,
      remote_feed_guid,
      remote_item_guid,
      split: isNaN(split) ? 100 : split,
    });
  }

  return splits;
}

// ── Item parser ───────────────────────────────────────────────────────────────

function parseItem(itemXml: string, feedExplicit: boolean): IngestTrackData | null {
  // guid is required
  const rawGuid = clean(tag(itemXml, "guid"));
  if (!rawGuid) return null;

  const rawTitle = clean(tag(itemXml, "title"));
  if (!rawTitle) return null;

  // enclosure
  const encUrl   = attr(itemXml, "enclosure", "url");
  const encType  = attr(itemXml, "enclosure", "type");
  const encBytes = attr(itemXml, "enclosure", "length");

  const rawDur = clean(
    tag(itemXml, "itunes:duration") ?? tag(itemXml, "duration"),
  );
  let duration_secs: number | undefined;
  if (rawDur) {
    // May be "HH:MM:SS", "MM:SS", or raw seconds.
    const parts = rawDur.split(":").map(Number);
    if (parts.length === 3) {
      duration_secs = (parts[0]! * 3600) + (parts[1]! * 60) + parts[2]!;
    } else if (parts.length === 2) {
      duration_secs = (parts[0]! * 60) + parts[1]!;
    } else {
      const n = parseInt(rawDur, 10);
      if (!isNaN(n)) duration_secs = n;
    }
  }

  const trackNumStr = clean(tag(itemXml, "podcast:episode") ?? tag(itemXml, "itunes:episode"));
  const seasonStr   = clean(tag(itemXml, "podcast:season")  ?? tag(itemXml, "itunes:season"));

  const explicitStr = clean(tag(itemXml, "itunes:explicit"))?.toLowerCase();
  const explicit =
    explicitStr === "yes" || explicitStr === "true"
      ? true
      : explicitStr === "no" || explicitStr === "false" || explicitStr === "clean"
      ? false
      : feedExplicit;

  return {
    track_guid:       rawGuid,
    title:            rawTitle,
    pub_date:         parseDate(clean(tag(itemXml, "pubDate"))),
    duration_secs,
    enclosure_url:    encUrl,
    enclosure_type:   encType,
    enclosure_bytes:  encBytes ? parseInt(encBytes, 10) : undefined,
    track_number:     trackNumStr ? parseInt(trackNumStr, 10) : undefined,
    season:           seasonStr   ? parseInt(seasonStr,   10) : undefined,
    explicit,
    description:      clean(tag(itemXml, "itunes:summary") ?? tag(itemXml, "description")),
    author_name:      clean(tag(itemXml, "itunes:author")  ?? tag(itemXml, "author")),
    payment_routes:   parsePaymentRoutes(itemXml),
    value_time_splits: parseValueTimeSplits(itemXml),
  };
}

// ── Feed parser ───────────────────────────────────────────────────────────────

/**
 * Parses raw RSS/XML into IngestFeedData.
 *
 * Returns null when the document does not look like a podcast RSS feed
 * (no <channel> or no <title>).
 */
function parseFeed(xml: string, fallbackGuid: string | null): IngestFeedData | null {
  // Extract <channel> content; everything outside it is ignored.
  const chanMatch = /<channel[\s>]([\s\S]*?)<\/channel>/i.exec(xml);
  const channelXml = chanMatch ? chanMatch[1]! : xml;

  const title = clean(tag(channelXml, "title"));
  if (!title) return null;

  // podcast:guid preferred; fall back to itunes:owner + feed URL hash
  const feedGuidRaw =
    clean(tag(channelXml, "podcast:guid")) ??
    clean(tag(channelXml, "atom:id")) ??
    fallbackGuid;
  if (!feedGuidRaw) return null;

  const itunesTypeRaw = clean(
    tag(channelXml, "itunes:type") ?? tag(channelXml, "itunesType"),
  );

  const mediumRaw = (() => {
    const m = /<podcast:medium[^>]*>([\s\S]*?)<\/podcast:medium>/i.exec(channelXml);
    return m ? m[1]!.trim() : undefined;
  })();

  const explicitStr = clean(tag(channelXml, "itunes:explicit"))?.toLowerCase();
  const feedExplicit =
    explicitStr === "yes" || explicitStr === "true" ? true : false;

  const pubDateRaw =
    clean(tag(channelXml, "pubDate")) ??
    clean(tag(channelXml, "lastBuildDate"));

  const imageUrl =
    clean(attr(channelXml, "itunes:image", "href")) ??
    clean(tag(channelXml, "url")); // <image><url>...</url></image>

  const ownerName = clean(tag(channelXml, "itunes:name"));

  const tracks: IngestTrackData[] = extractItems(channelXml)
    .map((itemXml) => parseItem(itemXml, feedExplicit))
    .filter((t): t is IngestTrackData => t !== null);

  return {
    feed_guid:   feedGuidRaw,
    title,
    description: clean(tag(channelXml, "itunes:summary") ?? tag(channelXml, "description")),
    image_url:   imageUrl,
    language:    clean(tag(channelXml, "language")),
    explicit:    feedExplicit,
    itunes_type: itunesTypeRaw,
    raw_medium:  mediumRaw,
    author_name: clean(tag(channelXml, "itunes:author")),
    owner_name:  ownerName,
    pub_date:    parseDate(pubDateRaw),
    tracks,
  };
}

// ── SHA-256 helper ────────────────────────────────────────────────────────────

async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Fetches the live RSS feed for `candidate`, builds an IngestFeedRequest, and
 * POSTs it to `ingestUrl`.
 *
 * On any fetch or parse error a synthetic rejected IngestResponse is returned
 * so the caller can count the error without crashing the run.
 */
export async function crawlAndIngest(
  candidate: CandidateRow,
  ingestUrl: string,
  crawlToken: string,
): Promise<IngestResponse> {
  const sourceUrl = candidate.url;
  let rawBody: ArrayBuffer;
  let httpStatus: number;
  let canonicalUrl = sourceUrl;

  // ── Fetch ──────────────────────────────────────────────────────────────────
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const resp = await fetch(sourceUrl, {
      signal: controller.signal,
      headers: { "User-Agent": "stophammer-importer/0.1 (podcast music index)" },
      redirect: "follow",
    });
    clearTimeout(timer);

    httpStatus = resp.status;
    canonicalUrl = resp.url || sourceUrl;
    rawBody = await resp.arrayBuffer();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return syntheticError(`fetch_error: ${msg}`);
  }

  // ── Hash ───────────────────────────────────────────────────────────────────
  const contentHash = await sha256Hex(rawBody);

  // ── Parse ──────────────────────────────────────────────────────────────────
  let feedData: IngestFeedData | undefined;
  if (httpStatus >= 200 && httpStatus < 300) {
    try {
      const xml = new TextDecoder("utf-8", { fatal: false }).decode(rawBody);
      feedData = parseFeed(xml, candidate.podcastGuid) ?? undefined;
    } catch {
      // Parse failure — send without feed_data so stophammer can record it.
      feedData = undefined;
    }
  }

  // ── Build request ──────────────────────────────────────────────────────────
  const request: IngestFeedRequest = {
    canonical_url: canonicalUrl,
    source_url:    sourceUrl,
    crawl_token:   crawlToken,
    http_status:   httpStatus,
    content_hash:  contentHash,
    feed_data:     feedData,
  };

  // ── POST to stophammer ─────────────────────────────────────────────────────
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    const resp = await fetch(ingestUrl, {
      method:  "POST",
      signal:  controller.signal,
      headers: { "Content-Type": "application/json" },
      body:    JSON.stringify(request),
    });
    clearTimeout(timer);

    return (await resp.json()) as IngestResponse;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return syntheticError(`ingest_post_error: ${msg}`);
  }
}

function syntheticError(reason: string): IngestResponse {
  return {
    accepted:       false,
    reason,
    events_emitted: [],
    no_change:      false,
    warnings:       [],
  };
}
