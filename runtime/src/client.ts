// Dredge browser search client.
//
// Part of the standalone Dredge library: a headless, framework-free client that
// owns the search Web Worker (SQLite/FTS5 over OPFS) and exposes a small async
// API. Bundled to `dredge-client.js` and consumed by any static site.
//
// This module is type-only with respect to the worker — it never imports the
// worker or SQLite code, so the client bundle stays tiny and the heavy WASM is
// loaded lazily inside the worker the first time `init()`/`search()` runs.

import type {
  DredgeSearchRequest,
  DredgeSearchResponse,
  DredgeSuggestKind,
  DredgeSuggestRequest,
  DredgeSuggestResponse,
} from "./search";
import type { DredgeDeliveryPreference } from "./protocol";

export type { DredgeDeliveryPreference } from "./protocol";
export { normalize, stemVariant, tokenize } from "./tokenize";
export type { DredgeToken } from "./tokenize";

export type {
  DredgeFilters,
  DredgeFilterValue,
  DredgeRange,
  DredgeHit,
  DredgeJsonValue,
  DredgeResolvedTerm,
  DredgeCorrection,
  DredgeFacetBucket,
  DredgeSearchRequest,
  DredgeSearchResponse,
  DredgeSuggestKind,
  DredgeSuggestRequest,
  DredgeSuggestion,
  DredgeSuggestResponse,
} from "./search";

const DEFAULT_WORKER_URL = "/search/dredge-worker.js";
const DEFAULT_MANIFEST_URL = "/search/search-manifest.json";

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

export interface DredgeError {
  code: string;
  message: string;
  details?: unknown;
}

type WorkerResponse =
  | { type: "status"; status: DredgeStatus; detail?: string }
  | { type: "ready"; id: number }
  | { type: "searchResult"; id: number; response: DredgeSearchResponse }
  | { type: "suggestResult"; id: number; response: DredgeSuggestResponse }
  | { type: "cachedResult"; id: number; cached: boolean }
  | { type: "error"; id?: number; error: DredgeError };

export class DredgeClientError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(error: DredgeError) {
    super(error.message);
    this.name = "DredgeClientError";
    this.code = error.code;
    this.details = error.details;
  }
}

export interface DredgeClientOptions {
  /**
   * URL of the bundled Dredge worker script. Defaults to /search/dredge-worker.js.
   * The worker loads its WASM from beside itself, so serving the compiled
   * directory under any base path needs only this and `manifestUrl`.
   */
  workerUrl?: string | URL;
  /** URL of the search manifest JSON, relative to the page. Defaults to /search/search-manifest.json */
  manifestUrl?: string;
  /** Force re-download/import of the database even if cached in OPFS. */
  reset?: boolean;
  /**
   * How to deliver the index. "auto" (the default) takes lazy delivery wherever
   * the deployment ships it; "full" and "lazy" require that mode and otherwise
   * fail `init()` with `DELIVERY_UNAVAILABLE`.
   */
  delivery?: DredgeDeliveryPreference;
  /** Override worker construction (useful for tests / custom bundlers). */
  workerFactory?: (url: string | URL) => Worker;
}

type Pending =
  | { kind: "init"; resolve: () => void; reject: (error: DredgeClientError) => void }
  | {
      kind: "search";
      resolve: (response: DredgeSearchResponse) => void;
      reject: (error: DredgeClientError) => void;
    }
  | {
      kind: "suggest";
      suggestKind: DredgeSuggestKind;
      resolve: (response: DredgeSuggestResponse) => void;
      reject: (error: DredgeClientError) => void;
    }
  | { kind: "cached"; resolve: (cached: boolean) => void; reject: (error: DredgeClientError) => void };

// The worker resolves URLs against its own location, so a page-relative
// manifest URL is made absolute before it crosses over.
function pageUrl(url: string): string {
  return typeof location === "undefined" ? url : new URL(url, location.href).toString();
}

/**
 * Headless Dredge search client.
 *
 * Lifecycle: the first `search()` (or an explicit `init()`) boots the worker,
 * which downloads + decompresses the database into OPFS and opens it. Repeat
 * visits reuse the OPFS copy. Searches are debounced by recency: when a newer
 * search is issued, older in-flight searches reject with a `STALE_RESPONSE`
 * error so callers can safely ignore superseded queries. Completions form a
 * second, independent lane with the same rule.
 */
export class DredgeSearchClient {
  private readonly workerUrl: string | URL;
  private readonly manifestUrl: string;
  private readonly reset: boolean;
  private readonly delivery: DredgeDeliveryPreference;
  private readonly workerFactory?: (url: string | URL) => Worker;
  private worker: Worker | undefined;
  private statusValue: DredgeStatus = "idle";
  private initPromise: Promise<void> | undefined;
  private nextId = 1;
  private latestSearchId = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly statusListeners = new Set<(status: DredgeStatus) => void>();

  constructor(options: DredgeClientOptions = {}) {
    this.workerUrl = options.workerUrl ?? DEFAULT_WORKER_URL;
    this.manifestUrl = pageUrl(options.manifestUrl ?? DEFAULT_MANIFEST_URL);
    this.reset = options.reset ?? false;
    this.delivery = options.delivery ?? "auto";
    this.workerFactory = options.workerFactory;
  }

  get status(): DredgeStatus {
    return this.statusValue;
  }

  /** Subscribe to status changes. Returns an unsubscribe function. */
  onStatus(listener: (status: DredgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    listener(this.statusValue);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /** Boot the worker and open the database. Safe to call repeatedly. */
  init(): Promise<void> {
    if (this.statusValue === "ready") {
      return Promise.resolve();
    }
    if (this.initPromise) {
      return this.initPromise;
    }
    const worker = this.ensureWorker();
    const id = this.nextId++;
    this.setStatus("checking_support");
    this.initPromise = new Promise<void>((resolve, reject) => {
      this.pending.set(id, { kind: "init", resolve, reject });
      worker.postMessage({
        type: "init",
        id,
        manifestUrl: this.manifestUrl,
        reset: this.reset,
        delivery: this.delivery,
      });
    }).finally(() => {
      this.initPromise = undefined;
    });
    return this.initPromise;
  }

  /** Execute a search. Boots the worker on first use. */
  async search(request: DredgeSearchRequest = {}): Promise<DredgeSearchResponse> {
    await this.init();
    const worker = this.ensureWorker();
    const id = this.nextId++;
    this.rejectSuperseded("search", id);
    this.latestSearchId = id;
    return new Promise<DredgeSearchResponse>((resolve, reject) => {
      this.pending.set(id, { kind: "search", resolve, reject });
      worker.postMessage({ type: "search", id, request });
    });
  }

  /**
   * Ask the index for corrections or completions of a term.
   *
   * Completions are superseded by recency within their own lane, as searches
   * are: a newer completion rejects any older pending one with
   * `STALE_RESPONSE`, so a dropdown never answers a prefix the reader has
   * moved past. Corrections are never superseded — not by a search, not by a
   * completion, not by another correction — because a correction for an
   * earlier word must outlive the keystrokes that follow it. The completion
   * lane and the search lane never supersede each other.
   */
  async suggest(request: DredgeSuggestRequest): Promise<DredgeSuggestResponse> {
    await this.init();
    const worker = this.ensureWorker();
    const id = this.nextId++;
    if (request.kind === "completion") {
      this.rejectSuperseded("completion", id);
    }
    return new Promise<DredgeSuggestResponse>((resolve, reject) => {
      this.pending.set(id, { kind: "suggest", suggestKind: request.kind, resolve, reject });
      worker.postMessage({ type: "suggest", id, request });
    });
  }

  /**
   * Whether a usable database is already in OPFS (or open in another tab), so
   * that searching would not download it. Downloads nothing itself.
   */
  isCached(): Promise<boolean> {
    if (this.statusValue === "ready") {
      return Promise.resolve(true);
    }
    const worker = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<boolean>((resolve, reject) => {
      this.pending.set(id, { kind: "cached", resolve, reject });
      worker.postMessage({
        type: "isCached",
        id,
        manifestUrl: this.manifestUrl,
        delivery: this.delivery,
      });
    });
  }

  /** Tear down the worker and reject all pending work. */
  destroy(): void {
    if (this.worker) {
      try {
        this.worker.postMessage({ type: "destroy", id: this.nextId++ });
      } catch {
        // ignore
      }
      this.worker.terminate();
      this.worker = undefined;
    }
    this.rejectAll({ code: "WORKER_TERMINATED", message: "Dredge worker was terminated." });
    this.initPromise = undefined;
    this.latestSearchId = 0;
    this.setStatus("idle");
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }
    const worker = this.workerFactory
      ? this.workerFactory(this.workerUrl)
      : new Worker(this.workerUrl, { type: "module" });
    worker.addEventListener("message", this.handleMessage);
    worker.addEventListener("error", this.handleWorkerError);
    this.worker = worker;
    return worker;
  }

  private readonly handleMessage = (event: MessageEvent<WorkerResponse>): void => {
    const message = event.data;
    if (message.type === "status") {
      this.setStatus(message.status);
      return;
    }
    if (message.type === "ready") {
      this.setStatus("ready");
      const pending = this.pending.get(message.id);
      if (pending?.kind === "init") {
        this.pending.delete(message.id);
        pending.resolve();
      }
      return;
    }
    if (message.type === "searchResult") {
      const pending = this.pending.get(message.id);
      if (pending?.kind === "search") {
        this.pending.delete(message.id);
        pending.resolve(message.response);
      }
      return;
    }
    if (message.type === "suggestResult") {
      const pending = this.pending.get(message.id);
      if (pending?.kind === "suggest") {
        this.pending.delete(message.id);
        pending.resolve(message.response);
      }
      return;
    }
    if (message.type === "cachedResult") {
      const pending = this.pending.get(message.id);
      if (pending?.kind === "cached") {
        this.pending.delete(message.id);
        pending.resolve(message.cached);
      }
      return;
    }
    if (message.type === "error") {
      const error = new DredgeClientError(message.error);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        pending.reject(error);
        if (pending.kind === "init") {
          this.fail(message.error);
        }
        return;
      }
      this.fail(message.error);
    }
  };

  private readonly handleWorkerError = (): void => {
    this.fail({ code: "WORKER_ERROR", message: "Dredge worker failed." });
  };

  /** Reject every pending request in one lane older than `newestId`. */
  private rejectSuperseded(lane: "search" | "completion", newestId: number): void {
    for (const [id, pending] of this.pending) {
      const inLane =
        lane === "search"
          ? pending.kind === "search"
          : pending.kind === "suggest" && pending.suggestKind === "completion";
      if (inLane && id < newestId) {
        this.pending.delete(id);
        pending.reject(
          new DredgeClientError({
            code: "STALE_RESPONSE",
            message: "A newer Dredge request superseded this request.",
          }),
        );
      }
    }
  }

  private rejectAll(error: DredgeError): void {
    const clientError = new DredgeClientError(error);
    for (const pending of this.pending.values()) {
      pending.reject(clientError);
    }
    this.pending.clear();
  }

  private fail(error: DredgeError): void {
    this.rejectAll(error);
    this.initPromise = undefined;
    this.setStatus("failed");
  }

  private setStatus(status: DredgeStatus): void {
    this.statusValue = status;
    for (const listener of this.statusListeners) {
      listener(status);
    }
  }
}
