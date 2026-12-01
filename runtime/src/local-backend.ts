import { startCoordinatedSession } from "./coordination";
import type { CoordinatedSession, CoordinationEnv, LocalBackend } from "./coordination";
import {
  boot,
  brotliDecode,
  coordinationKey,
  getExec,
  loadValidatedManifest,
  resolveDeliveryMode,
  setConnectionCacheClearer,
  setSessionCacheClearer,
} from "./db";
import type { BootEnv, BootSession, Exec, StatusFn } from "./db";
import { createLazyHydrator, wrapExecWithVocab } from "./lazy";
import type { DredgeDeliveryPreference } from "./protocol";
import { createSearchSession, introspectSchema } from "./search";

// Serve a booted database. The schema is stable for the life of the session
// (one database, content-hash named), so it is introspected once. The session
// executes through an indirect exec that always reads the *live* connection, so
// the cold-boot memory→OPFS swap (see db.ts) is invisible to it. Its caches are
// registered behind both clearer seams — the full clearer for close/reset
// (drops the browse map too), the connection-only clearer for the swap (keeps
// the browse map: same database).
export function serveBootSession(session: BootSession, env: BootEnv): LocalBackend {
  const live: Exec = (sql, bind) => getExec()(sql, bind);
  const exec = session.lazy ? wrapExecWithVocab(live, session.lazy.vocab) : live;
  const schema = introspectSchema(exec);
  const searchSession = createSearchSession(exec, schema);
  setSessionCacheClearer(() => searchSession.clear());
  setConnectionCacheClearer(() => searchSession.clearConnectionCaches());
  if (!session.lazy) {
    return {
      search: (request) => searchSession.search(request),
      suggest: (request) => searchSession.suggest(request),
    };
  }
  const hydrator = createLazyHydrator({
    exec: getExec,
    schema,
    vocab: session.lazy.vocab,
    pack: session.lazy.pack,
    fetch: env.fetch,
    decompress: brotliDecode,
  });
  return {
    async search(request) {
      await hydrator.prefetchForQuery(request);
      return searchSession.search(request);
    },
    async suggest(request) {
      await hydrator.prefetchForSuggest(request);
      return searchSession.suggest(request);
    },
  };
}

// Boot the database and serve it. A lazy session of a "hybrid" deployment
// whose host refuses Range requests re-boots once in full delivery and replays
// the request there; later requests go straight to the full session, so a
// leader keeps serving its followers across the switch.
export async function bootLocalBackend(
  manifestUrl: string,
  reset: boolean,
  delivery: DredgeDeliveryPreference,
  status: StatusFn,
  env: BootEnv,
): Promise<LocalBackend> {
  const session = await boot(manifestUrl, reset, status, env, delivery);
  const lazy = serveBootSession(session, env);
  if (session.mode !== "lazy" || session.manifest.delivery !== "hybrid") {
    return lazy;
  }

  let full: Promise<LocalBackend> | undefined;
  // The client is already ready, so the re-boot reports no statuses: any other
  // status would send it to init again.
  const fallBack = (): Promise<LocalBackend> =>
    (full ??= boot(manifestUrl, false, () => {}, env, "full")
      .then((booted) => serveBootSession(booted, env))
      .catch((error) => {
        full = undefined;
        throw error;
      }));

  async function run<T>(call: (backend: LocalBackend) => T | Promise<T>): Promise<T> {
    if (full) {
      return call(await full);
    }
    try {
      return await call(lazy);
    } catch (error) {
      // Once the fall back has begun, a lazy request still in flight may find
      // the full database swapped in under it.
      if (full || (error as { code?: unknown }).code === "RANGE_NOT_SUPPORTED") {
        return call(await fallBack());
      }
      throw error;
    }
  }

  return {
    search: (request) => run((backend) => backend.search(request)),
    suggest: (request) => run((backend) => backend.suggest(request)),
  };
}

export interface SessionOptions {
  manifestUrl: string;
  reset: boolean;
  delivery: DredgeDeliveryPreference;
  status: StatusFn;
  bootEnv: BootEnv;
  // Absent → single-tab mode.
  coordinationEnv?: CoordinationEnv;
}

// Elect this tab's role among tabs serving the same database in the same
// delivery mode, booting only if it leads. `reset` applies to the first boot
// only — a follower promoted on failover must reopen the OPFS copy the departed
// leader left, never wipe it.
export async function startSession(options: SessionOptions): Promise<CoordinatedSession> {
  const manifest = await loadValidatedManifest(options.bootEnv, options.manifestUrl);
  const mode = resolveDeliveryMode(manifest, options.delivery);
  let reset = options.reset;
  return startCoordinatedSession({
    manifestSha: coordinationKey(manifest, mode),
    status: options.status,
    env: options.coordinationEnv,
    bootLocal: (status) => {
      const useReset = reset;
      reset = false;
      return bootLocalBackend(options.manifestUrl, useReset, options.delivery, status, options.bootEnv);
    },
  });
}
