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

`"delivery": { "mode": "lazy" }` ships a **Boot Brain** in place of the Database Artifact: the same database without its FTS5 leaf blocks, which move into a pack the Runtime fetches by HTTP Range as searches reach them. A cold Boot downloads the Boot Brain, the vocabulary, and the chunk offsets; every chunk a search then hydrates is written into the visitor's OPFS copy of the Boot Brain, so a warm visit reuses it.

- `mode`: `full` (the default) ships the Database Artifact alone under `manifest_version` 1. `lazy` ships only the lazy artifacts, under `manifest_version` 2 with a `lazy` section describing them. `hybrid` ships both.
- `vocab`: `full` (the default) puts every index term in the vocabulary fetched at Boot. `split` holds back terms found on a single page, in pack buckets by two-character prefix that a search fetches only when it reads that stretch of the vocabulary.
- `chunk_blocks`: leaf blocks per pack chunk, the unit the Runtime hydrates. An integer from 1 to 65535; defaults to 4.
- `lazy_store` and `encode_string_facets` are reserved: `true` fails the build (`CONFIG_INVALID`) as not yet implemented.

Under `full`, `vocab` and `chunk_blocks` are validated but change nothing. A lazy or hybrid build writes, beside the Manifest:

- `brain.<sha>.db.br` — the Boot Brain.
- `vocab.<sha>.fc.br` — the front-coded vocabulary.
- `offsets.<sha>.bin.br` — where each chunk starts in the pack.
- `fuzzy-index.<sha>.json.br` — where each held-back bucket sits in the pack (`split` only).
- `fts.<sha>.pack` — the leaf blocks as Brotli chunks, fetched by HTTP Range.

`hybrid` also writes the full `search.<sha>.db.br`; `lazy` does not. On a hybrid build the client's `delivery: "auto"` boots lazy and `"full"` boots the Database Artifact.

A Range fetch that goes wrong fails the search with `RANGE_NOT_SUPPORTED` when the host answered with the whole file (HTTP 200) or a different range, and with `RANGE_FETCH_FAILED` when it failed before a response (a network error or CORS), returned an HTTP error, or cut the body short. On a hybrid build a lazy session that meets `RANGE_NOT_SUPPORTED` instead re-boots once in full delivery and replays the request. Hosting requirements are under [Runtime assets](#runtime-assets).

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

[Lazy delivery](#lazy-delivery) asks more of the host. It must answer HTTP Range requests on the `fts.<sha>.pack` with `206 Partial Content` (`Accept-Ranges: bytes`), and serve the pack byte for byte: compressing or re-encoding it on the fly breaks the ranges. Served cross-origin, those requests must pass CORS with `Content-Range` exposed (`Access-Control-Expose-Headers: Content-Range`). Where Range support is uncertain, compile `hybrid`, so a session that meets `RANGE_NOT_SUPPORTED` falls back to the full Database Artifact.

Every installed file is named `dredge-*`. That is what lets a reinstall retire the previous version's content-hashed payloads instead of leaving them to accumulate; nothing else in `output_dir` — the `search.*` database artifacts included — is ever touched.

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

Project vocabulary is defined in `CONTEXT.md`. Use those terms when discussing Dredge internals: Facet, Store Field, Sort Field, Field, Field Role, Record, Database Artifact, Boot, Manifest, Runtime, Compiler, Search Column, Boost, Term Variant (and Variant Group), Query AST, Correction, Fuzzy Form, Proximity, and Suggestion Context.
