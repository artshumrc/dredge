import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const runtimeRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(runtimeRoot, "..");
const fixtureRoot = resolve(runtimeRoot, "test-fixtures");
const configPath = resolve(fixtureRoot, "dredge.config.json");

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

// Pages carrying the Variant Group pairs the runtime's widening tests need. The
// synthetic corpus has one surface form per word, so no group can form in it;
// each vocabulary here is disjoint from the generator's so these pages join no
// existing query's results. Every word a query widens across must appear in the
// corpus, because generated groups are read out of the index's own terms.
const VARIANT_PAGES = [
  {
    slug: "plate-negatives",
    title: "Glass Plate Negatives",
    // Reached from `photographs` only through its Variant Group.
    body: "A single photograph of the northern chamber survives on glass.",
  },
  {
    slug: "chamber-survey",
    title: "Chamber Survey Notes",
    // The one page holding `photographs` itself, and only in its body: bm25
    // scores it below the title match below, so exact-before-variant ordering
    // is what has to put it first.
    body: "The survey register lists photographs held in the chamber.",
  },
  {
    slug: "photographed-chambers",
    // The boosted category, and the best bm25 of the three: even multiplied it
    // must stay behind the exact-form page, so this is what proves a boost
    // cannot reorder across a band.
    category: "collection",
    title: "Photographed Chambers Photographed Again",
    body: "Photographed chambers are photographed once more each season.",
  },
  {
    slug: "excavation-register",
    title: "Excavation Register",
    body: "The excavation register names every trench.",
  },
  {
    slug: "trench-notes",
    title: "Trench Notes",
    body: "Each trench was excavated in stages.",
  },
  {
    slug: "ramesses-inscription",
    title: "Ramesses Inscription",
    body: "The inscription names Ramesses.",
  },
  {
    slug: "cheops-plateau",
    title: "Cheops Plateau",
    body: "Notes on the plateau of Cheops.",
  },
];

// Pages the Search Column tests rank. `ledger` sits in the catalog Search
// Column of one and in the body of the other, so the only thing that can order
// them is the weight the config gives each column.
const SEARCH_COLUMN_PAGES = [
  {
    slug: "storeroom-inventory",
    title: "Storeroom Inventory",
    catalog: "ledger",
    body: "An inventory of vessels held in the northern storeroom.",
  },
  {
    slug: "field-diary",
    title: "Field Diary",
    catalog: "diaryset",
    body: "A ledger was kept beside the trench through the season.",
  },
];

// Pages the boost tests order, on two words the generator's vocabulary does not
// hold so each query's match set is these pages alone. `canopic` sits in both
// bodies of the first pair, more often and in less text on the unboosted page,
// so bm25 alone puts that page first and only the category multiplier can
// invert it. The second pair is word-for-word identical apart from its
// `revised` date, so bm25 ties them and the recency curve is all that is left
// to separate them. Their slugs order the older page first, so the document
// id the unboosted tie falls to is the reverse of what the curve produces.
const BOOST_PAGES = [
  {
    slug: "canopic-index",
    title: "Register Index Alpha",
    body: "The canopic canopic register lists each name.",
  },
  {
    slug: "canopic-fragments",
    category: "collection",
    title: "Register Index Beta",
    body:
      "The fragment register notes a canopic jar cut in relief beside the " +
      "northern wall and again along the southern corridor of the shaft.",
  },
  {
    slug: "shabti-superseded",
    revised: "2010-03-01",
    title: "Shabti Notes Superseded",
    body: "The shabti carries a scribal note.",
  },
  {
    slug: "shabti-updated",
    revised: "2024-03-01",
    title: "Shabti Notes Updated",
    body: "The shabti carries a scribal note.",
  },
];

// Pages the proximity tests order for `gilded barque harbour`. bm25 and the
// category boost both favour the page holding the words furthest apart, its
// title carrying two of them, so proximity alone can put the reader's phrase
// first and the words in a short run, out of order, second.
const PROXIMITY_PAGES = [
  {
    slug: "barque-phrase",
    title: "Mooring Log Kestrel",
    body:
      "Among the moorings lay a gilded barque harbour pilots towed past the ferry " +
      "landing at dawn while porters counted bales of linen and jars of oil.",
  },
  {
    slug: "barque-near",
    title: "Mooring Log Heron",
    body: "The harbour sheltered one barque that a guild later gilded.",
  },
  {
    slug: "barque-apart",
    category: "collection",
    title: "Gilded Barque",
    // The body repeats the title, so the run of words keeps them from `harbour`.
    body:
      "It remained moored for many long seasons beside the old brick quay while " +
      "the river rose and fell before it reached a harbour.",
  },
  // `copper kiln vent` as typed, and with its last word extended; bm25 favours
  // the extended one, whose title holds it.
  {
    slug: "vent-exact",
    title: "Firing Record",
    body:
      "Behind the yard a copper kiln vent was fired through a long account of " +
      "repairs and their many delays.",
  },
  {
    slug: "vent-extended",
    title: "Copper Kiln Vents",
    body: "Three were fired.",
  },
  // `crews of 1954 regatta`, whose `of 1954` reads as a catalogue identifier, as
  // typed and scattered across the title bm25 favours.
  {
    slug: "regatta-exact",
    title: "Rowing Record",
    body: "Rowing crews of 1954 regatta fame trained beside the boathouse each morning.",
  },
  {
    slug: "regatta-scattered",
    title: "Regatta Crews",
    body: "Of 1954 there is little to tell about the boathouse or the oars.",
  },
];

// Pages the fuzzy tests widen to: an in-vocabulary word beside the corpus's own
// misreadings of it, one edit away, two edits away, and one edit away in a
// leading character fuzzy widening keeps fixed.
const FUZZY_PAGES = [
  { slug: "colonnade-plan", title: "Court Plan", body: "The colonnade fronts the eastern court." },
  { slug: "colonnade-misread", title: "Court Misread", body: "The colonnadc fronts the eastern court." },
  { slug: "colonnade-smudged", title: "Court Smudged", body: "The cnlonnade fronts the eastern court." },
  { slug: "colonnade-twice", title: "Court Twice", body: "The colonnade, a colonnadc, fronts the court." },
  { slug: "ivory-comb", title: "Comb Kept", body: "An ivory comb." },
  { slug: "ivory-misread", title: "Comb Misread", body: "An ivorv comb." },
  { slug: "ivory-garbled", title: "Comb Garbled", body: "An ivqrv comb." },
];

// Pages the highlighting tests mark. The diacritic is the point: the index folds
// it away, so a mark computed on the folded text has to be reported back in the
// offsets of the title as returned.
const HIGHLIGHT_PAGES = [
  {
    slug: "cafe-ostraka",
    title: "Café Notes on Ostraka",
    body: "Notes taken beside the café.",
  },
];

// Declared synonym groups: neither pair shares a stem, so only config can put
// them in one group. They are also the two groups whose members need no corpus
// presence — `ramses` and `khufu` are on no page in the fixture.
const SYNONYM_GROUPS = [
  ["ramses", "ramesses"],
  ["khufu", "cheops"],
];

function fixturePage({
  title,
  body,
  catalog = "variantset",
  category = "publication",
  revised,
}) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>${title}</title>
    <meta name="description" content="${title}.">
  </head>
  <body>
    <main
      data-dredge-category="${category}"
      data-dredge-year="2024"
      data-dredge-rating="1.00"
      data-dredge-featured="false"
      data-dredge-published="2024-01-01"
      data-dredge-image="/images/variant.jpg"
      data-dredge-catalog="${catalog}"
      ${revised ? `data-dredge-revised="${revised}"` : ""}
    >
      <h1>${title}</h1>
      <p>${body}</p>
    </main>
  </body>
</html>
`;
}

async function addFixturePages(root) {
  for (const [dir, pages] of [
    ["variants", VARIANT_PAGES],
    ["highlight", HIGHLIGHT_PAGES],
    ["search-columns", SEARCH_COLUMN_PAGES],
    ["boosts", BOOST_PAGES],
    ["proximity", PROXIMITY_PAGES],
    ["fuzzy", FUZZY_PAGES],
  ]) {
    const pageDir = resolve(root, "site", dir);
    await mkdir(pageDir, { recursive: true });
    for (const page of pages) {
      await writeFile(resolve(pageDir, `${page.slug}.html`), fixturePage(page), "utf8");
    }
  }
  const rootConfigPath = resolve(root, "dredge.config.json");
  const config = JSON.parse(await readFile(rootConfigPath, "utf8"));
  config.synonym_groups = SYNONYM_GROUPS;
  // The synthetic config folds the catalog attribute into the body; naming it
  // promotes it to a Search Column, and the weight is what the ranking tests
  // read back out of the artifact.
  config.search_fields = [{ source: "data-dredge-catalog", name: "catalog" }];
  config.search_weights = { catalog: 30.0 };
  // A date Facet only the boost pages carry, so the recency curve below lifts
  // those two pages and leaves every other test's ordering exactly as it was.
  config.facets.revised = { type: "date", source: "data-dredge-revised" };
  config.boosts = {
    category: { values: { collection: 8.0 } },
    revised: { recency: { max: 3.0, half_life_days: 730 } },
  };
  await writeFile(rootConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return config;
}

await rm(fixtureRoot, { recursive: true, force: true });
run("uv", ["run", "dredge", "synth", fixtureRoot, "--count", "50", "--seed", "7"]);
await addFixturePages(fixtureRoot);
run("uv", [
  "run",
  "dredge",
  "compile",
  "--config",
  configPath,
  "--brotli-quality",
  "1",
]);

// Lazy delivery fixtures: a corpus large enough to span many FTS5 leaf blocks,
// compiled once per delivery mode, one leaf block per chunk.
const lazyRoot = resolve(fixtureRoot, "lazy");
run("uv", ["run", "dredge", "synth", lazyRoot, "--count", "400", "--seed", "7"]);
const lazyConfig = await addFixturePages(lazyRoot);
for (const [outputDir, delivery] of [
  ["full", { mode: "full" }],
  ["lazy", { mode: "lazy", vocab: "full", chunk_blocks: 1 }],
  ["lazy-split", { mode: "lazy", vocab: "split", chunk_blocks: 1 }],
]) {
  const deliveryConfigPath = resolve(lazyRoot, `dredge.${outputDir}.config.json`);
  const config = { ...lazyConfig, output_dir: outputDir, delivery };
  await writeFile(deliveryConfigPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  run("uv", ["run", "dredge", "compile", "--config", deliveryConfigPath, "--brotli-quality", "1"]);
}

console.log(`fixture: ${fixtureRoot}`);
