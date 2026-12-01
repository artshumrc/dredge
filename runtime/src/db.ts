/// <reference lib="webworker" />

import { decodeChunkOffsets, decodeFuzzyBucketIndex, decodeVocabulary } from "./lazy";
import type { LazyPack, VocabStore } from "./lazy";
import type {
  BootTimings,
  DredgeDeliveryPreference,
  DredgeError,
  DredgeManifest,
  DredgeResolvedDelivery,
  DredgeStatus,
  LazyManifestSection,
} from "./protocol";

const MANIFEST_VERSION = 1;
const LAZY_MANIFEST_VERSION = 2;
const PACK_FORMAT_VERSION = 1;
const DB_SCHEMA_VERSION = 4;

export type StatusFn = (status: DredgeStatus, detail?: string) => void;

// The SAH pool utility installed into a sqlite3 module. Boot logic uses only
// this surface, which the fake pool in tests mirrors.
export interface PoolLike {
  getFileNames(): string[];
  importDb(path: string, bytes: Uint8Array): void;
  unlink(path: string): void;
  OpfsSAHPoolDb: new (path: string) => unknown;
}

// A subset of the DOM `StorageEstimate` — just what the quota preflight reads.
export interface StorageEstimateLike {
  quota?: number;
  usage?: number;
}

// The injectable boot environment: everything boot orchestration needs from the
// outside world (network, sqlite WASM module, OPFS persistence). The worker
// entry point (`search-worker.ts`) constructs the real implementation; Node
// tests pass fakes. Boot logic never touches global fetch, the sqlite WASM
// initializer or the OPFS pool installer directly — it all arrives here.
export interface BootEnv {
  fetch: typeof fetch;
  // Initialize the sqlite3 WASM module.
  initSqlite(): Promise<any>;
  // Install the OPFS SAH pool VFS. Resolves to the pool utility when persistent
  // storage is available, or `undefined` to select the in-memory backend. A
  // rejection is treated as an install failure (memory fallback, with a status
  // detail), matching today's behavior.
  installPool(sqlite3: unknown): Promise<PoolLike | undefined>;
  // Estimate available persistent storage (browser: navigator.storage.estimate).
  // Used only for the OPFS quota preflight. Optional: when absent, or when it
  // resolves without a numeric `quota`, the preflight is skipped and the OPFS
  // import proceeds as before.
  estimateStorage?(): Promise<StorageEstimateLike | undefined>;
  // Whether a usable copy of the database is already at `path` in OPFS, or held
  // open by another tab leading `coordinationKey`, decided without installing the
  // pool. Optional: absent, nothing is ever reported cached.
  hasPersisted?(path: string, coordinationKey: string): Promise<boolean>;
}

export class WorkerError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(error: DredgeError) {
    super(error.message);
    this.code = error.code;
    this.details = error.details;
  }
}

export function toDredgeError(error: unknown): DredgeError {
  if (error instanceof WorkerError) {
    return { code: error.code, message: error.message, details: error.details };
  }
  if (
    error instanceof Error &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return { code: (error as { code: string }).code, message: error.message };
  }
  if (error instanceof Error) {
    return { code: "QUERY_FAILED", message: error.message };
  }
  return { code: "QUERY_FAILED", message: String(error) };
}

export type Exec = (sql: string, bind?: unknown[]) => unknown[][];

interface OpenDatabase {
  db: unknown;
  manifest: DredgeManifest;
  path: string;
  exec: Exec;
}

// Storage backend chosen at boot. "opfs" uses the SAH pool VFS for persistence;
// "memory" deserializes the database into WASM memory and is used as a fallback
// when the SAH pool is unavailable — most commonly because another tab in the
// same origin already holds the pool's exclusive access handles
// (NoModificationAllowedError), or when the environment lacks OPFS sync access.
type StorageBackend = "opfs" | "memory";

let sqlite3: any;
let poolUtil: any;
let opened: OpenDatabase | undefined;
let backend: StorageBackend = "opfs";

// Monotonic boot counter. Each boot() call takes the next value; the deferred
// background persist captures the value it was started under and refuses to
// import or swap once a newer boot (a reset re-boot) has superseded it, so a
// stale database is never written to OPFS or swapped into a live session.
let bootGeneration = 0;

// The single seam for dropping session-scoped query caches (match table,
// aggregates, whole responses). The worker registers its search session's
// clearer here; close/reset and — in a later ticket — a database swap call
// clearSessionCaches() so no cache ever spans a database change. Absent (or in
// non-worker callers) it is a no-op.
let sessionCacheClearer: (() => void) | undefined;

// Finalizer for the active connection's prepared-statement cache (installed by
// installDatabase alongside the exec that owns the cache). Cached statements are
// WASM handles scoped to the open connection, so clearSessionCaches() finalizes
// them on the same triggers as the query caches — close/reset, and ticket 04's
// connection swap — after the session clearer has run its last exec (dropping
// the match temp table), so nothing is finalized out from under an in-flight
// clear. The exec closure rebuilds the cache lazily, so finalizing on a still-
// open connection simply drops the cache and costs one re-prepare per shape.
let statementCacheFinalizer: (() => void) | undefined;

// The seam for dropping only the connection-scoped caches — the match temp table
// and prepared statements — while keeping data caches that describe the database
// itself (the browse facet-totals map). Ticket 04's memory→OPFS swap registers a
// connection-only clearer here; it changes the connection, not the database, so
// the browse map survives. Absent (or in non-worker callers) it is a no-op.
let connectionCacheClearer: (() => void) | undefined;

export function setSessionCacheClearer(clear: (() => void) | undefined): void {
  sessionCacheClearer = clear;
}

export function setConnectionCacheClearer(clear: (() => void) | undefined): void {
  connectionCacheClearer = clear;
}

export function clearSessionCaches(): void {
  sessionCacheClearer?.();
  statementCacheFinalizer?.();
}

// Clear only the connection-scoped caches without touching the data caches
// (browse facet totals). Used by the background persist's memory→OPFS swap,
// which replaces the connection but keeps the same database, so the corpus-
// constant browse totals stay valid. The session clearer runs first (dropping
// the match temp table on the still-open connection) before the statement
// finalizer reclaims that connection's prepared statements.
export function clearConnectionCaches(): void {
  connectionCacheClearer?.();
  statementCacheFinalizer?.();
}

// Test-only: clear the cached sqlite module, pool, backend and open handle so a
// fresh boot can be driven with a new injected environment. Production never
// calls this — a worker boots once (reset re-boots reuse the cached module).
export function resetBootStateForTests(): void {
  sqlite3 = undefined;
  poolUtil = undefined;
  opened = undefined;
  backend = "opfs";
  bootGeneration = 0;
  sessionCacheClearer = undefined;
  connectionCacheClearer = undefined;
  statementCacheFinalizer = undefined;
}

async function ensureSqlite(env: BootEnv, status: StatusFn): Promise<void> {
  if (sqlite3) {
    return;
  }
  try {
    sqlite3 = await env.initSqlite();
  } catch (error) {
    throw new WorkerError({
      code: "SQLITE_OPEN_FAILED",
      message: `Failed to initialize SQLite WASM: ${(error as Error).message}`,
    });
  }

  // Prefer the persistent OPFS SAH pool VFS. `installPool` resolves to
  // `undefined` when persistence is unsupported (silent memory fallback) and
  // rejects when installation itself fails — most commonly because another tab
  // already holds the pool's exclusive access handles — in which case we fall
  // back to an in-memory database with a status detail instead of failing boot.
  try {
    poolUtil = await env.installPool(sqlite3);
    backend = poolUtil ? "opfs" : "memory";
  } catch (error) {
    poolUtil = undefined;
    backend = "memory";
    status(
      "checking_support",
      `OPFS persistence unavailable (${(error as Error).message}); using in-memory database for this tab.`,
    );
  }
}

async function fetchManifest(env: BootEnv, manifestUrl: string): Promise<DredgeManifest> {
  let response: Response;
  try {
    response = await env.fetch(manifestUrl, { cache: "no-cache" });
  } catch (error) {
    throw new WorkerError({
      code: "MANIFEST_FETCH_FAILED",
      message: `Failed to fetch manifest: ${(error as Error).message}`,
    });
  }
  if (!response.ok) {
    throw new WorkerError({
      code: "MANIFEST_FETCH_FAILED",
      message: `Manifest request returned HTTP ${response.status}`,
    });
  }
  try {
    return (await response.json()) as DredgeManifest;
  } catch (error) {
    throw new WorkerError({
      code: "MANIFEST_FETCH_FAILED",
      message: `Manifest is not valid JSON: ${(error as Error).message}`,
    });
  }
}

function unsupportedManifest(message: string): WorkerError {
  return new WorkerError({ code: "SCHEMA_VERSION_MISMATCH", message });
}

function hasFields(record: unknown, keys: string[], type: "string" | "number"): boolean {
  return (
    typeof record === "object" &&
    record !== null &&
    keys.every((key) => typeof (record as Record<string, unknown>)[key] === type)
  );
}

function hasFullDatabase(manifest: DredgeManifest): boolean {
  return (
    hasFields(manifest, ["db_file", "db_sha256"], "string") &&
    hasFields(manifest, ["db_bytes", "db_compressed_bytes"], "number")
  );
}

function isCompleteLazySection(lazy: LazyManifestSection): boolean {
  const strings = [
    "brain_file",
    "brain_sha256",
    "vocab_file",
    "vocab_sha256",
    "pack_file",
    "offsets_file",
    "offsets_sha256",
  ];
  return (
    hasFields(lazy, strings, "string") &&
    hasFields(lazy, ["brain_bytes", "brain_compressed_bytes"], "number") &&
    hasFields(lazy.fts, ["segid", "max_pg", "blocks_per_chunk", "pack_offset"], "number") &&
    (lazy.vocab_mode === "full" ||
      (lazy.vocab_mode === "split" &&
        hasFields(lazy.fuzzy_buckets, ["index_file", "index_sha256"], "string")))
  );
}

export function validateManifest(manifest: DredgeManifest): void {
  const version = manifest.manifest_version;
  if (version !== MANIFEST_VERSION && version !== LAZY_MANIFEST_VERSION) {
    throw unsupportedManifest(
      `Manifest version ${version} is not supported; expected ${MANIFEST_VERSION} or ${LAZY_MANIFEST_VERSION}.`,
    );
  }
  if (manifest.db_schema_version !== DB_SCHEMA_VERSION) {
    throw unsupportedManifest(
      `Database schema version ${manifest.db_schema_version} is not supported; expected ${DB_SCHEMA_VERSION}.`,
    );
  }
  if (version === MANIFEST_VERSION) {
    if (!hasFullDatabase(manifest)) {
      throw unsupportedManifest("Manifest version 1 does not describe a full database.");
    }
    return;
  }
  if (manifest.delivery !== "lazy" && manifest.delivery !== "hybrid") {
    throw unsupportedManifest(
      `Manifest delivery ${JSON.stringify(manifest.delivery)} is not supported; expected "lazy" or "hybrid".`,
    );
  }
  const lazy = manifest.lazy;
  if (lazy?.pack_format_version !== PACK_FORMAT_VERSION) {
    throw unsupportedManifest(
      `Pack format version ${lazy?.pack_format_version} is not supported; expected ${PACK_FORMAT_VERSION}.`,
    );
  }
  if (!isCompleteLazySection(lazy)) {
    throw unsupportedManifest("Manifest lazy section is incomplete.");
  }
  if (manifest.delivery === "hybrid" && !hasFullDatabase(manifest)) {
    throw unsupportedManifest('A "hybrid" manifest does not describe a full database.');
  }
}

// The delivery mode a session boots: what the deployment ships, narrowed by
// the client's preference. "auto" takes lazy delivery wherever it is shipped.
export function resolveDeliveryMode(
  manifest: DredgeManifest,
  preference: DredgeDeliveryPreference = "auto",
): DredgeResolvedDelivery {
  const shipped =
    manifest.manifest_version === MANIFEST_VERSION ? "full" : (manifest.delivery ?? "lazy");
  if (shipped === "hybrid") {
    return preference === "full" ? "full" : "lazy";
  }
  if (preference !== "auto" && preference !== shipped) {
    throw new WorkerError({
      code: "DELIVERY_UNAVAILABLE",
      message: `This deployment ships only "${shipped}" delivery; "${preference}" was requested.`,
    });
  }
  return shipped;
}

// Namespaces the leadership lock and relay channel. Full and lazy sessions of a
// "hybrid" deployment hold different databases, so they never coordinate.
export function coordinationKey(manifest: DredgeManifest, mode: DredgeResolvedDelivery): string {
  return mode === "lazy" ? `lazy:${manifest.lazy!.brain_sha256}` : manifest.db_sha256!;
}

// Fetch and validate the manifest without booting a database. Multi-tab leader
// election needs the manifest's sha256 (to namespace the leadership lock and
// relay channel per deployment) before deciding whether this tab boots the
// database or follows another tab — followers never call boot(), so they load
// the manifest through here instead.
export async function loadValidatedManifest(
  env: BootEnv,
  manifestUrl: string,
): Promise<DredgeManifest> {
  const manifest = await fetchManifest(env, manifestUrl);
  validateManifest(manifest);
  return manifest;
}

// Whether booting would open a cached database rather than download one. Never
// downloads the database or installs the pool, so it is safe to ask before
// deciding to search at all. A manifest that cannot be fetched or opened by this
// Runtime answers false.
export async function isDatabaseCached(
  env: BootEnv,
  manifestUrl: string,
  delivery: DredgeDeliveryPreference = "auto",
): Promise<boolean> {
  let manifest: DredgeManifest;
  let mode: DredgeResolvedDelivery;
  try {
    manifest = await loadValidatedManifest(env, manifestUrl);
    mode = resolveDeliveryMode(manifest, delivery);
  } catch {
    return false;
  }
  const path = dbPathFor(manifest, mode);
  if (opened?.path === path) {
    return true;
  }
  return (await env.hasPersisted?.(path, coordinationKey(manifest, mode))) ?? false;
}

function dbPathFor(manifest: DredgeManifest, mode: DredgeResolvedDelivery): string {
  // Namespace the stored database by its content hash so a new database never
  // collides with a stale one.
  return mode === "lazy"
    ? `/dredge/lazy-${manifest.lazy!.brain_sha256}.db`
    : `/dredge/${manifest.db_sha256}.db`;
}

function poolHasFile(path: string): boolean {
  try {
    const names: string[] = poolUtil.getFileNames();
    return names.includes(path);
  } catch {
    return false;
  }
}

// Base URL that relative `db_file` entries resolve against. In a browser worker
// this is the worker's own location; in Node (tests) there is no `self`, so the
// already-absolute manifest URL serves as its own base.
function resolveManifestBase(manifestUrl: string): string {
  if (typeof self !== "undefined" && self.location) {
    return new URL(manifestUrl, self.location.href).toString();
  }
  return manifestUrl;
}

async function downloadCompressed(
  env: BootEnv,
  fileName: string,
  baseUrl: string,
): Promise<Uint8Array> {
  const url = new URL(fileName, baseUrl).toString();
  let response: Response;
  try {
    response = await env.fetch(url, { cache: "force-cache" });
  } catch (error) {
    throw new WorkerError({
      code: "DB_DOWNLOAD_FAILED",
      message: `Failed to download ${fileName}: ${(error as Error).message}`,
    });
  }
  if (!response.ok) {
    throw new WorkerError({
      code: "DB_DOWNLOAD_FAILED",
      message: `Request for ${fileName} returned HTTP ${response.status}`,
    });
  }
  const buffer = await response.arrayBuffer();
  return new Uint8Array(buffer);
}

async function decompress(compressed: Uint8Array, expectedBytes: number): Promise<Uint8Array> {
  // Buffered, whole-buffer decode. brotli-dec-wasm does expose a chunked stream
  // decoder (`DecompressStream`/`BrotliDecStream`), but overlapping it with the
  // download is not adopted here: it is incompatible with the host-decoded fast
  // path below (which recognizes already-decoded content by comparing the whole
  // received length to the expected length, unknowable mid-stream) and with the
  // one-shot hash over the assembled raw bytes. Deferring the OPFS persist is the
  // larger cold-boot win and is what this epic ships; streaming decode is left
  // out by decision, not by API limitation.
  //
  // If the host transparently decoded Content-Encoding: br, the bytes will
  // already match the expected length and we skip the in-worker decode.
  if (compressed.byteLength === expectedBytes) {
    return compressed;
  }
  let decompressed: Uint8Array;
  try {
    decompressed = await brotliDecode(compressed);
  } catch (error) {
    throw new WorkerError({
      code: "DB_DECOMPRESS_FAILED",
      message: `Brotli decompression failed: ${(error as Error).message}`,
    });
  }
  if (decompressed.byteLength !== expectedBytes) {
    throw new WorkerError({
      code: "DB_SIZE_MISMATCH",
      message: `Decompressed database is ${decompressed.byteLength} bytes; manifest expects ${expectedBytes}.`,
    });
  }
  return decompressed;
}

let brotliDecompress: Promise<(compressed: Uint8Array) => Uint8Array> | undefined;

export async function brotliDecode(compressed: Uint8Array): Promise<Uint8Array> {
  // Decode-only brotli build (~200 KB vs brotli-wasm's ~1.1 MB encoder+decoder).
  // The worker only ever decompresses, so the import stays lazy. We import the
  // `/web` (wasm-pack) entry and its named `decompress` rather than awaiting the
  // package's default promise-to-namespace: awaiting a module namespace breaks
  // under Node test runners that expose namespaces as thenables. `default()`
  // instantiates the wasm (fetched relative to the bundled asset in the
  // browser) but caches only a finished instance, so concurrent decodes share
  // one pending initialization.
  brotliDecompress ??= import("brotli-dec-wasm/web")
    .then(async (brotli) => {
      await brotli.default();
      return brotli.decompress;
    })
    .catch((error) => {
      brotliDecompress = undefined;
      throw error;
    });
  return (await brotliDecompress)(compressed);
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // The DOM BufferSource type is backed by ArrayBuffer specifically; our bytes
  // are a Uint8Array<ArrayBufferLike>, which is safe to hash directly.
  return toHex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

// Verify that raw (already-decompressed) database bytes hash to the sha256 the
// manifest recorded, before anything is persisted to OPFS or opened. A
// truncated or corrupted download must never be stored and served.
export async function verifyDatabaseHash(
  bytes: Uint8Array,
  expectedSha256: string,
  what = "database",
): Promise<void> {
  const actual = await sha256Hex(bytes);
  if (actual !== expectedSha256) {
    throw new WorkerError({
      code: "DB_STORAGE_CORRUPT",
      message: `Downloaded ${what} failed integrity check: sha256 ${actual} does not match manifest ${expectedSha256}.`,
    });
  }
}

// Keeps both copies of a "hybrid" deployment, so a session that fell back from
// lazy to full delivery reopens either warm on its next visit.
function cleanupStaleDatabases(manifest: DredgeManifest): void {
  const keep = [
    ...(manifest.db_sha256 ? [dbPathFor(manifest, "full")] : []),
    ...(manifest.lazy ? [dbPathFor(manifest, "lazy")] : []),
  ];
  try {
    const names: string[] = poolUtil.getFileNames();
    for (const name of names) {
      if (name.startsWith("/dredge/") && !keep.includes(name)) {
        try {
          poolUtil.unlink(name);
        } catch {
          // Best-effort cleanup; ignore failures.
        }
      }
    }
  } catch {
    // Ignore — cleanup is non-critical.
  }
}

function applyReadOnlyPragmas(db: any): void {
  // Read-only workload tuning: a large page cache avoids re-reading pages
  // through the (relatively expensive) OPFS sync-access-handle path during
  // large FTS doclist scans, and temp tables/sorts stay in memory.
  db.exec("PRAGMA cache_size = -131072"); // 128 MB, enough to hold the whole DB
  db.exec("PRAGMA temp_store = MEMORY");
  // PRAGMA query_only is intentionally NOT set: single-pass query execution
  // builds a per-request TEMP TABLE holding the FTS match, and lazy delivery
  // hydrates FTS5 leaf blocks into the Boot Brain itself.
}

function openDatabaseHandle(path: string): unknown {
  try {
    // OpfsSAHPoolDb opens a database file that lives inside the SAH pool.
    const db = new poolUtil.OpfsSAHPoolDb(path);
    applyReadOnlyPragmas(db);
    return db;
  } catch (error) {
    throw new WorkerError({
      code: "SQLITE_OPEN_FAILED",
      message: `Failed to open database: ${(error as Error).message}`,
    });
  }
}

function openInMemoryDatabase(bytes: Uint8Array): unknown {
  try {
    // Load the downloaded database bytes straight into WASM memory. This works
    // regardless of how many tabs are open because it never touches OPFS.
    const db = new sqlite3.oo1.DB();
    const pointer = sqlite3.wasm.allocFromTypedArray(bytes);
    const rc = sqlite3.capi.sqlite3_deserialize(
      db.pointer,
      "main",
      pointer,
      bytes.byteLength,
      bytes.byteLength,
      // Resizeable so lazy hydration can grow the Boot Brain in memory.
      sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE,
    );
    db.checkRc(rc);
    applyReadOnlyPragmas(db);
    return db;
  } catch (error) {
    throw new WorkerError({
      code: "SQLITE_OPEN_FAILED",
      message: `Failed to open in-memory database: ${(error as Error).message}`,
    });
  }
}

// Bound on the per-connection prepared-statement cache. After ticket 01's match-
// table reuse the distinct SQL shapes per session are few (the match CREATE
// recurs only on a match change; count/hits/facet SQL recur per shape), so this
// cap is not approached in practice — it only guarantees a pathological session
// cannot accumulate unbounded WASM statement handles.
const STATEMENT_CACHE_SIZE = 64;

export interface CachedExec {
  exec: Exec;
  // Finalize every cached statement and empty the cache. Statements are WASM
  // handles scoped to the connection `db`; clearSessionCaches() invokes this so
  // none outlives its connection (close/reset, and ticket 04's swap).
  finalize: () => void;
}

// The worker's exec layer. Instead of re-parsing SQL on every call through
// db.exec(), it prepares each distinct SQL string once and thereafter binds →
// steps → collects array rows → resets (clearing bindings) the cached statement.
// Row semantics are identical to db.exec({ rowMode: "array" }): step()/get([])
// read the same sqlite3_column_* values with the same type mapping (TEXT→string,
// INTEGER→number, REAL→number, NULL→null, BLOB→Uint8Array), and a statement
// returning no rows yields []. An SQL error never poisons the cache — the
// offending statement is finalized and dropped, so the next call re-prepares.
export function makeExec(db: any): CachedExec {
  // Insertion-ordered so the oldest entry is the eviction victim.
  const cache = new Map<string, any>();

  const finalizeStatement = (stmt: any): void => {
    try {
      stmt.finalize();
    } catch {
      // Already finalized, or the connection is gone — nothing to reclaim.
    }
  };

  const acquire = (sql: string): any => {
    const cached = cache.get(sql);
    if (cached !== undefined) {
      // Refresh recency so a hot statement is never the eviction victim.
      cache.delete(sql);
      cache.set(sql, cached);
      return cached;
    }
    const stmt = db.prepare(sql);
    cache.set(sql, stmt);
    if (cache.size > STATEMENT_CACHE_SIZE) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest !== undefined && oldest !== sql) {
        const victim = cache.get(oldest);
        cache.delete(oldest);
        finalizeStatement(victim);
      }
    }
    return stmt;
  };

  const exec: Exec = (sql: string, bind: unknown[] = []) => {
    const stmt = acquire(sql);
    try {
      if (bind.length > 0) {
        stmt.bind(bind);
      }
      const rows: unknown[][] = [];
      while (stmt.step()) {
        rows.push(stmt.get([]) as unknown[]);
      }
      return rows;
    } catch (error) {
      // A failed statement is left in an undefined state; finalize and drop it so
      // it never poisons a later call, which re-prepares cleanly.
      cache.delete(sql);
      finalizeStatement(stmt);
      throw error;
    } finally {
      // reset(true) rewinds the statement for reuse and clears its bindings so no
      // value leaks into the next use. A statement dropped on error above is no
      // longer cached and must not be touched.
      if (cache.has(sql)) {
        try {
          stmt.reset(true);
        } catch {
          // A reset failure surfaces on the next use, which re-prepares.
        }
      }
    }
  };

  const finalize = (): void => {
    for (const stmt of cache.values()) {
      finalizeStatement(stmt);
    }
    cache.clear();
  };

  return { exec, finalize };
}

export function closeDatabase(): void {
  // Clear caches before closing so the session can drop its match table on the
  // still-open connection; the caches must never outlive the database.
  clearSessionCaches();
  if (opened) {
    try {
      (opened.db as any).close();
    } catch {
      // ignore
    }
    opened = undefined;
  }
}

export function getExec(): Exec {
  if (!opened) {
    throw new WorkerError({ code: "QUERY_FAILED", message: "Database is not open." });
  }
  return opened.exec;
}

export function getManifest(): DredgeManifest | undefined {
  return opened?.manifest;
}

// Install a freshly opened handle as the active database. No prior handle is
// closed — a worker boots the database exactly once per session.
function installDatabase(db: unknown, manifest: DredgeManifest, path: string): void {
  const { exec, finalize } = makeExec(db);
  statementCacheFinalizer = finalize;
  opened = { db, manifest, path, exec };
}

// OPFS quota preflight. Returns true when it is safe to persist the database to
// OPFS. When the environment cannot estimate storage, we optimistically proceed
// (returning true) exactly as before the preflight existed.
async function hasStorageHeadroom(env: BootEnv, dbBytes: number): Promise<boolean> {
  if (!env.estimateStorage) {
    return true;
  }
  let estimate: StorageEstimateLike | undefined;
  try {
    estimate = await env.estimateStorage();
  } catch {
    return true;
  }
  if (!estimate || typeof estimate.quota !== "number") {
    return true;
  }
  const usage = typeof estimate.usage === "number" ? estimate.usage : 0;
  const headroom = estimate.quota - usage;
  // Require a 10% margin over the raw database size before committing to OPFS.
  return headroom >= dbBytes * 1.1;
}

// What a lazy session needs beside the Boot Brain to hydrate it.
export interface LazyAssets {
  vocab: VocabStore;
  pack: LazyPack;
}

export interface BootSession {
  manifest: DredgeManifest;
  mode: DredgeResolvedDelivery;
  // Present in lazy mode only.
  lazy?: LazyAssets;
  // Timings for the database boot() opened.
  timings: BootTimings;
  // Whether the database was opened from the OPFS cache (a warm visit).
  fromCache: boolean;
  // Present only on a cold OPFS visit: the deferred background persist (write to
  // OPFS, then swap the live connection onto the persisted handle). It resolves
  // when persistence has settled — whether it succeeded, was skipped for lack of
  // quota, or failed and left the memory session serving — and it never rejects,
  // so callers may leave it detached (the search worker) or await it to observe
  // the completed `timings.writeOpfsMs` (the benchmark harness and tests). Absent
  // on warm visits and memory-only backends, which never persist in background.
  persistence?: Promise<void>;
}

async function fetchVerified(
  env: BootEnv,
  fileName: string,
  baseUrl: string,
  sha256: string,
): Promise<Uint8Array> {
  const received = await downloadCompressed(env, fileName, baseUrl);
  // A host that decodes Content-Encoding: br hands over the raw payload, which
  // `sha256` covers. These files are too small to tell apart by length.
  if ((await sha256Hex(received)) === sha256) {
    return received;
  }
  let raw: Uint8Array;
  try {
    raw = await brotliDecode(received);
  } catch (error) {
    throw new WorkerError({
      code: "DB_DECOMPRESS_FAILED",
      message: `Brotli decompression of ${fileName} failed: ${(error as Error).message}`,
    });
  }
  await verifyDatabaseHash(raw, sha256, fileName);
  return raw;
}

async function loadLazyAssets(
  env: BootEnv,
  lazy: LazyManifestSection,
  baseUrl: string,
): Promise<LazyAssets> {
  const buckets = lazy.vocab_mode === "split" ? lazy.fuzzy_buckets : undefined;
  const [vocab, offsets, bucketIndex] = await Promise.all([
    fetchVerified(env, lazy.vocab_file, baseUrl, lazy.vocab_sha256),
    fetchVerified(env, lazy.offsets_file, baseUrl, lazy.offsets_sha256),
    buckets && fetchVerified(env, buckets.index_file, baseUrl, buckets.index_sha256),
  ]);
  return {
    vocab: decodeVocabulary(vocab, lazy.vocab_mode),
    pack: {
      segid: lazy.fts.segid,
      max_pg: lazy.fts.max_pg,
      blocks_per_chunk: lazy.fts.blocks_per_chunk,
      chunkOffsets: decodeChunkOffsets(offsets),
      packUrl: new URL(lazy.pack_file, baseUrl).toString(),
      ftsPackOffset: lazy.fts.pack_offset,
      ...(bucketIndex ? { fuzzyBucketIndex: decodeFuzzyBucketIndex(bucketIndex) } : {}),
    },
  };
}

// Deferred OPFS persistence for a cold visit. Runs after `ready` so time-to-
// ready never waits on the OPFS write. On a successful write it swaps the live
// connection from the in-memory copy onto the persisted OPFS handle so steady-
// state memory returns to the OPFS-backed level. Every failure path — quota
// preflight short, importDb error, or a swap that cannot reopen the handle —
// leaves the working in-memory session untouched and emits only a status
// detail: a persistence problem never fails a serving session. A newer boot
// (reset) or a teardown (close/destroy) supersedes an in-flight persist via the
// boot generation and the live `opened` handle, so no stale database is ever
// imported or swapped in.
async function persistInBackground(
  generation: number,
  env: BootEnv,
  status: StatusFn,
  dbPath: string,
  snapshot: () => Uint8Array,
  dbBytes: number,
  manifest: DredgeManifest,
  timings: BootTimings,
): Promise<void> {
  if (generation !== bootGeneration || !opened) {
    return;
  }
  if (!(await hasStorageHeadroom(env, dbBytes))) {
    status(
      "checking_storage",
      "insufficient storage quota to persist the database; keeping it in memory for this session.",
    );
    return;
  }
  // Re-check after the (async) preflight: a reset re-boot or a teardown may have
  // superseded this persist while it awaited the storage estimate.
  if (generation !== bootGeneration || !opened) {
    return;
  }
  // From here the work is synchronous. Worker message handling and search
  // execution are synchronous, so the import and the subsequent swap cannot
  // interleave with an in-flight search.
  status("writing_opfs");
  const writeStart = performance.now();
  try {
    poolUtil.importDb(dbPath, snapshot());
  } catch (error) {
    status(
      "checking_storage",
      `failed to persist the database to OPFS (${(error as Error).message}); keeping it in memory for this session.`,
    );
    return;
  }
  cleanupStaleDatabases(manifest);
  timings.writeOpfsMs = performance.now() - writeStart;
  if (generation === bootGeneration) {
    swapToOpfs(dbPath, manifest);
  }
}

// Swap the live connection from the in-memory database onto the persisted OPFS
// handle. Opens the new handle FIRST so a failure to open leaves the working
// in-memory connection untouched; only once the OPFS handle is in hand does it
// clear the connection-scoped caches (match table + prepared statements) on the
// old connection, install the new handle, and close the old one. The browse
// facet-totals map is data about the same database, so `clearConnectionCaches`
// deliberately keeps it. Called only from the synchronous tail of the background
// persist, so it never races a search.
function swapToOpfs(dbPath: string, manifest: DredgeManifest): void {
  if (!opened) {
    return;
  }
  let opfsDb: unknown;
  try {
    opfsDb = openDatabaseHandle(dbPath);
  } catch {
    // The persisted copy would not open; keep serving from memory. The OPFS file
    // remains for the next visit, which takes the warm path.
    return;
  }
  const previous = opened.db;
  clearConnectionCaches();
  installDatabase(opfsDb, manifest, dbPath);
  try {
    (previous as any).close();
  } catch {
    // Best effort — the in-memory handle is being discarded regardless.
  }
}

export async function boot(
  manifestUrl: string,
  reset: boolean,
  status: StatusFn,
  env: BootEnv,
  delivery: DredgeDeliveryPreference = "auto",
): Promise<BootSession> {
  status("checking_support");
  await ensureSqlite(env, status);

  // Claim a boot generation up front so any background persist still in flight
  // from a previous boot is superseded and cannot import or swap over this one.
  const generation = ++bootGeneration;

  const t0 = performance.now();
  status("fetching_manifest");
  const manifest = await fetchManifest(env, manifestUrl);
  validateManifest(manifest);
  const mode = resolveDeliveryMode(manifest, delivery);
  const manifestDone = performance.now();
  const manifestBase = resolveManifestBase(manifestUrl);

  const useOpfs = backend === "opfs";
  const dbPath = dbPathFor(manifest, mode);
  const lazy = mode === "lazy" ? manifest.lazy! : undefined;
  const source = lazy
    ? {
        file: lazy.brain_file,
        sha256: lazy.brain_sha256,
        bytes: lazy.brain_bytes,
        compressedBytes: lazy.brain_compressed_bytes,
      }
    : {
        file: manifest.db_file!,
        sha256: manifest.db_sha256!,
        bytes: manifest.db_bytes!,
        compressedBytes: manifest.db_compressed_bytes!,
      };

  if (useOpfs && reset) {
    // Force a cold boot: drop any cached database so the warm path below is
    // skipped and the database is downloaded from scratch.
    closeDatabase();
    if (poolHasFile(dbPath)) {
      try {
        poolUtil.unlink(dbPath);
      } catch {
        // ignore
      }
    }
  }

  // Warm visit: the database is already persisted in OPFS. Open it directly —
  // no download, no decompression. A Boot Brain is not re-hashed: the chunks it
  // has hydrated since make it legitimately differ from `brain_sha256`.
  if (useOpfs && !reset && poolHasFile(dbPath)) {
    status("checking_storage");
    const lazyAssets = lazy && (await loadLazyAssets(env, lazy, manifestBase));
    status("opening_db");
    const openStart = performance.now();
    closeDatabase();
    const db = openDatabaseHandle(dbPath);
    const openMs = performance.now() - openStart;
    installDatabase(db, manifest, dbPath);
    status("ready");
    return {
      manifest,
      mode,
      lazy: lazyAssets,
      timings: {
        fromCache: true,
        manifestMs: manifestDone - t0,
        downloadMs: 0,
        decompressMs: 0,
        writeOpfsMs: 0,
        openMs,
        totalMs: performance.now() - t0,
        compressedBytes: source.compressedBytes,
        decompressedBytes: source.bytes,
      },
      fromCache: true,
    };
  }

  // Cold visit: download + verify the database, open it in memory immediately so
  // search is ready before OPFS is touched, then persist to OPFS in the
  // background (and swap the live connection onto it). An integrity failure is
  // fatal — it propagates, failing boot, and gates both open and persist.
  status("downloading_db");
  const downloadStart = performance.now();
  const [compressed, lazyAssets] = await Promise.all([
    downloadCompressed(env, source.file, manifestBase),
    lazy && loadLazyAssets(env, lazy, manifestBase),
  ]);
  const downloadMs = performance.now() - downloadStart;

  status("decompressing_db");
  const decompressStart = performance.now();
  const raw = await decompress(compressed, source.bytes);
  await verifyDatabaseHash(raw, source.sha256);
  const decompressMs = performance.now() - decompressStart;

  // Open the verified bytes in memory and report ready. Time-to-ready (`totalMs`)
  // ends here; the OPFS write is deferred to the background so it never sits on
  // the critical path to the first search.
  closeDatabase();
  status("opening_db");
  const openStart = performance.now();
  const memoryDb = openInMemoryDatabase(raw);
  const openMs = performance.now() - openStart;
  installDatabase(memoryDb, manifest, dbPath);
  status("ready");

  const timings: BootTimings = {
    fromCache: false,
    manifestMs: manifestDone - t0,
    downloadMs,
    decompressMs,
    // Filled in by the background persist when (and if) it writes to OPFS.
    writeOpfsMs: 0,
    openMs,
    totalMs: performance.now() - t0,
    compressedBytes: compressed.byteLength,
    decompressedBytes: raw.byteLength,
  };

  // A Boot Brain is persisted from a snapshot of the live in-memory copy, taken
  // in the same synchronous turn as the swap. Hydration commits synchronously
  // too, so every chunk hydrated before the swap travels into OPFS with it, and
  // none can land between snapshot and swap.
  const snapshot = lazy
    ? () => sqlite3.capi.sqlite3_js_db_export(opened!.db) as Uint8Array
    : () => raw;

  // Only an OPFS-capable session persists. A memory-only backend (no pool, or a
  // failed pool install) keeps the in-memory database for the session as before,
  // with no background work and no swap.
  const persistence = useOpfs
    ? persistInBackground(generation, env, status, dbPath, snapshot, source.bytes, manifest, timings)
    : undefined;

  return { manifest, mode, lazy: lazyAssets, timings, fromCache: false, persistence };
}
