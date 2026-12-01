import type { Exec } from "./db";
import { WorkerError } from "./db";
import type {
  DredgeSearchRequest,
  DredgeSuggestRequest,
  ExpandedTerm,
  SchemaInfo,
} from "./search";
import {
  collectQueryExpansionTerms,
  collectSuggestExpansionTerms,
  prefixUpperBound,
  suggest,
} from "./search";

// The index vocabulary in SQLite's byte order of TEXT, which is code point order.
export interface VocabStore {
  terms: string[];
  dfs: Uint32Array;
  // Positions in `terms` of every term held by two or more documents.
  df2Indices: Uint32Array;
  // Split vocabularies only: the fuzzy buckets already merged into `terms`.
  loadedFuzzyPrefixes?: Set<string>;
}

// Fuzzy bucket prefix -> [byte offset in the Pack Artifact, byte length].
export type FuzzyBucketIndex = Record<string, [number, number]>;

export interface LazyPack {
  segid: number;
  max_pg: number;
  blocks_per_chunk: number;
  // Chunk byte offsets within the FTS section, one more than the chunk count.
  chunkOffsets: number[];
  packUrl: string;
  ftsPackOffset: number;
  fuzzyBucketIndex?: FuzzyBucketIndex;
}

export interface LazyHydratorOptions {
  exec: () => Exec;
  schema: SchemaInfo;
  vocab: VocabStore;
  pack: LazyPack;
  fetch: typeof fetch;
  decompress: (compressed: Uint8Array) => Uint8Array | Promise<Uint8Array>;
}

export interface LazyHydrator {
  readonly hydratedChunks: ReadonlySet<number>;
  prefetchForQuery(request: DredgeSearchRequest): Promise<void>;
  prefetchForSuggest(request: DredgeSuggestRequest): Promise<void>;
}

// A span of vocabulary a lookup read; an absent bound is open.
export interface VocabSpan {
  from?: string;
  fromInclusive: boolean;
  to?: string;
  toInclusive: boolean;
}

const VOCAB_TABLE_RE = /\btemp\.dredge_vocab\b/;
const VOCAB_CREATE_RE = /^\s*CREATE VIRTUAL TABLE (?:IF NOT EXISTS )?temp\.dredge_vocab\b/i;
const VOCAB_SELECT_RE =
  /^\s*SELECT (.+?) FROM temp\.dredge_vocab(?: WHERE (.+?))?(?: ORDER BY (.+?))?(?: LIMIT (\?|\d+))?\s*$/is;
const PREDICATE_RE =
  /^(?:term (=|>=|>|<=|<) \?|doc (>=) \?|substr\(term, 1, \?\) = \?|length\(term\) BETWEEN \? AND \?)(?: AND |$)/i;

const SEGID_SHIFT = 37n;
const FTS_MAIN_PREFIX = 0x30;
const OFFSETS_UINT64 = 1;
// Bridging one missing chunk costs less than another request, and the bridged
// chunk is hydrated too.
const MAX_COALESCE_GAP = 1;

const utf8 = new TextEncoder();

// UTF-16 order puts U+E000–U+FFFF after the surrogates; code point order does not.
function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a.charCodeAt(index);
    const y = b.charCodeAt(index);
    if (x !== y) {
      return x >= 0xd800 && y >= 0xd800 ? surrogatesLast(x) - surrogatesLast(y) : x - y;
    }
  }
  return a.length - b.length;
}

function surrogatesLast(unit: number): number {
  return unit >= 0xe000 ? unit - 0x800 : unit + 0x2000;
}

function codePointLength(value: string): number {
  let length = value.length;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      length -= 1;
    }
  }
  return length;
}

function codePointPrefix(value: string, count: number): string {
  let index = 0;
  for (let seen = 0; seen < count && index < value.length; seen += 1) {
    const unit = value.charCodeAt(index);
    index += unit >= 0xd800 && unit <= 0xdbff ? 2 : 1;
  }
  return value.slice(0, index);
}

// First index whose term is >= `value` (or > it, when `strict`).
function lowerBound(terms: string[], value: string, strict = false): number {
  let low = 0;
  let high = terms.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const order = compareCodePoints(terms[middle], value);
    if (order < 0 || (strict && order === 0)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

// --- Decoding ------------------------------------------------------------------

function readVarint(bytes: Uint8Array, cursor: { at: number }): number {
  let value = 0;
  let scale = 1;
  for (;;) {
    const byte = bytes[cursor.at];
    cursor.at += 1;
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) {
      return value;
    }
    scale *= 128;
  }
}

function decodeFrontCoded(bytes: Uint8Array): { terms: string[]; dfs: Uint32Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  const terms = new Array<string>(count);
  const dfs = new Uint32Array(count);
  const decoder = new TextDecoder();
  const cursor = { at: 4 };
  let previous = new Uint8Array(0);
  for (let index = 0; index < count; index += 1) {
    const prefix = readVarint(bytes, cursor);
    const suffix = readVarint(bytes, cursor);
    const term = new Uint8Array(prefix + suffix);
    term.set(previous.subarray(0, prefix));
    term.set(bytes.subarray(cursor.at, cursor.at + suffix), prefix);
    cursor.at += suffix;
    terms[index] = decoder.decode(term);
    dfs[index] = readVarint(bytes, cursor);
    previous = term;
  }
  return { terms, dfs };
}

function df2IndicesOf(dfs: Uint32Array): Uint32Array {
  const indices: number[] = [];
  dfs.forEach((df, index) => {
    if (df >= 2) {
      indices.push(index);
    }
  });
  return Uint32Array.from(indices);
}

export function decodeVocabulary(bytes: Uint8Array, mode: "full" | "split"): VocabStore {
  const { terms, dfs } = decodeFrontCoded(bytes);
  return {
    terms,
    dfs,
    df2Indices: df2IndicesOf(dfs),
    ...(mode === "split" ? { loadedFuzzyPrefixes: new Set<string>() } : {}),
  };
}

// Merge decompressed fuzzy buckets, keyed by prefix, into the store in order.
export function mergeFuzzyBuckets(vocab: VocabStore, buckets: Map<string, Uint8Array>): void {
  const loaded = (vocab.loadedFuzzyPrefixes ??= new Set());
  const added: Array<[string, number]> = [];
  for (const [prefix, bytes] of buckets) {
    if (loaded.has(prefix)) {
      continue;
    }
    const { terms, dfs } = decodeFrontCoded(bytes);
    terms.forEach((term, index) => added.push([term, dfs[index]]));
    loaded.add(prefix);
  }
  if (added.length === 0) {
    return;
  }
  added.sort((a, b) => compareCodePoints(a[0], b[0]));
  const total = vocab.terms.length + added.length;
  const terms = new Array<string>(total);
  const dfs = new Uint32Array(total);
  let old = 0;
  let next = 0;
  for (let index = 0; index < total; index += 1) {
    if (
      next < added.length &&
      (old >= vocab.terms.length || compareCodePoints(added[next][0], vocab.terms[old]) < 0)
    ) {
      [terms[index], dfs[index]] = added[next];
      next += 1;
    } else {
      terms[index] = vocab.terms[old];
      dfs[index] = vocab.dfs[old];
      old += 1;
    }
  }
  vocab.terms = terms;
  vocab.dfs = dfs;
  vocab.df2Indices = df2IndicesOf(dfs);
}

export function decodeChunkOffsets(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = bytes[0] === OFFSETS_UINT64 ? 8 : 4;
  const offsets: number[] = [];
  for (let at = 1; at + width <= bytes.byteLength; at += width) {
    offsets.push(width === 8 ? Number(view.getBigUint64(at, true)) : view.getUint32(at, true));
  }
  return offsets;
}

export function decodeFuzzyBucketIndex(bytes: Uint8Array): FuzzyBucketIndex {
  return JSON.parse(new TextDecoder().decode(bytes)) as FuzzyBucketIndex;
}

function decodeChunk(payload: Uint8Array): Array<{ pgno: number; block: Uint8Array }> {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const count = view.getUint16(0, true);
  const blocks: Array<{ pgno: number; block: Uint8Array }> = [];
  let at = 2;
  for (let index = 0; index < count; index += 1) {
    const pgno = view.getUint32(at, true);
    const length = view.getUint32(at + 4, true);
    at += 8;
    blocks.push({ pgno, block: payload.subarray(at, at + length) });
    at += length;
  }
  return blocks;
}

// --- Vocabulary queries --------------------------------------------------------

type Predicate =
  | { kind: "term"; op: "=" | ">=" | ">" | "<=" | "<" }
  | { kind: "doc" }
  | { kind: "substr" }
  | { kind: "length" };

interface VocabQuery {
  columns: Array<"1" | "term" | "doc">;
  predicates: Predicate[];
  order: Array<{ column: "term" | "doc"; descending: boolean }>;
  limit: "bind" | number | null;
}

const parsedQueries = new Map<string, VocabQuery>();

function unsupported(sql: string): never {
  throw new Error(`Unsupported vocabulary query: ${sql}`);
}

function parseVocabQuery(sql: string): VocabQuery {
  const cached = parsedQueries.get(sql);
  if (cached) {
    return cached;
  }
  const match = VOCAB_SELECT_RE.exec(sql) ?? unsupported(sql);
  const [, select, where, orderBy, limit] = match;
  const columns = select.split(",").map((column) => {
    const name = column.trim().toLowerCase();
    return name === "1" || name === "term" || name === "doc" ? name : unsupported(sql);
  });
  const predicates: Predicate[] = [];
  let rest = where ?? "";
  while (rest.length > 0) {
    const predicate = PREDICATE_RE.exec(rest) ?? unsupported(sql);
    if (predicate[1]) {
      predicates.push({ kind: "term", op: predicate[1] as "=" | ">=" | ">" | "<=" | "<" });
    } else if (predicate[2]) {
      predicates.push({ kind: "doc" });
    } else {
      predicates.push({ kind: predicate[0].startsWith("substr") ? "substr" : "length" });
    }
    rest = rest.slice(predicate[0].length);
  }
  const order = (orderBy ?? "")
    .split(",")
    .filter((term) => term.trim().length > 0)
    .map((term) => {
      const [column, direction = "ASC"] = term.trim().split(/\s+/);
      return column === "term" || column === "doc"
        ? { column: column as "term" | "doc", descending: direction.toUpperCase() === "DESC" }
        : unsupported(sql);
    });
  const query: VocabQuery = {
    columns,
    predicates,
    order,
    limit: limit === undefined ? null : limit === "?" ? "bind" : Number(limit),
  };
  parsedQueries.set(sql, query);
  return query;
}

// Answer `query` from the store exactly as fts5vocab would, reporting the span it
// read when terms of document frequency 1 not yet loaded could change the answer.
function runVocabQuery(
  vocab: VocabStore,
  query: VocabQuery,
  bind: unknown[],
  onSpan?: (span: VocabSpan) => void,
): unknown[][] {
  const { terms, dfs } = vocab;
  const span: VocabSpan = { fromInclusive: true, toInclusive: false };
  let from = 0;
  let to = terms.length;
  let minDoc = -Infinity;
  let startsWith: { count: number; value: string } | null = null;
  let lengths: [number, number] | null = null;
  let at = 0;
  for (const predicate of query.predicates) {
    if (predicate.kind === "term") {
      const value = String(bind[at++]);
      if (predicate.op === "=" || predicate.op === ">=" || predicate.op === ">") {
        from = Math.max(from, lowerBound(terms, value, predicate.op === ">"));
        span.from = value;
        span.fromInclusive = predicate.op !== ">";
      }
      if (predicate.op === "=" || predicate.op === "<=" || predicate.op === "<") {
        to = Math.min(to, lowerBound(terms, value, predicate.op !== "<"));
        span.to = value;
        span.toInclusive = predicate.op !== "<";
      }
    } else if (predicate.kind === "doc") {
      minDoc = Number(bind[at++]);
    } else if (predicate.kind === "substr") {
      const count = Number(bind[at++]);
      startsWith = { count, value: String(bind[at++]) };
    } else {
      lengths = [Number(bind[at++]), Number(bind[at++])];
    }
  }
  const rawLimit = query.limit === "bind" ? Number(bind[at]) : query.limit;
  const limit = rawLimit === null || rawLimit < 0 ? Infinity : rawLimit;

  const matched: number[] = [];
  const consider = (index: number): boolean => {
    const term = terms[index];
    if (dfs[index] < minDoc) {
      return true;
    }
    if (startsWith && codePointPrefix(term, startsWith.count) !== startsWith.value) {
      return true;
    }
    if (lengths) {
      const length = codePointLength(term);
      if (length < lengths[0] || length > lengths[1]) {
        return true;
      }
    }
    matched.push(index);
    return query.order.length > 0 || matched.length < limit;
  };
  const df2Only = from === 0 && to === terms.length && minDoc >= 2;
  const end = df2Only ? vocab.df2Indices.length : to;
  for (let position = df2Only ? 0 : from; position < end; position += 1) {
    if (!consider(df2Only ? vocab.df2Indices[position] : position)) {
      break;
    }
  }

  // Matches are gathered in term order, so a stable sort keeps it as the tiebreak.
  matched.sort((a, b) => {
    for (const { column, descending } of query.order) {
      const difference = column === "doc" ? dfs[a] - dfs[b] : compareCodePoints(terms[a], terms[b]);
      if (difference !== 0) {
        return descending ? -difference : difference;
      }
    }
    return 0;
  });
  const page = matched.slice(0, limit);

  if (onSpan && minDoc < 2 && !answerIsSettled(query, page.map((index) => dfs[index]), limit)) {
    onSpan(span);
  }
  return page.map((index) =>
    query.columns.map((column) => (column === "1" ? 1 : column === "term" ? terms[index] : dfs[index])),
  );
}

// Whether terms held by one document, added to the store, could not change this
// answer: a constant row already found, or a full page ranked by `doc DESC`
// whose last row outranks every such term.
function answerIsSettled(query: VocabQuery, pageDfs: number[], limit: number): boolean {
  if (pageDfs.length < limit) {
    return false;
  }
  if (query.columns.every((column) => column === "1")) {
    return true;
  }
  return (
    query.order[0]?.column === "doc" &&
    query.order[0].descending &&
    pageDfs[pageDfs.length - 1] > 1
  );
}

export function wrapExecWithVocab(
  baseExec: Exec,
  vocab: VocabStore,
  onSpan?: (span: VocabSpan) => void,
): Exec {
  return (sql, bind = []) => {
    if (!VOCAB_TABLE_RE.test(sql)) {
      return baseExec(sql, bind);
    }
    if (VOCAB_CREATE_RE.test(sql)) {
      return [];
    }
    return runVocabQuery(vocab, parseVocabQuery(sql), bind, onSpan);
  };
}

// --- Range fetching -----------------------------------------------------------

async function cancel(response: Response, controller: AbortController): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The stream may already be errored by the abort; nothing more to release.
  }
  controller.abort();
}

async function fetchRange(
  fetchImpl: typeof fetch,
  url: string,
  start: number,
  end: number,
): Promise<Uint8Array> {
  const controller = new AbortController();
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { Range: `bytes=${start}-${end}` },
      // Chromium's HTTP cache serializes concurrent requests for one URL, which
      // would turn a parallel wave into sequential round trips.
      cache: "no-store",
      signal: controller.signal,
    });
  } catch (error) {
    throw new WorkerError({
      code: "RANGE_FETCH_FAILED",
      message:
        `Range request for ${url} failed before a response arrived — a network error, ` +
        `or a CORS policy that rejects cross-origin Range requests: ${(error as Error).message}`,
    });
  }
  if (response.status === 200) {
    await cancel(response, controller);
    throw new WorkerError({
      code: "RANGE_NOT_SUPPORTED",
      message:
        `${url} answered a Range request with the whole file (HTTP 200). Lazy delivery ` +
        "needs a host that serves HTTP Range requests (Accept-Ranges: bytes, 206 Partial Content).",
    });
  }
  if (response.status !== 206) {
    await cancel(response, controller);
    throw new WorkerError({
      code: "RANGE_FETCH_FAILED",
      message: `Range request for ${url} returned HTTP ${response.status}.`,
    });
  }
  const contentRange = response.headers.get("Content-Range");
  if (contentRange !== null && !contentRange.startsWith(`bytes ${start}-${end}/`)) {
    await cancel(response, controller);
    throw new WorkerError({
      code: "RANGE_NOT_SUPPORTED",
      message: `${url} answered bytes=${start}-${end} with Content-Range "${contentRange}".`,
    });
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    throw new WorkerError({
      code: "RANGE_FETCH_FAILED",
      message: `Range response from ${url} failed mid-body: ${(error as Error).message}`,
    });
  }
  if (bytes.byteLength !== end - start + 1) {
    throw new WorkerError({
      code: "RANGE_FETCH_FAILED",
      message: `Range response from ${url} carried ${bytes.byteLength} bytes; expected ${end - start + 1}.`,
    });
  }
  return bytes;
}

// --- Hydration ----------------------------------------------------------------

function idxKey(term: string): Uint8Array {
  const encoded = utf8.encode(term);
  const key = new Uint8Array(encoded.byteLength + 1);
  key[0] = FTS_MAIN_PREFIX;
  key.set(encoded, 1);
  return key;
}

// Runs of chunk ids, bridging gaps of up to MAX_COALESCE_GAP chunks.
function coalesce(sorted: number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const id of sorted) {
    const last = runs[runs.length - 1];
    if (last && id - last[1] <= MAX_COALESCE_GAP + 1) {
      last[1] = id;
    } else {
      runs.push([id, id]);
    }
  }
  return runs;
}

export function createLazyHydrator(options: LazyHydratorOptions): LazyHydrator {
  const { schema, vocab, pack } = options;
  const offsets = pack.chunkOffsets;
  const hydratedChunks = new Set<number>(
    options.exec()("SELECT chunk_id FROM dredge_hydrated_chunks").map((row) => Number(row[0])),
  );
  const pendingChunks = new Map<number, Promise<void>>();
  const pendingBuckets = new Map<string, Promise<void>>();
  const bucketIndex = pack.fuzzyBucketIndex ?? {};
  const bucketPrefixes = Object.keys(bucketIndex).sort(compareCodePoints);

  // Run `plan` until it read no span an unloaded fuzzy bucket could change,
  // loading each missing bucket in one wave between passes.
  async function withCompleteVocabulary<T>(plan: (exec: Exec) => T): Promise<T> {
    for (;;) {
      const missing = new Set<string>();
      const onSpan =
        bucketPrefixes.length > 0
          ? (span: VocabSpan) => {
              for (const prefix of bucketPrefixes) {
                if (!vocab.loadedFuzzyPrefixes?.has(prefix) && bucketMayHold(prefix, span)) {
                  missing.add(prefix);
                }
              }
            }
          : undefined;
      const result = plan(wrapExecWithVocab(options.exec(), vocab, onSpan));
      if (missing.size === 0) {
        return result;
      }
      await loadBuckets([...missing]);
    }
  }

  async function loadBuckets(prefixes: string[]): Promise<void> {
    const waits = new Set<Promise<void>>();
    const wanted: string[] = [];
    for (const prefix of prefixes) {
      const pending = pendingBuckets.get(prefix);
      if (pending) {
        waits.add(pending);
      } else {
        wanted.push(prefix);
      }
    }
    if (wanted.length > 0) {
      const wave = fetchBuckets(wanted);
      waits.add(track(pendingBuckets, wanted, wave));
    }
    await Promise.all(waits);
  }

  async function fetchBuckets(prefixes: string[]): Promise<void> {
    const ordered = prefixes
      .map((prefix) => ({ prefix, start: bucketIndex[prefix][0], length: bucketIndex[prefix][1] }))
      .sort((a, b) => a.start - b.start);
    const runs: Array<typeof ordered> = [];
    for (const bucket of ordered) {
      const run = runs[runs.length - 1];
      const last = run?.[run.length - 1];
      if (last && last.start + last.length === bucket.start) {
        run.push(bucket);
      } else {
        runs.push([bucket]);
      }
    }
    const decoded = await Promise.all(
      runs.map(async (run) => {
        const start = run[0].start;
        const last = run[run.length - 1];
        const bytes = await fetchRange(options.fetch, pack.packUrl, start, last.start + last.length - 1);
        return Promise.all(
          run.map(
            async ({ prefix, start: at, length }) =>
              [prefix, await options.decompress(bytes.subarray(at - start, at - start + length))] as const,
          ),
        );
      }),
    );
    mergeFuzzyBuckets(vocab, new Map(decoded.flat()));
  }

  function termChunkIds(exec: Exec, { term, prefix }: ExpandedTerm): [number, number] {
    const floor = exec(
      "SELECT pgno FROM documents_fts_idx WHERE segid = ? AND term <= ? ORDER BY term DESC LIMIT 1",
      [pack.segid, idxKey(term)],
    );
    const ceiling = exec(
      "SELECT pgno FROM documents_fts_idx WHERE segid = ? AND term > ? ORDER BY term LIMIT 1",
      [pack.segid, idxKey(prefix ? prefixUpperBound(term) : term)],
    );
    // The idx pgno column packs a dlidx flag into its low bit.
    const first = floor.length > 0 ? Number(floor[0][0]) >> 1 : 1;
    const last = ceiling.length > 0 ? Number(ceiling[0][0]) >> 1 : pack.max_pg;
    return [
      Math.floor((first - 1) / pack.blocks_per_chunk),
      Math.floor((last - 1) / pack.blocks_per_chunk),
    ];
  }

  async function hydrateTerms(terms: ExpandedTerm[]): Promise<void> {
    if (terms.length === 0 || pack.max_pg === 0) {
      return;
    }
    const exec = options.exec();
    const needed = new Set<number>();
    for (const term of terms) {
      const [first, last] = termChunkIds(exec, term);
      for (let id = first; id <= last; id += 1) {
        needed.add(id);
      }
    }
    const waits = new Set<Promise<void>>();
    const missing: number[] = [];
    for (const id of [...needed].sort((a, b) => a - b)) {
      if (hydratedChunks.has(id)) {
        continue;
      }
      const pending = pendingChunks.get(id);
      if (pending) {
        waits.add(pending);
      } else {
        missing.push(id);
      }
    }
    if (missing.length > 0) {
      waits.add(track(pendingChunks, missing, fetchChunks(missing)));
    }
    await Promise.all(waits);
  }

  async function fetchChunks(missing: number[]): Promise<void> {
    const fetched = await Promise.all(
      coalesce(missing).map(async ([first, last]) => {
        const base = offsets[first];
        const bytes = await fetchRange(
          options.fetch,
          pack.packUrl,
          pack.ftsPackOffset + base,
          pack.ftsPackOffset + offsets[last + 1] - 1,
        );
        const chunks: Array<{ id: number; blocks: ReturnType<typeof decodeChunk> }> = [];
        for (let id = first; id <= last; id += 1) {
          if (!hydratedChunks.has(id)) {
            const payload = await options.decompress(
              bytes.subarray(offsets[id] - base, offsets[id + 1] - base),
            );
            chunks.push({ id, blocks: decodeChunk(payload) });
          }
        }
        return chunks;
      }),
    );
    const chunks = fetched.flat();
    const exec = options.exec();
    const segid = BigInt(pack.segid) << SEGID_SHIFT;
    exec("BEGIN");
    try {
      for (const { id, blocks } of chunks) {
        for (const { pgno, block } of blocks) {
          exec("INSERT OR IGNORE INTO documents_fts_data (id, block) VALUES (?, ?)", [
            segid | BigInt(pgno),
            block,
          ]);
        }
        exec("INSERT OR IGNORE INTO dredge_hydrated_chunks (chunk_id) VALUES (?)", [id]);
      }
      exec("COMMIT");
    } catch (error) {
      try {
        exec("ROLLBACK");
      } catch {
        // SQLite already rolled the transaction back.
      }
      throw error;
    }
    for (const { id } of chunks) {
      hydratedChunks.add(id);
    }
  }

  return {
    hydratedChunks,
    async prefetchForQuery(request) {
      await hydrateTerms(
        await withCompleteVocabulary((exec) => collectQueryExpansionTerms(exec, schema, request)),
      );
    },
    async prefetchForSuggest(request) {
      const terms = await withCompleteVocabulary((exec) => {
        if (bucketPrefixes.length > 0) {
          // Completions rank terms held by one document too, and a blank
          // Suggestion Context falls back to plain candidates, which expansion
          // never reads.
          suggest(exec, { ...request, context: undefined });
        }
        return collectSuggestExpansionTerms(exec, schema, request);
      });
      await hydrateTerms(terms);
    },
  };
}

// Whether the bucket of terms beginning with `prefix` overlaps `span`.
function bucketMayHold(prefix: string, span: VocabSpan): boolean {
  if (span.to !== undefined) {
    const order = compareCodePoints(prefix, span.to);
    if (order > 0 || (order === 0 && !span.toInclusive)) {
      return false;
    }
  }
  return span.from === undefined || compareCodePoints(prefixUpperBound(prefix), span.from) > 0;
}

// Register `wave` as the pending load of each key until it settles.
function track<K>(pending: Map<K, Promise<void>>, keys: K[], wave: Promise<void>): Promise<void> {
  for (const key of keys) {
    pending.set(key, wave);
  }
  return wave.finally(() => {
    for (const key of keys) {
      if (pending.get(key) === wave) {
        pending.delete(key);
      }
    }
  });
}
