# Dredge

Client-side search for very large static websites: a Python compiler turns rendered HTML into a SQLite FTS5 database shipped as a static asset, queried entirely in the browser by a SQLite-WASM worker.

## Language

**Facet**:
A field extracted per page that is indexed, filterable, and countable at query time. Every facet costs index bytes in the shipped database.
_Avoid_: filter field, metadata

**Store Field**:
A field extracted per page that is carried into search results but never indexed, filtered, or counted. Scalars only.
_Avoid_: result-only facet, display field

**Field**:
The umbrella for facets and store fields. All fields share one namespace; a name collision between `facets` and `store_fields` is a config error.

**Sort Field**:
A field a Record carries only to be ordered by: indexed for sorting, never filtered, counted, or searched.

**Field Role**:
Whether a field is a `facet`, `store` or `sort` field, recorded in the shipped database's `dredge_fields` table so the runtime enforces it.

**Record**:
One line of a `jsonl` source: a document already split into Search Column text, Facets, Sort Fields and Store Fields, compiled without HTML extraction.

**Database Artifact**:
The single SQLite database Dredge ships in `full` Delivery Mode (body FTS included). A cold visitor downloads, verifies, and persists it to OPFS; a warm visitor reopens the OPFS copy directly. When OPFS is unavailable or over quota it opens in WASM memory for that session instead.
_Avoid_: hot tier, full tier, shard

**Boot Brain**:
The compact SQLite database (`brain.<sha>.db.br`) shipped in `lazy` or `hybrid` Delivery Mode: the same schema, `documents`, Facet and Sort Field indexes, `dredge_*` metadata tables, and FTS5 routing tree (`documents_fts_idx`, `dlidx`), with all FTS5 leaf blocks removed. As searches run, hydrated leaf blocks are written into the visitor's OPFS copy (tracked in `dredge_hydrated_chunks`) so warm visits reuse them.
_Avoid_: hot tier, metadata db

**Pack Artifact**:
The single static file (`fts.<sha>.pack`) shipped alongside a Boot Brain, holding Brotli-compressed chunks of FTS5 leaf blocks (and, under `vocab: "split"`, held-back single-document vocabulary buckets). The Runtime fetches coalesced slices on demand via HTTP `Range` (`206 Partial Content`). Must be served byte for byte without transport `Content-Encoding`.
_Avoid_: shard, bundle

**Delivery Mode**:
How a compiled site delivers its index: `full` (default, single Database Artifact under `manifest_version` 1), `lazy` (Boot Brain, front-coded vocabulary, offsets, and Pack Artifact under `manifest_version` 2), or `hybrid` (both, letting the client pick via `delivery` and falling back to `full` on `RANGE_NOT_SUPPORTED`).

**Boot**:
The worker bringing the database up on `init`: fetch the Manifest, then either open the cached OPFS copy (warm) or download → decompress → verify → persist → open (cold), emitting status up to `ready`. In `lazy` Delivery Mode, Boot downloads and verifies the Boot Brain, front-coded vocabulary, chunk offsets, and optional split-vocabulary index instead of the full Database Artifact.

**Manifest**:
`search-manifest.json` — the small, always-fetched JSON describing the current deployment (file names, sha256 hashes, sizes, schema version, and — at `manifest_version` 2 — the `delivery` mode and `lazy` artifact section).

**Runtime**:
The browser-side library: worker (SQLite WASM + OPFS) plus the thin client that owns it.

**Compiler**:
The Python CLI (`dredge compile`) that extracts, ingests, indexes, and packages a site into the database artifact.

**Search Column**:
A named, independently weighted full-text column of the Database Artifact's index. `title` and `body` always exist; naming a `search_fields` entry adds another, lifting its text out of the shared body. The columns and their bm25 weights live in the artifact's `dredge_search_columns` table, so the runtime holds no ranking constants of its own.
_Avoid_: search field, FTS field.

**Boost**:
A multiplier a site declares over one of its scalar Facets, applied to the relevance ordering of the pages that Facet's value names. Two shapes: a multiplier per value, or a recency curve over a `date` Facet. Boosts multiply rather than add — bm25 ranks are negative — and order pages within a band, never across one: a page reached only through a Term Variant is never lifted above a page holding the reader's own word. They ship in the artifact's `dredge_boosts` table.
_Avoid_: score, ranking factor — a boost changes order, not what a hit reports as its `score`.

**Term Variant**:
A compiled equivalence between two surface forms in the corpus, so that a query for one matches the other. A **Variant Group** is the full set a term belongs to. Groups are derived at build time from the index's own terms and written to `dredge_term_variants`, keyed on the surface form so search never stems in the browser. The client exports `stemVariant` only for pages matching text themselves.
_Avoid_: stem, synonym, correction — the first two are *sources* of term variants, and a correction is a query-time guess at a word the index does not hold at all.

**Query AST**:
The parsed representation of what a reader typed, owned by the Runtime and the only thing permitted to emit an FTS5 match expression. Anything the parser rejects degrades to the all-terms reading of the raw input, so a reader never sees a syntax error.
_Avoid_: match expression, query string — the first is what the AST emits, the second is what it parses.

**Correction**:
A term the index holds, within the correction edit-distance bound of a word the reader typed that the index does not hold, appearing in at least two documents, and not outnumbered by more than a hundred to one by the commonest candidate for the same word. Distance is Damerau-Levenshtein, so two letters in the wrong order are one edit. Corrections are computed at query time from the vocabulary view; nothing about them ships in the artifact, and `correct: false` on a search turns them off. A document reached only through one lands in band 2.
_Avoid_: fuzzy match, typo fix

**Fuzzy Form**:
A term the index holds within Elasticsearch's `AUTO` edit distance of any wideable term the reader typed, sharing its first two code points, whether or not the index holds the typed term. Opt-in per search with `fuzzy: true`, unfiltered by document frequency so a corpus's own misreadings of a word are reached, and never reported as a Correction. A document reached only through one lands in band 2.
_Avoid_: correction — a correction guesses at a word the index lacks; a fuzzy form widens one it may hold.

**Proximity**:
How close a query's bare words sit on a page, ordering hits within a band: 0 adjacent and in the order typed with the last word in full, 1 all within one run of words, 2 otherwise. Ordering only, like banding.
_Avoid_: phrase boost, slop

**Suggestion Context**:
The rest of a reader's query, and their filters, supplied with a `suggest` request so that every suggestion returned is verified to co-occur with it.
