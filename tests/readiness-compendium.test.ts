import assert from "node:assert/strict";
import test from "node:test";
import type { Title } from "../packages/core/catalog";
import { bookDecision, bookOffer } from "../packages/core/book-acquisition";
import { decide, type Hit, type Target } from "../packages/core/selection";
import { validateVerifiedEditionCatalog } from "../packages/core/verified-editions";

const glass: Title = {
  id: "comic:glass-meridian-2024",
  name: "Glass Meridian",
  year: 2024,
  kind: "comic",
  aliases: [],
  finished: true,
  released: 8,
};
const target: Target = { data: glass, season: 1, units: [1, 2, 3, 4, 5, 6, 7, 8] };

function release(ref: string, name: string, extra: Partial<Hit> = {}): Hit {
  return {
    provider: "getcomics",
    ref,
    name,
    issuer: "Synthetic Fan Label",
    mirrors: ["pixeldrain:synthetic-" + ref.replace(/\W/g, "")],
    bytes: 1000,
    ...extra,
  };
}

const first = release(
  "/synthetic/glass-meridian-compendium-1/",
  "Glass Meridian (2024) Compendium Vol. 1 #1-4",
);
const second = release(
  "/synthetic/glass-meridian-compendium-2/",
  "Glass Meridian (2024) Compendium Vol. 2 #5-8",
);
const catalog = validateVerifiedEditionCatalog({
  version: 1,
  updated: "2025-02-15",
  sources: [
    {
      id: "glass-publisher",
      role: "publisher",
      publisher: "Synthetic Press",
      url: "https://press.example.invalid/glass",
      checked: "2025-02-15",
    },
    {
      id: "glass-collected",
      role: "collected-edition",
      publisher: "Synthetic Press",
      url: "https://press.example.invalid/glass",
      checked: "2025-02-15",
    },
  ],
  series: [
    {
      title: glass.id,
      name: glass.name,
      year: glass.year,
      kind: "comic",
      provenance: ["glass-publisher", "glass-collected"],
      checked: "2025-02-15",
      editions: [
        {
          id: "glass-compendium-1",
          format: "collection",
          collection: "compendium",
          volume: 1,
          language: "en",
          quality: 76,
          start: 1,
          end: 4,
          released: "2024-12-10",
        },
        {
          id: "glass-compendium-2",
          format: "collection",
          collection: "compendium",
          volume: 2,
          language: "en",
          quality: 76,
          start: 5,
          end: 8,
          released: "2024-12-10",
        },
      ],
    },
  ],
});

test("ordinary title has two distinct separately mapped synthetic compendiums", () => {
  const firstTarget: Target = { ...target, units: [1, 2, 3, 4] };
  const secondTarget: Target = { ...target, units: [5, 6, 7, 8] };
  const [firstVerdict] = decide(firstTarget, [first], catalog);
  const [secondVerdict] = decide(secondTarget, [second], catalog);
  const firstOffer = bookOffer(firstTarget, first, firstVerdict, false, catalog);
  const secondOffer = bookOffer(secondTarget, second, secondVerdict, false, catalog);
  assert.ok(firstOffer?.plan.volume);
  assert.ok(secondOffer?.plan.volume);
  assert.deepEqual(firstOffer.plan.coverage, [1, 2, 3, 4]);
  assert.deepEqual(secondOffer.plan.coverage, [5, 6, 7, 8]);
  assert.equal(firstOffer.plan.volume.number, 1);
  assert.equal(secondOffer.plan.volume.number, 2);
  assert.equal(bookDecision(firstTarget, firstVerdict, catalog).outcome, "review");
  assert.equal(bookDecision(secondTarget, secondVerdict, catalog).outcome, "review");
});

test("wrong series and wrong year stay rejected", () => {
  const partial: Target = { ...target, units: [1, 2, 3, 4] };
  for (const candidate of [
    release("/synthetic/wrong-title/", "Other Meridian (2024) Compendium Vol. 1 #1-4"),
    release("/synthetic/wrong-year/", "Glass Meridian (2019) Compendium Vol. 1 #1-4"),
  ]) {
    const [verdict] = decide(partial, [candidate]);
    assert.equal(bookOffer(partial, candidate, verdict), undefined);
    assert.equal(bookDecision(partial, verdict).outcome, "reject");
  }
});

test("single-subset offers expose coverage for independently requested units", () => {
  for (const [candidate, units, expected] of [
    [first, [1, 2, 3, 4], [1, 2, 3, 4]],
    [second, [5, 6, 7, 8], [5, 6, 7, 8]],
  ] as const) {
    const subset: Target = { ...target, units: [...units] };
    const [verdict] = decide(subset, [candidate]);
    const offer = bookOffer(subset, candidate, verdict);
    assert.ok(offer?.plan.volume);
    assert.deepEqual(offer.plan.coverage, expected);
    assert.deepEqual(bookDecision(subset, verdict).units, expected);
  }
});

test("full-target compendium offers retain their exact bounded coverage", () => {
  for (const [candidate, expected] of [
    [first, [1, 2, 3, 4]],
    [second, [5, 6, 7, 8]],
  ] as const) {
    const [verdict] = decide(target, [candidate], catalog);
    const offer = bookOffer(target, candidate, verdict, false, catalog);
    assert.ok(offer?.plan.volume);
    assert.deepEqual(offer.plan.coverage, expected);
    assert.equal(bookDecision(target, verdict, catalog).outcome, "review");
  }
});

test("both collections suppress covered individual issue candidates on full request", () => {
  const singles = target.units.map((unit) =>
    release(`/synthetic/glass-meridian-issue-${unit}/`, `Glass Meridian (2024) #${unit}`),
  );
  for (const [label, hits] of [
    ["original", [...singles, first, second]],
    ["reversed", [second, first, ...singles.slice().reverse()]],
  ] as const) {
    const rows = decide(target, [...hits], catalog);
    const refs = rows
      .filter((row) => row.hit === first || row.hit === second)
      .map((row) => row.hit.ref)
      .sort();
    assert.deepEqual(refs, [first.ref, second.ref].sort(), label);
    assert.equal(new Set(refs).size, 2, label);
    assert.deepEqual(
      rows.filter((row) => singles.includes(row.hit) && row.outcome !== "reject").map((row) => row.hit),
      [],
      label,
    );
  }
});

test("listing-only partial compendiums do not authorize or hide covered singles", () => {
  const singles = target.units.map((unit) =>
    release(`/synthetic/unverified-issue-${unit}/`, `Glass Meridian (2024) #${unit}`),
  );
  const rows = decide(target, [first, second, ...singles]);
  const collections = rows.filter((row) => row.hit === first || row.hit === second);
  assert.equal(collections.length, 2);
  assert.ok(collections.every((row) => !bookOffer(target, row.hit, row)?.plan.volume));
  assert.ok(collections.every((row) => bookDecision(target, row).outcome === "reject"));
  const ordinary = rows.filter((row) => singles.includes(row.hit));
  assert.equal(ordinary.length, 8);
  assert.ok(ordinary.every((row) => row.outcome === "review"));
});
