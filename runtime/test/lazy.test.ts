import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

import { afterAll, describe, expect, it } from "vitest";

import type { LazyHydrator, LazyPack, VocabStore } from "../src/lazy";
import {
  createLazyHydrator,
  decodeChunkOffsets,
  decodeFuzzyBucketIndex,
  decodeVocabulary,
  wrapExecWithVocab,
} from "../src/lazy";
import type {
  DredgeSearchRequest,
  DredgeSearchResponse,
  DredgeSuggestRequest,
  DredgeSuggestResponse,
  SearchSession,
} from "../src/search";
import { createSearchSession, introspectSchema } from "../src/search";
import { makeNodeSqliteExec } from "./node-sqlite-exec";

const lazyRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test-fixtures", "lazy");
const scratch = mkdtempSync(join(tmpdir(), "dredge-lazy-"));
let brainCount = 0;

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function brotli(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(brotliDecompressSync(bytes));
}

function readBuild(name: "full" | "lazy" | "lazy-split"): { dir: string; manifest: any } {
  const dir = join(lazyRoot, name);
  const manifestPath = join(dir, "search-manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("Lazy fixtures are missing; run `pnpm fixture` in runtime/ before `pnpm test`.");
  }
  return { dir, manifest: JSON.parse(readFileSync(manifestPath, "utf8")) };
}

interface LazyBuild {
  brain: Uint8Array;
  vocab: Uint8Array;
  vocabMode: "full" | "split";
  pack: Uint8Array;
  meta: LazyPack;
}

function loadLazyBuild(name: "lazy" | "lazy-split"): LazyBuild {
  const { dir, manifest } = readBuild(name);
  const lazy = manifest.lazy;
  const read = (file: string) => readFileSync(join(dir, file));
  return {
    brain: brotli(read(lazy.brain_file)),
    vocab: brotli(read(lazy.vocab_file)),
    vocabMode: lazy.vocab_mode,
    pack: new Uint8Array(read(lazy.pack_file)),
    meta: {
      segid: lazy.fts.segid,
      max_pg: lazy.fts.max_pg,
      blocks_per_chunk: lazy.fts.blocks_per_chunk,
      chunkOffsets: decodeChunkOffsets(brotli(read(lazy.offsets_file))),
      packUrl: `https://cdn.example/${lazy.pack_file}`,
      ftsPackOffset: lazy.fts.pack_offset,
      ...(lazy.fuzzy_buckets
        ? { fuzzyBucketIndex: decodeFuzzyBucketIndex(brotli(read(lazy.fuzzy_buckets.index_file))) }
        : {}),
    },
  };
}

function openFull(): SearchSession {
  const { dir, manifest } = readBuild("full");
  const db = new DatabaseSync(join(dir, manifest.db_file.slice(0, -".br".length)), {
    readOnly: true,
  });
  const exec = makeNodeSqliteExec(db);
  return createSearchSession(exec, introspectSchema(exec));
}

interface OpenLazy {
  db: DatabaseSync;
  path: string;
  vocab: VocabStore;
  session: SearchSession;
  hydrator: LazyHydrator;
}

// A Boot Brain on disk, fresh unless `path` names one already hydrated.
function openLazy(build: LazyBuild, fetchImpl: typeof fetch, path?: string): OpenLazy {
  const brainPath = path ?? join(scratch, `brain-${(brainCount += 1)}.db`);
  if (!path) {
    writeFileSync(brainPath, build.brain);
  }
  // node:sqlite defaults to defensive mode, which forbids writing FTS5 shadow
  // tables; sqlite-wasm leaves it off.
  const db = new DatabaseSync(brainPath, { defensive: false });
  const base = makeNodeSqliteExec(db);
  const vocab = decodeVocabulary(build.vocab, build.vocabMode);
  const exec = wrapExecWithVocab(base, vocab);
  const schema = introspectSchema(exec);
  const hydrator = createLazyHydrator({
    exec: () => base,
    schema,
    vocab,
    pack: build.meta,
    fetch: fetchImpl,
    decompress: brotli,
  });
  return { db, path: brainPath, vocab, session: createSearchSession(exec, schema), hydrator };
}

interface RangeHost {
  fetch: typeof fetch;
  requests: Array<[number, number]>;
  // Batches of requests in flight together; a new one starts when none are.
  waves: number;
}

function rangeHost(pack: Uint8Array): RangeHost {
  let inFlight = 0;
  const host: RangeHost = {
    requests: [],
    waves: 0,
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("Range") ?? "");
      if (!range) {
        throw new Error("expected a single Range header");
      }
      const [start, end] = [Number(range[1]), Number(range[2])];
      if (inFlight === 0) {
        host.waves += 1;
      }
      inFlight += 1;
      host.requests.push([start, end]);
      await new Promise((settle) => setTimeout(settle, 0));
      inFlight -= 1;
      return new Response(pack.slice(start, end + 1), {
        status: 206,
        headers: { "Content-Range": `bytes ${start}-${end}/${pack.byteLength}` },
      });
    }) as typeof fetch,
  };
  return host;
}

function stripElapsed<T extends DredgeSearchResponse | DredgeSuggestResponse>(
  response: T,
): Omit<T, "elapsedMs"> {
  const { elapsedMs: _elapsedMs, ...rest } = response;
  return rest;
}

const SEARCHES: DredgeSearchRequest[] = [
  { query: "temple", includeFacets: true },
  { query: "stone temple", limit: 50 },
  { query: '"colonnade fronts"' },
  { query: '"the eastern court"' },
  { query: "cartou", limit: 50 },
  { query: "temple -sarcophagus", limit: 50 },
  { query: "title:temple -sarcophagus OR cartouche", limit: 50 },
  { query: "ledger" },
  { query: "catalog:ledger" },
  { query: "photographs" },
  { query: "court -photographs stone", limit: 50 },
  { query: "ramses khufu" },
  { query: "cartouchr limestone", limit: 50 },
  { query: "colonade" },
  { query: "cnlonnade" },
  { query: "colonnade", fuzzy: true },
  { query: "ivory comb", fuzzy: true },
  { query: "eastern court -colonnade", fuzzy: true },
  { query: "canopic" },
  { query: "shabti" },
  { query: "gilded barque harbour" },
  { query: "copper kiln vent" },
  { query: "crews of 1954 regatta" },
  { query: "near(stone temple, 3)" },
  { query: "café" },
  { query: "uid50" },
  { query: "temple", filters: { category: "object" }, includeFacets: true },
  { query: "temple", filters: { tags: "ritual" }, includeFacets: ["category", "year"] },
  { query: "temple", sort: { field: "title" }, limit: 5 },
  { query: "stone", sort: { field: "year", direction: "desc" }, limit: 10, offset: 5 },
  { includeFacets: true },
];

const SUGGESTIONS: DredgeSuggestRequest[] = [
  { term: "cartouchr", kind: "correction" },
  { term: "colonade", kind: "correction" },
  { term: "st", kind: "completion" },
  { term: "c", kind: "completion" },
  { term: "ivo", kind: "completion" },
  { term: "cnl", kind: "completion" },
  { term: "st", kind: "completion", context: {} },
  { term: "st", kind: "completion", context: { query: "cartouche" } },
  { term: "stane", kind: "correction", context: { query: "temple" } },
  { term: "co", kind: "completion", context: { query: "eastern", filters: { category: "publication" } } },
  { term: "iv", kind: "completion", context: { query: "comb" } },
];

describe.each(["lazy", "lazy-split"] as const)("%s delivery matches full delivery", (name) => {
  const build = loadLazyBuild(name);
  const full = openFull();

  // Each request starts from a cold Boot Brain, so nothing an earlier request
  // hydrated can cover for this one.
  it.each(SEARCHES.map((request) => [JSON.stringify(request), request] as const))(
    "search %s",
    async (_label, request) => {
      const host = rangeHost(build.pack);
      const lazy = openLazy(build, host.fetch);
      try {
        await lazy.hydrator.prefetchForQuery(request);
        expect(stripElapsed(lazy.session.search(request))).toStrictEqual(
          stripElapsed(full.search(request)),
        );
        expect(host.requests.length > 0).toBe(request.query !== undefined);
      } finally {
        lazy.db.close();
      }
    },
  );

  it.each(SUGGESTIONS.map((request) => [JSON.stringify(request), request] as const))(
    "suggest %s",
    async (_label, request) => {
      const host = rangeHost(build.pack);
      const lazy = openLazy(build, host.fetch);
      try {
        await lazy.hydrator.prefetchForSuggest(request);
        expect(stripElapsed(lazy.session.suggest(request))).toStrictEqual(
          stripElapsed(full.suggest(request)),
        );
        if (!request.context && name === "lazy") {
          expect(host.requests).toEqual([]);
        }
      } finally {
        lazy.db.close();
      }
    },
  );
});

describe("single round-trip hydration", () => {
  const full = openFull();

  it("fetches a cold multi-term query in one parallel wave, and nothing on repeat or reopen", async () => {
    const build = loadLazyBuild("lazy");
    const host = rangeHost(build.pack);
    const request: DredgeSearchRequest = { query: "alabaster basalt temple", limit: 50 };
    const expected = stripElapsed(full.search(request));

    const cold = openLazy(build, host.fetch);
    await cold.hydrator.prefetchForQuery(request);
    expect(host.waves).toBe(1);
    expect(host.requests.length).toBeGreaterThan(1);
    // Adjacent chunks share a request.
    expect(host.requests.length).toBeLessThan(cold.hydrator.hydratedChunks.size);
    expect(stripElapsed(cold.session.search(request))).toStrictEqual(expected);

    const fetched = host.requests.length;
    await cold.hydrator.prefetchForQuery(request);
    expect(host.requests).toHaveLength(fetched);
    const hydrated = [...cold.hydrator.hydratedChunks].sort((a, b) => a - b);
    cold.db.close();

    const reopened = openLazy(build, host.fetch, cold.path);
    try {
      expect([...reopened.hydrator.hydratedChunks].sort((a, b) => a - b)).toEqual(hydrated);
      await reopened.hydrator.prefetchForQuery(request);
      expect(host.requests).toHaveLength(fetched);
      expect(stripElapsed(reopened.session.search(request))).toStrictEqual(expected);
    } finally {
      reopened.db.close();
    }
  });

  it("adds at most one wave for a split vocabulary's missing fuzzy bucket", async () => {
    const build = loadLazyBuild("lazy-split");
    const host = rangeHost(build.pack);
    const lazy = openLazy(build, host.fetch);
    const request: DredgeSearchRequest = { query: "ivory temple", fuzzy: true };
    try {
      await lazy.hydrator.prefetchForQuery(request);
      expect(host.waves).toBe(2);
      expect(lazy.vocab.loadedFuzzyPrefixes).toEqual(new Set(["iv", "te"]));
      expect(stripElapsed(lazy.session.search(request))).toStrictEqual(
        stripElapsed(full.search(request)),
      );
    } finally {
      lazy.db.close();
    }
  });
});

describe("strict Range validation", () => {
  const build = loadLazyBuild("lazy");

  function hydratedRows(lazy: OpenLazy): number {
    return Number(lazy.db.prepare("SELECT count(*) AS n FROM dredge_hydrated_chunks").get()?.n);
  }

  it("cancels a whole-file 200 response and rejects with RANGE_NOT_SUPPORTED", async () => {
    const fileBytes = 64 * 1024 * 1024;
    let streamed = 0;
    let cancelled = false;
    const signals: AbortSignal[] = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) {
        signals.push(init.signal);
      }
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          streamed += 64 * 1024;
          controller.enqueue(new Uint8Array(64 * 1024));
          if (streamed >= fileBytes) {
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const lazy = openLazy(build, fetchImpl);
    try {
      await expect(lazy.hydrator.prefetchForQuery({ query: "temple" })).rejects.toMatchObject({
        code: "RANGE_NOT_SUPPORTED",
      });
      expect(cancelled).toBe(true);
      expect(signals.length).toBeGreaterThan(0);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(streamed).toBeLessThan(fileBytes);
      expect(lazy.hydrator.hydratedChunks.size).toBe(0);
      expect(hydratedRows(lazy)).toBe(0);
    } finally {
      lazy.db.close();
    }
  });

  it.each([
    ["an HTTP 500", async () => new Response("unavailable", { status: 500 })],
    [
      "a network failure",
      async () => {
        throw new TypeError("Failed to fetch");
      },
    ],
  ])("rejects %s with RANGE_FETCH_FAILED", async (_label, respond) => {
    const lazy = openLazy(build, respond as typeof fetch);
    try {
      await expect(lazy.hydrator.prefetchForQuery({ query: "temple" })).rejects.toMatchObject({
        code: "RANGE_FETCH_FAILED",
      });
      expect(hydratedRows(lazy)).toBe(0);
    } finally {
      lazy.db.close();
    }
  });
});
