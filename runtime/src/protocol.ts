// Shared message protocol + types for the Dredge Milestone 4 validation harness.
// This intentionally mirrors the generated client protocol shape but adds
// benchmark-specific messages used only by the harness.

export type DredgeDeliveryPreference = "auto" | "full" | "lazy";
export type DredgeResolvedDelivery = "full" | "lazy";

export interface LazyManifestSection {
  pack_format_version: number;
  brain_file: string;
  // Of the uncompressed Boot Brain; the other hashes are of the files as served.
  brain_sha256: string;
  brain_bytes: number;
  brain_compressed_bytes: number;
  brain_compression: string;
  vocab_file: string;
  vocab_sha256: string;
  vocab_mode: "full" | "split";
  pack_file: string;
  pack_bytes: number;
  offsets_file: string;
  offsets_sha256: string;
  fts: {
    segid: number;
    max_pg: number;
    blocks_per_chunk: number;
    chunk_count: number;
    pack_offset: number;
    pack_length: number;
  };
  fuzzy_buckets?: {
    index_file: string;
    index_sha256: string;
    pack_offset: number;
    pack_length: number;
  };
  store_chunks?: {
    rows_per_chunk: number;
    chunk_count: number;
    columns: string[];
    offsets_file: string;
    pack_offset: number;
    pack_length: number;
  };
}

// Version 1 ships only the full database; version 2 ships the lazy artifacts,
// and the full database too when `delivery` is "hybrid".
export interface DredgeManifest {
  manifest_version: number;
  delivery?: "lazy" | "hybrid";
  db_schema_version: number;
  db_file?: string | null;
  db_sha256?: string | null;
  db_bytes?: number | null;
  db_compressed_bytes?: number | null;
  db_compression?: string | null;
  lazy?: LazyManifestSection;
  sqlite_page_size: number;
  page_count: number;
  config_hash: string;
  runtime_min_version: string;
}

export type DredgeStatus =
  | "idle"
  | "checking_support"
  | "fetching_manifest"
  | "checking_storage"
  | "downloading_db"
  | "decompressing_db"
  | "writing_opfs"
  | "opening_db"
  | "ready"
  | "failed";

export type DredgeErrorCode =
  | "UNSUPPORTED_OPFS"
  | "UNSUPPORTED_SYNC_ACCESS"
  | "MANIFEST_FETCH_FAILED"
  | "RUNTIME_VERSION_MISMATCH"
  | "SCHEMA_VERSION_MISMATCH"
  | "DB_DOWNLOAD_FAILED"
  | "DB_DECOMPRESS_FAILED"
  | "DB_SIZE_MISMATCH"
  | "DB_STORAGE_CORRUPT"
  | "QUOTA_EXCEEDED"
  | "SQLITE_OPEN_FAILED"
  | "SQLITE_BUSY_LOCKED"
  | "QUERY_FAILED"
  | "FILTER_INVALID"
  | "QUERY_INVALID"
  | "RANGE_NOT_SUPPORTED"
  | "RANGE_FETCH_FAILED"
  | "DELIVERY_UNAVAILABLE";

export interface DredgeError {
  code: DredgeErrorCode | string;
  message: string;
  details?: unknown;
}

export interface BootTimings {
  fromCache: boolean;
  manifestMs: number;
  downloadMs: number;
  decompressMs: number;
  // Time spent writing the database to OPFS. On a cold visit this write is now
  // deferred to the background (after `ready`), so this records the background
  // write and is populated only once it completes; it is 0 while — or if — no
  // OPFS write runs (warm visit, memory-only backend, quota-short device).
  writeOpfsMs: number;
  openMs: number;
  // Time to `ready`: the point search can serve. On a cold visit this now ends
  // at the in-memory open and excludes the deferred OPFS write (writeOpfsMs),
  // which no longer sits on the path to the first search.
  totalMs: number;
  compressedBytes: number;
  decompressedBytes: number;
}

export interface QueryTiming {
  label: string;
  sql: string;
  runs: number;
  rows: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  minMs: number;
  maxMs: number;
}

export interface BenchmarkReport {
  boot: BootTimings;
  queries: QueryTiming[];
  userAgent: string;
}

export type WorkerRequest =
  | { type: "init"; id: number; manifestUrl: string; reset?: boolean }
  | { type: "benchmark"; id: number; runsPerQuery?: number }
  | { type: "destroy"; id: number };

export type WorkerResponse =
  | { type: "status"; status: DredgeStatus; detail?: string }
  | { type: "ready"; id: number; boot: BootTimings }
  | { type: "benchmarkResult"; id: number; report: BenchmarkReport }
  | { type: "error"; id?: number; error: DredgeError };
