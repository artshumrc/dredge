/// <reference lib="webworker" />

import { browserBootEnv, browserCoordinationEnv } from "./browser-boot-env";
import { closeDatabase, isDatabaseCached, WorkerError, toDredgeError } from "./db";
import type { CoordinatedSession } from "./coordination";
import { startSession } from "./local-backend";
import type {
  DredgeSearchRequest,
  DredgeSearchResponse,
  DredgeSuggestRequest,
  DredgeSuggestResponse,
} from "./search";
import type { DredgeDeliveryPreference, DredgeError, DredgeStatus } from "./protocol";

type WorkerRequest =
  | {
      type: "init";
      id: number;
      manifestUrl: string;
      reset?: boolean;
      delivery?: DredgeDeliveryPreference;
    }
  | { type: "search"; id: number; request: DredgeSearchRequest }
  | { type: "suggest"; id: number; request: DredgeSuggestRequest }
  | { type: "isCached"; id: number; manifestUrl: string; delivery?: DredgeDeliveryPreference }
  | { type: "destroy"; id: number };

type WorkerResponse =
  | { type: "status"; status: DredgeStatus; detail?: string }
  | { type: "ready"; id: number }
  | { type: "searchResult"; id: number; response: DredgeSearchResponse }
  | { type: "suggestResult"; id: number; response: DredgeSuggestResponse }
  | { type: "cachedResult"; id: number; cached: boolean }
  | { type: "error"; id?: number; error: DredgeError };

// The active session: a leader that owns the database, or a follower relaying to
// the leader tab. Election happens on `init`.
let session: CoordinatedSession | undefined;

function post(message: WorkerResponse): void {
  (self as DedicatedWorkerGlobalScope).postMessage(message);
}

function status(value: DredgeStatus, detail?: string): void {
  post({ type: "status", status: value, detail });
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;

  if (message.type === "init") {
    try {
      session = await startSession({
        manifestUrl: message.manifestUrl,
        reset: message.reset ?? false,
        delivery: message.delivery ?? "auto",
        status,
        bootEnv: browserBootEnv,
        coordinationEnv: browserCoordinationEnv,
      });
      post({ type: "ready", id: message.id });
    } catch (error) {
      status("failed");
      post({ type: "error", id: message.id, error: toDredgeError(error) });
    }
    return;
  }

  if (message.type === "search") {
    // A per-search failure (e.g. a relay timeout, or leader loss mid-flight)
    // rejects only this request — it does NOT flip the session to `failed`. The
    // client's coalescing turns the rejection into a re-typed keystroke.
    try {
      if (!session) {
        throw new WorkerError({ code: "QUERY_FAILED", message: "Search issued before init." });
      }
      const response = await session.search(message.request);
      post({ type: "searchResult", id: message.id, response });
    } catch (error) {
      post({ type: "error", id: message.id, error: toDredgeError(error) });
    }
    return;
  }

  if (message.type === "suggest") {
    // Like search, a failure here rejects only this request: a suggestion the
    // session could not serve must not take the session down with it.
    try {
      if (!session) {
        throw new WorkerError({ code: "QUERY_FAILED", message: "Suggest issued before init." });
      }
      const response = await session.suggest(message.request);
      post({ type: "suggestResult", id: message.id, response });
    } catch (error) {
      post({ type: "error", id: message.id, error: toDredgeError(error) });
    }
    return;
  }

  if (message.type === "isCached") {
    const cached =
      session !== undefined ||
      (await isDatabaseCached(browserBootEnv, message.manifestUrl, message.delivery));
    post({ type: "cachedResult", id: message.id, cached });
    return;
  }

  if (message.type === "destroy") {
    session?.destroy();
    session = undefined;
    closeDatabase();
  }
};
