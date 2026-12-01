import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import sqlite3InitModule from "@sqlite.org/sqlite-wasm";

import type { BootEnv, PoolLike } from "../src/db";
import type { DredgeManifest } from "../src/protocol";
import type { DredgeSearchResponse, DredgeSuggestResponse, SearchSession } from "../src/search";
import { createSearchSession, introspectSchema } from "../src/search";
import { makeNodeSqliteExec } from "./node-sqlite-exec";

// A compiled lazy-delivery site served from the test fixtures, booted through
// the real sqlite3 WASM module. Its OPFS stand-in keeps pool files in the
// module's in-process file system, so writes to a persisted Boot Brain survive
// a close and reopen the way they survive a reload in OPFS.

const lazyRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "test-fixtures", "lazy");

export const MANIFEST_URL = "https://dredge.test/site/search-manifest.json";

let sqlite: Promise<any> | undefined;

export function loadSqlite(): Promise<any> {
  return (sqlite ??= (sqlite3InitModule as unknown as () => Promise<any>)());
}

function readBuild(name: "full" | "lazy" | "lazy-split"): { dir: string; manifest: any } {
  const dir = join(lazyRoot, name);
  const manifestPath = join(dir, "search-manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error("Lazy fixtures are missing; run `pnpm fixture` in runtime/ before `pnpm test`.");
  }
  return { dir, manifest: JSON.parse(readFileSync(manifestPath, "utf8")) };
}

export interface Site {
  manifest: DredgeManifest;
  files: Map<string, Uint8Array>;
}

export function loadSite(name: "lazy" | "lazy-split" | "hybrid"): Site {
  const lazy = readBuild(name === "hybrid" ? "lazy" : name);
  const full = readBuild("full");
  const files = new Map<string, Uint8Array>();
  const add = (dir: string, file: string) =>
    files.set(file, new Uint8Array(readFileSync(join(dir, file))));
  const section = lazy.manifest.lazy;
  for (const file of [section.brain_file, section.vocab_file, section.offsets_file, section.pack_file]) {
    add(lazy.dir, file);
  }
  if (section.fuzzy_buckets) {
    add(lazy.dir, section.fuzzy_buckets.index_file);
  }
  let manifest = lazy.manifest;
  if (name === "hybrid") {
    const { db_file, db_sha256, db_bytes, db_compressed_bytes, db_compression } = full.manifest;
    manifest = {
      ...manifest,
      delivery: "hybrid",
      db_file,
      db_sha256,
      db_bytes,
      db_compressed_bytes,
      db_compression,
    };
    add(full.dir, db_file);
  }
  return { manifest, files };
}

export interface SiteRequest {
  file: string;
  range?: string;
  cache?: RequestCache;
}

export interface SiteHost {
  fetch: typeof fetch;
  requests: SiteRequest[];
}

// Serves the site a network turn later. `ignoreRange` models a host or proxy
// that answers Range requests with the whole file.
export function siteHost(site: Site, options: { ignoreRange?: boolean } = {}): SiteHost {
  const requests: SiteRequest[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const file = new URL(String(input)).pathname.split("/").pop()!;
    const range = new Headers(init?.headers).get("Range") ?? undefined;
    requests.push({ file, ...(range ? { range } : {}), ...(init?.cache ? { cache: init.cache } : {}) });
    await new Promise((settle) => setTimeout(settle, 0));
    if (file === "search-manifest.json") {
      return Response.json(site.manifest);
    }
    const bytes = site.files.get(file);
    if (!bytes) {
      return new Response("not found", { status: 404 });
    }
    const span = range && !options.ignoreRange ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (!span) {
      return new Response(bytes.slice(), { status: 200 });
    }
    const [start, end] = [Number(span[1]), Number(span[2])];
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${bytes.byteLength}` },
    });
  };
  return { fetch: fetchImpl as typeof fetch, requests };
}

let pools = 0;

export class MemfsPool implements PoolLike {
  readonly imported: string[] = [];
  readonly OpfsSAHPoolDb: new (path: string) => unknown;
  private readonly names = new Set<string>();
  private readonly prefix = `/pool${(pools += 1)}`;

  constructor(private readonly sqlite3: any) {
    const fileOf = (path: string) => this.fileOf(path);
    this.OpfsSAHPoolDb = class extends sqlite3.oo1.DB {
      constructor(path: string) {
        super(fileOf(path), "c");
      }
    };
  }

  fileOf(path: string): string {
    return `${this.prefix}${path.replaceAll("/", "_")}`;
  }

  getFileNames(): string[] {
    return [...this.names];
  }

  importDb(path: string, bytes: Uint8Array): void {
    this.sqlite3.capi.sqlite3_js_posix_create_file(this.fileOf(path), bytes);
    this.names.add(path);
    this.imported.push(path);
  }

  unlink(path: string): void {
    this.names.delete(path);
  }
}

export function siteBootEnv(
  sqlite3: any,
  host: SiteHost,
  pool: PoolLike | undefined,
  extra: Partial<BootEnv> = {},
): BootEnv {
  return { fetch: host.fetch, initSqlite: async () => sqlite3, installPool: async () => pool, ...extra };
}

export function openFullReference(): SearchSession {
  const { dir, manifest } = readBuild("full");
  const db = new DatabaseSync(join(dir, manifest.db_file.slice(0, -".br".length)), {
    readOnly: true,
  });
  const exec = makeNodeSqliteExec(db);
  return createSearchSession(exec, introspectSchema(exec));
}

export function stripElapsed<T extends DredgeSearchResponse | DredgeSuggestResponse>(
  response: T,
): Omit<T, "elapsedMs"> {
  const { elapsedMs: _elapsedMs, ...rest } = response;
  return rest;
}
