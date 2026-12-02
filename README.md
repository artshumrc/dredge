# Dredge

Dredge is client-side search for very large static websites: the Compiler turns rendered HTML into a SQLite FTS5 database artifact, and the Runtime queries that artifact entirely in the browser through a SQLite-WASM worker and thin client.

## Architecture

The Compiler reads a `dredge.config.json`, extracts pages from `source_dir`, builds a SQLite search database, compresses it with Brotli, writes `search-manifest.json`, and can generate a typed TypeScript client. The Manifest describes the database artifact so the Runtime can fetch the right file, verify its metadata, and open it in the worker. It also declares the artifact's schema version, and a Runtime opens only the schema it was built for: anything else is refused at boot with `SCHEMA_VERSION_MISMATCH`.

The Runtime lives in the browser. Its worker owns SQLite-WASM and the database handle; the generated or hand-written client sends search requests to that worker and receives hits, counts, and optional Facet buckets.

By default Dredge ships a single database artifact. On a cold visit the Runtime downloads it, verifies its integrity, persists it to OPFS, and opens it; warm visitors reopen the OPFS copy directly without re-downloading. [Lazy delivery](#lazy-delivery) instead ships a smaller Boot Brain and fetches the rest of the index as searches reach it.

## Installation

The wheel carries the Runtime assets (worker, client, and the SQLite/Brotli WASM payloads), so an install is all a site needs — there is no separate Node toolchain step:

```sh
pip install git+https://github.com/artshumrc/dredge
```

Working inside this repository, run the CLI through `uv run dredge` instead.

## Quick start

Indexing a static site and wiring search into its pages is three steps:

1. **Compile the artifact.** From a `dredge.config.json` (see [Configuration](#configuration)), extract pages and write the database, compressed database, Manifest, and the Runtime assets into `output_dir`:

   ```sh
   dredge compile --config dredge.config.json
   ```

2. **Generate the typed client.** This writes the TypeScript client to the `client.out` path in your config:

   ```sh
   dredge codegen --config dredge.config.json
   ```

3. **Use the client on the page.** Import the generated client, call `search`, and render the hits:

   ```ts
   import { DredgeSearchClient } from "./dredge-client";

   const client = new DredgeSearchClient();

   const response = await client.search({
     query: "hello world",
     filters: { category: "guides" },
     includeFacets: true,
     limit: 20,
   });

   console.log(response.total, response.hits, response.facets);
   ```

The first `search` call lazily boots the worker; there is no separate setup step. `client.isCached()` says, without downloading anything, whether the database is already in OPFS (or open in another tab), so a page can search only when that is cheap. To serve the compiled directory under another path, pass `workerUrl` and `manifestUrl` (`/bta/dredge/dredge-worker.js`); the worker finds its WASM beside itself. `delivery` chooses how the index arrives: `"auto"` (the default) takes [lazy delivery](#lazy-delivery) wherever the Manifest ships it, while `"full"` or `"lazy"` insists on that mode and fails at Boot with `DELIVERY_UNAVAILABLE` where the Manifest does not ship it. Subscribe with `client.onStatus(listener)` to observe boot progress (`downloading_db` → `opening_db` → `ready`); searches resolve once the status reaches `ready`. Rapid consecutive `search` calls coalesce latest-wins, so intermediate keystrokes never reach the worker.

## Configuration

A config declares where the HTML lives, how to extract fields from it, and what the search results carry:

```json
{
  "source_dir": "site",
  "output_dir": "search",
  "base_url": "/",
  "include": ["**/*.html"],
  "exclude": [],
  "selectors": {
    "title": "title, h1",
    "body": "main",
    "description": "meta[name='description']@content"
  },
  "search_fields": [
    "meta[name='keywords']@content",
    {
      "source": "meta[data-pagefind-meta='catalog_id[content]']@content",
      "name": "catalog_id"
    }
  ],
  "search_weights": { "title": 10.0, "catalog_id": 25.0 },
  "boosts": {
    "category": { "values": { "collection": 2.0 } },
    "published": { "recency": { "max": 1.5, "half_life_days": 730 } }
  },
  "facets": {
    "category": {
      "type": "string",
      "source": "data-dredge-category",
      "required": true
    },
    "year": { "type": "integer", "source": "data-dredge-year" },
    "published": { "type": "date", "source": "data-dredge-published" }
  },
  "store_fields": {
    "image": {
      "type": "string",
      "source": "meta[property='og:image']@content"
    }
  },
  "result_fields": ["title", "url", "description", "category", "image"],
  "composite_indices": [["category", "year"]],
  "client": {
    "out": "src/dredge-client.ts",
    "worker_url": "/search/dredge-worker.js"
  }
}
```

Keys:

- `source_dir`: directory containing rendered HTML.
- `output_dir`: directory where Dredge writes the database, compressed database, Manifest, and optional client.
- `base_url`: URL prefix used when turning HTML paths into result URLs.
- `include` and `exclude`: glob lists selecting HTML files under `source_dir`.
- `selectors`: extraction selectors for the built-in `title`, `body`, and `description` fields.
- `search_fields`: extra fields indexed for full-text search. Each entry is either a selector string or a `{ "source": string, "name"?: string }` object. Without a `name` its text is folded into the body full-text index alongside the `body` selector. With one it becomes a **Search Column** of its own — separately weighted for ranking, and addressable as `name:term` in a reader's query.
- `search_weights`: bm25 weight per Search Column. Keys are `title`, `body`, or any name declared in `search_fields`; values are finite non-negative numbers. Defaults are `title` 10.0, `body` 1.0, and 1.0 for a named Search Column. Every extra Search Column costs roughly 16–20 bytes per document in the shipped index, which the payload report prices per column.
- `boosts`: optional relevance multipliers per scalar Facet. Each entry declares exactly one shape: `values`, mapping Facet values to multipliers, or `recency`, a curve over a `date` Facet (`max`, the lift a page dated today receives, default 2.0; `half_life_days`, how fast that lift halves, default 730). Multipliers are finite and positive, and multiply rather than add — bm25 ranks are negative, so above 1 moves a page toward the front. Boosting is **ordering only**: the total, every Facet count, and each hit's `score` are unaffected, exact matches still lead their variants, and an explicit `sort` ignores boosts entirely. Boosting a Store Field, an array Facet, or an unknown field fails the build (`CONFIG_INVALID`).
- `facets`: named fields extracted per page, indexed, filterable, and countable at query time. Supported types are `string`, `string_array`, `integer`, `number`, `boolean`, and `date`.
- `store_fields`: named fields carried into search results but never indexed, filtered, or counted. Scalar types plus `json`, which returns whatever JSON was stored — `string_array` must stay a Facet.
- `result_fields`: fields returned with each hit. May reference built-ins, Facets, and Store Fields.
- `composite_indices`: optional Facet combinations to index together for common filters.
- `client`: optional generated TypeScript client destination and worker URL.
- `allow_output_in_source`: set to `true` only when `output_dir` must live inside `source_dir`.
- `variant_generation`: set to `false` to stop deriving Term Variants from the corpus's own terms. Defaults to `true`; turn it off for a corpus in a language the English stemmer does not serve.
- `synonym_groups`: arrays of terms declared equivalent, merged into the generated groups. Members need not share a stem, so `["khufu", "cheops"]` works.
- `suppressed_variants`: term pairs removed from the merged result, so an over-eager stem like `["statue", "status"]` never ships.
- `index`: `{ "positions": false }` builds the index without word positions (FTS5 `detail=column`), a fraction of the bytes for a large body of text. See [Indexes without positions](#indexes-without-positions).
- `delivery`: `{ "mode": "lazy" }` ships the index for lazy delivery; `mode` is `full` (the default), `lazy`, or `hybrid`. See [Lazy delivery](#lazy-delivery).
- `source`: `{ "type": "jsonl", "path": "records.jsonl" }` reads structured records instead of HTML. See [Record input](#record-input).

Every field has an explicit **role**. A Facet is indexed, filterable, and countable. A Store Field is carried into results but never indexed, filtered, or counted — use it for display-only data (image URLs, thumbnails) so it stops costing index bytes. Facets and Store Fields share one namespace; a name may not be both, and `result_fields` may reference either role. Filtering or counting on a Store Field fails loudly (`FILTER_INVALID`) rather than scanning the whole table.

### Record input

A site whose data is already structured can skip HTML. With a `jsonl` source each line of the file is one record:

```json
{ "id": "bta-1", "url": "/collection/bta-1",
  "fields": { "title": "…", "corpus_title": "…", "body": "…" },
  "facets": { "place": "Georgia", "curator_tags": ["schools"], "year_start": 1950 },
  "sort": { "title_sort": "…" },
  "store": { "thumb": "…", "pages": [1, 2, 3] } }
```

```json
{
  "source": { "type": "jsonl", "path": "records.jsonl" },
  "output_dir": "search",
  "search_fields": ["corpus_title"],
  "search_weights": { "title": 3, "corpus_title": 2, "body": 1 },
  "facets": { "place": { "type": "string" }, "curator_tags": { "type": "string_array" }, "year_start": { "type": "integer" } },
  "sort_fields": { "title_sort": { "type": "string" } },
  "store_fields": { "thumb": { "type": "string" }, "pages": { "type": "json" } }
}
```

- `fields` holds the text of each Search Column: `title` and `body` always, and each name in `search_fields`, which for records is a list of names.
- `facets`, `store_fields` and the record-only `sort_fields` take no `source`; a record's own section supplies the value. A Sort Field is indexed for ordering only, never filtered, counted, or searched.
- Every key a record holds must be declared, and record `id`s and `url`s must be unique, or the build fails. `description` is always empty.
- The HTML keys (`source_dir`, `base_url`, `include`, `exclude`, `selectors`, `allow_output_in_source`) are refused.

### Indexes without positions

`"index": { "positions": false }` keeps only which columns hold each term. Quoted phrases and `near()` then match as all of their terms anywhere, and the response lists each one in `unverifiedPhrases` for the page to verify against its own text. Ranking reads which columns a term appears in, weighted by Search Column and idf, since FTS5's `bm25()` scores every row 0 without positions.

### Lazy delivery

For large corpora (tens of megabytes compressed), `"delivery": { "mode": "lazy" }` replaces the upfront Database Artifact download with a compact **Boot Brain** plus on-demand HTTP `Range` hydration from a static **Pack Artifact** — still 100% static files with zero server compute, and bit-identical results (ranking, phrases, Proximity, Boosts, Term Variants, Corrections, Fuzzy Forms, Facets, and `suggest`).

```json
{
  "delivery": {
    "mode": "lazy",
    "vocab": "split",
    "chunk_blocks": 4
  }
}
```

#### Config options

- `mode`:
  - `"full"` (default): ships only `search.<sha>.db.br` under `manifest_version` 1. Best for small and medium sites where the whole compressed database is only a few megabytes.
  - `"lazy"`: ships only the lazy artifacts under `manifest_version` 2 with a `lazy` section. Best for large sites on hosts confirmed to support HTTP `Range` (`206 Partial Content`), such as GitHub Pages, S3, R2, GCS, Cloudflare Pages, or Netlify.
  - `"hybrid"`: ships **both** `search.<sha>.db.br` and the lazy artifacts under `manifest_version` 2. Lets the client choose `"full"` vs `"lazy"` per visitor and automatically falls back to `"full"` if a network proxy or host strips `Range` headers. *(Note: roughly doubles deployed storage in `output_dir`.)*
- `vocab`:
  - `"full"` (default): includes every index term in the front-coded vocabulary fetched at Boot.
  - `"split"`: ships only terms appearing in at least two documents (`df >= 2`) at Boot, and stores single-document (`df == 1`) terms in two-character prefix buckets inside the Pack Artifact. Buckets are fetched on demand only when a query's vocabulary lookup (such as `fuzzy: true` or a single-document prefix/term lookup) touches that prefix. Recommended for OCR or archival corpora with large single-document vocabularies.
- `chunk_blocks`: FTS5 leaf blocks per Brotli chunk in the Pack Artifact — the unit the Runtime fetches and hydrates. Integer `1`–`65535`; defaults to `4`.
- `lazy_store` and `encode_string_facets`: reserved for future Phase 2 extensions; setting either to `true` fails validation (`CONFIG_INVALID`).

Under `mode: "full"`, `vocab` and `chunk_blocks` are validated but emit no lazy files.

#### Emitted artifacts & Manifest v2

A `lazy` or `hybrid` build writes `search-manifest.json` (`manifest_version: 2`, `delivery: "lazy" | "hybrid"`, and a `lazy` object with `pack_format_version: 1`) alongside these content-hashed files in `output_dir`:

- `brain.<sha>.db.br` — the **Boot Brain** (full `documents`, Facet/Sort indexes, `dredge_*` tables, `documents_fts_idx`, and `dlidx`, with FTS5 leaf blocks stripped and an empty `dredge_hydrated_chunks` table).
- `vocab.<sha>.fc.br` — binary front-coded vocabulary (all terms for `full`, `df >= 2` terms for `split`).
- `offsets.<sha>.bin.br` — chunk byte-offset table into the Pack Artifact.
- `fuzzy-index.<sha>.json.br` — two-character prefix → `[offset, length]` map into the Pack Artifact (`vocab: "split"` only).
- `fts.<sha>.pack` — the **Pack Artifact**: Brotli-compressed FTS5 leaf chunks (followed by held-back `df == 1` vocabulary buckets when `vocab: "split"`), fetched via HTTP `Range`.
- `search.<sha>.db.br` — emitted only in `hybrid` (and `full`) mode; omitted in `lazy`.

On a cold Boot, the Runtime downloads and verifies the Boot Brain, vocabulary, chunk offsets, and (if `split`) `fuzzy-index` in parallel — never `fts.<sha>.pack`. On each search (or `suggest` with a Suggestion Context), the Runtime resolves all expanded terms locally, maps them to missing chunks via `documents_fts_idx`, coalesces nearby chunks, fetches them in **one parallel HTTP `Range` wave**, and inserts them into `documents_fts_data` and `dredge_hydrated_chunks` inside one transaction.

#### OPFS persistence, multi-tab coordination & memory fallback

- **Warm visits:** Hydrated chunks persist inside the visitor's OPFS copy of the Boot Brain (stored at `/dredge/lazy-<brain_sha256>.db`), so previously searched terms execute with zero network requests across page reloads until a new build publishes a new hash.
- **`client.isCached()`:** Honors the client's `delivery` option; in lazy mode it reports whether the Boot Brain is already cached in OPFS (or open in another tab).
- **Multi-tab:** Leader/follower coordination uses mode-namespaced locks and channels (`lazy:<brain_sha256>` vs `<db_sha256>`). Only the leader tab fetches Range slices and writes to OPFS; follower tabs relay queries transparently.
- **No OPFS / over quota:** Falls back automatically to an in-memory SQLite Boot Brain that hydrates chunks for the current session.

#### Client usage & error handling

```ts
import { DredgeClientError, DredgeSearchClient } from "./dredge-client";

const client = new DredgeSearchClient({
  workerUrl: "/search/dredge-worker.js",
  manifestUrl: "/search/search-manifest.json",
  // "auto" (default): uses lazy when the Manifest provides it, else full.
  // "full" | "lazy": requires that mode; fails Boot with DELIVERY_UNAVAILABLE if absent.
  delivery: "auto",
});

try {
  const response = await client.search({ query: "bethune", fuzzy: true, includeFacets: true });
} catch (err) {
  if (err instanceof DredgeClientError) {
    // RANGE_NOT_SUPPORTED: host returned HTTP 200 or mismatched Content-Range (aborted immediately)
    // RANGE_FETCH_FAILED: network/CORS error, non-206 HTTP status, or truncated body
    // DELIVERY_UNAVAILABLE: explicit delivery option is not shipped by the Manifest
  }
}
```

- On a **`lazy`** build, `RANGE_NOT_SUPPORTED` and `RANGE_FETCH_FAILED` reject that search/suggest request (the stream is aborted immediately on HTTP `200` so the full pack is never downloaded).
- On a **`hybrid`** build, hitting `RANGE_NOT_SUPPORTED` automatically triggers a one-time fallback: the leader re-boots in `full` mode (downloading `search.<sha>.db.br`) and replays the in-flight request transparently.

#### Adopting lazy delivery in an existing project

1. **Upgrade Dredge** in your build environment so the Compiler and Runtime match (`manifest_version` 2 requires a Runtime built from the same Dredge version; mixing an older worker with a v2 Manifest fails with `SCHEMA_VERSION_MISMATCH`).
2. **Add `delivery` to `dredge.config.json`** — e.g. `"delivery": { "mode": "lazy", "vocab": "split" }` for large OCR corpora, or `"mode": "hybrid"` if you want runtime choice / automatic fallback.
3. **Clean `output_dir` before compiling** (or delete stale `search.*.db.br`, `brain.*`, `vocab.*`, `offsets.*`, `fuzzy-index.*`, and `fts.*.pack` files on deploy). `dredge compile` only retires old `dredge-*` runtime files; old `search.*.db.br` files would otherwise remain in your deploy directory.
4. **Recompile and regenerate the typed client:**
   ```sh
   dredge compile --config dredge.config.json
   dredge codegen --config dredge.config.json   # updates DredgeClientOptions.delivery & error codes
   ```
5. **Deploy the whole `output_dir`** (`search-manifest.json`, lazy artifacts, and the refreshed `dredge-worker.js` / WASM assets) together, and verify Range serving on your host (see [Hosting lazy delivery (GitHub Pages, S3/R2, CDNs)](#hosting-lazy-delivery-github-pages-s3r2-cdns)).

## Query language

Whatever a reader types is parsed into a **Query AST** and emitted as one FTS5 match
expression. This is the whole grammar; document it for your own readers as a search-tips page
in your own words.

| Reader types | Meaning |
| --- | --- |
| `carving` | A term. Matches pages holding `carving`, and pages holding the other forms in its Variant Group (`carvings`, `carved`). |
| `golden coffin` | Two terms. Both must appear on the page, anywhere. |
| `"golden coffin"` | A phrase: those words, adjacent, in that order. Never widened to variants. |
| `-tomb` | Exclusion: drop pages holding `tomb`. Needs at least one ordinary term to exclude from. |
| `khufu OR cheops` | Alternatives — either term. `OR` must be capitalised; a lowercase `or` is just a word. |
| `title:carving` | Scoped to one Search Column: `title`, `body`, or any name the config declares. Never widened. |
| `near(khufu pyramid, 5)` | Both terms within 5 terms of one another, in either order. The distance is optional and defaults to 10. Never widened. |
| `(khufu OR cheops) pyramid` | Grouping, so an alternation can sit inside a longer query. |
| `G 7510` | A catalogue identifier. Compact, spaced, and split spellings (`G7510`, `G 7510`, `G-7510`) all find the same record, and an identifier is never widened. |

Operators combine: `title:pyramid (khufu OR cheops) -"old kingdom"` is one query.

Three rules a reader will otherwise trip on:

- **Only the last word is treated as a prefix.** It is the word still being typed, so results
  appear on every keystroke; every earlier term must match in full. A final term of a single
  character stays exact, because expanding it would scan the whole term dictionary.
- **Quotation marks opt out of variant widening.** A bare term also finds its Variant Group's
  other forms; a quoted phrase matches only what was typed. `field:` scopes and `near()`
  operands are exact for the same reason. Quotation marks are the reader's precision tool.
- **A word the index does not hold is widened to its nearest terms.** A misspelling finds the
  pages holding the dictionary terms closest to it, so a typo is not a dead end. It fires only
  for such words: a term the index holds is searched for as typed and never widened this way.
  Everything that opts out of variant widening opts out of correction too — quoted phrases,
  `field:` scopes, `near()` operands, and catalogue identifiers — and so does an excluded term,
  because a guess must never remove pages the reader wanted. The word still being typed is
  corrected only when no term in the dictionary extends it, so `cartou` is a half-typed word
  while `cartouchr` is a misspelling. A word of fewer than three characters is never corrected,
  because at that length too much of the dictionary is one edit away. Two letters typed in the
  wrong order count as one edit rather than two, so `tobm` finds `tomb`.
- **The corpus's own misspellings are not handed back.** A term appearing on a single page is
  never offered as a correction. Neither is one the best candidate overwhelmingly outnumbers —
  below a hundredth of that candidate's page count — which is the shape a corpus transcribed
  from scans takes, holding a shell of its own misspellings around every common word. Where no
  candidate outnumbers the rest that way, all of them stand, so a genuinely rare word stays
  correctable.

Nothing a reader types is an error. Anything the parser cannot read — an unbalanced quote, a
stray parenthesis, a `field:` name the index does not have — falls back to treating the whole
input as a list of terms, all of which must appear on the page.

Diacritics fold on both sides, so `café` and `cafe` are one search. Each hit reports which
spans of its title and description matched, variants included, in `hit.marks`.

Widening never displaces the reader's own words: pages matching what they typed sort ahead of
pages that matched only through a Variant Group, which in turn sort ahead of pages reached only
through a correction. Each hit carries the band it landed in as `hit.band` — 0 exact, 1
variant-only, 2 correction-only — so a consumer can reproduce the ordering. Banding is ordering
only, leaving the total and every Facet count untouched, and an explicit `sort` replaces
relevance ordering and the banding with it.

Within a band, a query of two or more bare words ranks pages by how close those words sit, in
an index with positions: `hit.proximity` is 0 where they appear exactly as typed, adjacent and
in order, the last word in full; 1 where all of them fall within one run of ten words (or twice
the query's length, if longer), in any order, the last word as a prefix; 2 otherwise. The words
of a catalogue identifier count among them; quoted phrases, `field:` scopes and `near()` groups
are left out of the measure, and a query with fewer than two such words leaves every hit at 0.
Like banding, proximity is ordering only, ahead of bm25 and boosts.

A site whose text was transcribed from scans can also pass `fuzzy: true`, which widens every
term, not only a misspelled one, to the index terms within Elasticsearch's `AUTO` distance: no
edits up to two characters, one up to five, two beyond, with the first two characters fixed
and at most fifty terms per word. Pages reached only that way land in band 2 beside
corrections and are not reported in `corrections`; the same terms are exempt as from
correction.

Where a word was corrected, the response says so rather than substituting silently: a
`corrections` array names each corrected word and the terms it became — at most three per
word, in the order they were ranked — so a page can tell the reader "showing results for
*cartouche*". It is present only when something was corrected.

```ts
const response = await client.search({ query: "cartouchr limestone" });

for (const { term, to } of response.corrections ?? []) {
  console.log(`${term} → ${to.join(", ")}`);
}
```

A site that would rather own its own "did you mean" turns correction off per request with
`correct: false`, leaving the reader's own words — and their Variant Groups, which are compiled
and unaffected — as the whole query, and drives its own prompt from `suggest` instead.
Correction is on by default. It is a query-time setting rather than a compile-time one because
corrections are computed from the index's own vocabulary and nothing about them ships in the
artifact:

```ts
const response = await client.search({ query: "cartouchr limestone", correct: false });
```

Every response also reports the query as the index read it, so a page matching text itself
agrees with the match set: `terms` lists each word with the index terms it matched (`forms`:
its own, its Variant Group's, its corrections') and whether it matched as a prefix, and
`phrases` lists each quoted phrase as its terms. The client exports the index's tokenization
to match with: `tokenize(text)` returns each term with its offsets, `normalize(text)` the
terms alone (`normalize("Café TEACHERS")` is `cafe teachers`), and `stemVariant(term)` the
stem the Compiler groups Term Variants by.

A term can also be asked about rather than searched for. `client.suggest({ term, kind })`
answers `"correction"` with the nearest terms by edit distance and `"completion"` with the
terms extending it, each `{ term, documentFrequency, distance }` and each drawn from the
index's own dictionary — so accepting a suggestion cannot land the reader on zero results.

Pass `context: { query, filters }` — the rest of what the reader has typed, without the word
being suggested against, and whatever filters are active — and every suggestion returned is
verified to co-occur with it, so accepting one cannot land the reader on zero results *in
combination* with the rest of their query. `documentFrequency` then reports the in-context
count rather than the corpus-wide one, and completions come back ordered by it. A request
without `context` behaves exactly as it always has, and so does one whose `context.query` is
blank or reads as nothing but exclusions — the query is what makes a context, so filters
passed without one do not narrow the suggestions.

```ts
const { suggestions } = await client.suggest({
  term: "pyr",
  kind: "completion",
  context: { query: "khufu", filters: { category: "collection" } },
});
```

**Suggesting whole pages** needs no separate feature: it is plain search with a small limit.
Ask for a few hits and render each one's `title` and `url` as a dropdown row.

```ts
const { hits } = await client.search({ query, limit: 5 });

dropdown.replaceChildren(
  ...hits.map((hit) => {
    const link = document.createElement("a");
    link.href = hit.url;
    link.textContent = hit.title;
    return link;
  }),
);
```

## CLI

Validate a config without writing artifacts:

```sh
dredge validate --config dredge.config.json
```

Compile a site into the search artifact and Manifest:

```sh
dredge compile --config dredge.config.json
```

Compile with optional metrics and Brotli quality controls:

```sh
dredge compile --config dredge.config.json --metrics-json metrics.json --brotli-quality 5
```

Override `delivery.mode` for one build (`--brotli-quality` sets the lazy artifacts' quality too):

```sh
dredge compile --config dredge.config.json --delivery hybrid
```

Audit the Term Variant pairings a build produced:

```sh
dredge compile --config dredge.config.json --variants-json variants.json
```

Generate only the configured TypeScript client:

```sh
dredge codegen --config dredge.config.json
```

Install the browser Runtime into `output_dir` without recompiling:

```sh
dredge install --config dredge.config.json
```

Generate a deterministic synthetic site for stress testing:

```sh
dredge synth /tmp/dredge-synthetic --count 1000 --seed 1 --shard-size 1000
```

## Runtime assets

`dredge compile` installs the Runtime into `output_dir` alongside the database and Manifest, so the compiled directory is the whole of what a site serves under `/search/`:

- `dredge-client.js` — the ESM client bundle the page imports (the generated TypeScript client wraps this API).
- `dredge-worker.js` — the search Worker, plus its content-hashed SQLite and Brotli WASM payloads and the OPFS proxy chunk.

Every asset is minified. The WASM and proxy payloads carry content-hashed names and are safe
to serve immutable; `dredge-client.js` and `dredge-worker.js` keep fixed names, so give those a
short max-age — a returning visitor holding a cached Runtime alongside a freshly compiled
artifact is the one way to meet `SCHEMA_VERSION_MISMATCH` on a correct deploy.

Compression is left to the host, because a browser only decompresses a response its server marked `Content-Encoding`. Hosts that compress on the fly — GitHub Pages, Netlify, Cloudflare, Vercel — need nothing from Dredge; GitHub Pages gzips these assets including the `.wasm`. On a host configured to serve precompressed files from disk (nginx `brotli_static`/`gzip_static`, Caddy `precompressed`), `--precompress` writes a `.br` (Brotli quality 11) and `.gz` beside each asset, which takes the 1,277 kB of Runtime from 551 kB gzipped on the fly down to 454 kB. Hosts without that mechanism never request the sidecars, so leave them off.

### Hosting lazy delivery (GitHub Pages, S3/R2, CDNs)

[Lazy delivery](#lazy-delivery) has three host requirements for `fts.<sha>.pack`:

1. **HTTP Range support:** Answer `Range: bytes=start-end` with `206 Partial Content`, `Accept-Ranges: bytes`, and a matching `Content-Range: bytes start-end/total`.
2. **Byte-for-byte delivery (no on-the-fly compression on `.pack`):** Chunks inside `fts.<sha>.pack` are already individually Brotli-compressed. Applying `Content-Encoding: gzip` or `br` on the fly alters byte offsets and breaks Range reads. *(By contrast, the Boot-time `.br` sidecars — `brain.<sha>.db.br`, `vocab.<sha>.fc.br`, `offsets.<sha>.bin.br`, `fuzzy-index.<sha>.json.br` — work both as raw `.br` bytes and when a host transparently decodes `Content-Encoding: br`, because the Runtime checks SHA-256 before decompressing.)*
3. **CORS when served cross-origin:** When `fts.<sha>.pack` is hosted on a different origin (for example an S3, R2, or GCS bucket), configure CORS to allow the `Range` request header and expose `Content-Range`:
   - `Access-Control-Allow-Origin: https://<your-site>` (or `*`)
   - `Access-Control-Allow-Methods: GET, HEAD`
   - `Access-Control-Allow-Headers: Range`
   - `Access-Control-Expose-Headers: Content-Range, Content-Length`

**GitHub Pages notes:**

- **Same-origin works out of the box:** When `output_dir` is deployed inside the GitHub Pages site (e.g. `/<repo>/dredge/`), GitHub Pages serves `fts.<sha>.pack` with `206 Partial Content`, `Accept-Ranges: bytes`, and uncompressed `application/octet-stream`, and needs no CORS configuration.
- **File & site size limits:** Keep individual files under GitHub Pages' **100 MB** limit (especially if committed to git) and total site artifacts well under the **1 GB** published-site limit. If your `fts.<sha>.pack` is near 100 MB, prefer `mode: "lazy"` over `"hybrid"` (or host the artifacts in R2/S3 with the CORS headers above).
- **Caching headers:** All content-hashed artifacts (`brain.*`, `vocab.*`, `offsets.*`, `fuzzy-index.*`, `fts.*.pack`, `search.*`, hashed `dredge-*.wasm`/`.js`) are safe to cache immutably. `search-manifest.json`, `dredge-client.js`, and `dredge-worker.js` keep fixed names and should use short cache lifetimes. Note that the Runtime sends Range requests with `cache: "no-store"` so Chromium does not serialize concurrent Range fetches to the same URL; hydrated chunks are cached in OPFS instead.
- **Local dev servers:** Your local preview/dev server must also return `206 Partial Content` for Range requests against `fts.<sha>.pack` (standard Vite / SvelteKit `vite dev` and `vite preview` do; custom middleware returning HTTP `200` will trigger `RANGE_NOT_SUPPORTED` in `lazy` mode or fall back in `hybrid` mode).

**Verify Range support on a deployed host:**

```sh
curl -sI -H "Range: bytes=0-63" https://<host>/<path>/fts.<sha>.pack
```

Expected headers:
- `HTTP/2 206` *(never `200`)*
- `content-range: bytes 0-63/<pack_bytes>`
- `content-length: 64`
- **No** `content-encoding` header

Where Range support is uncertain, compile `mode: "hybrid"`, so a session that meets `RANGE_NOT_SUPPORTED` falls back automatically to the full Database Artifact.

Every installed file is named `dredge-*`. That is what lets a reinstall retire the previous version's content-hashed payloads instead of leaving them to accumulate; nothing else in `output_dir` — neither `search.*` nor the lazy `brain.*`/`vocab.*`/`offsets.*`/`fuzzy-index.*`/`fts.*` artifacts — is ever touched.

Pass `--no-runtime-assets` to leave the Runtime out entirely, and install it as its own step:

```sh
dredge install --config dredge.config.json
```

The Runtime and the artifact it opens must come from the same Dredge version, so installing the
Runtime on its own belongs to a build that compiled the artifact from that same version.
Upgrading Dredge means recompiling the site, not reinstalling the Runtime beside a database
built by an older one.

The assets are built from `runtime/` and vendored into the Python package, which is what lets the wheel ship them. After changing anything under `runtime/src/`, rebuild them:

```sh
cd runtime
pnpm install
pnpm run vendor
```

## Vocabulary

Project vocabulary is defined in `CONTEXT.md`. Use those terms when discussing Dredge internals: Facet, Store Field, Sort Field, Field, Field Role, Record, Database Artifact, Boot Brain, Pack Artifact, Delivery Mode, Boot, Manifest, Runtime, Compiler, Search Column, Boost, Term Variant (and Variant Group), Query AST, Correction, Fuzzy Form, Proximity, and Suggestion Context.
