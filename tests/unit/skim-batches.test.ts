import { describe, it, expect } from "vitest";
import { mapWithLimit, mergeSkimBatches, skimBatches } from "@/lib/ingestion/skim-batches";

const r = (title: string, page: number | null) => ({
  title,
  summary: `${title} summary`,
  source_page_index: page,
});

describe("skimBatches", () => {
  it("covers every page exactly once, in order", () => {
    expect(skimBatches(25, 10)).toEqual([
      { start: 0, end: 10 },
      { start: 10, end: 20 },
      { start: 20, end: 25 },
    ]);
  });

  it("keeps a short document in one batch", () => {
    expect(skimBatches(3, 10)).toEqual([{ start: 0, end: 3 }]);
  });

  it("returns no batches for no pages", () => {
    expect(skimBatches(0)).toEqual([]);
  });
});

describe("mergeSkimBatches", () => {
  it("turns each batch's own page numbers into document page numbers", () => {
    const merged = mergeSkimBatches([
      { start: 0, end: 10, recipes: [r("Soup", 2)] },
      { start: 10, end: 20, recipes: [r("Salad", 3)] },
    ]);
    expect(merged.map((m) => [m.title, m.source_page_index])).toEqual([
      ["Soup", 2],
      ["Salad", 13],
    ]);
  });

  it("keeps the first copy of a recipe listed by two batches", () => {
    const merged = mergeSkimBatches([
      { start: 10, end: 20, recipes: [r("Chicken Larb", 1)] },
      { start: 0, end: 10, recipes: [r("Chicken  larb!", 10)] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.source_page_index).toBe(10);
  });

  it("prefers a recipe's own page over an overview page that names every dish", () => {
    // Page 3 is the weekly plan naming all three; each also has its own page.
    const merged = mergeSkimBatches([
      {
        start: 0,
        end: 10,
        recipes: [r("Soup", 3), r("Steak", 3), r("Tart", 3), r("Soup", 8)],
      },
      { start: 10, end: 20, recipes: [r("Steak", 4), r("Tart", 6)] },
    ]);
    expect(merged.map((m) => [m.title, m.source_page_index])).toEqual([
      ["Soup", 8],
      ["Steak", 14],
      ["Tart", 16],
    ]);
  });

  it("prefers a known page over an unknown one", () => {
    const merged = mergeSkimBatches([
      { start: 0, end: 10, recipes: [r("Soup", null)] },
      { start: 10, end: 20, recipes: [r("Soup", 2)] },
    ]);
    expect(merged[0]!.source_page_index).toBe(12);
  });

  it("drops a page number that falls outside its batch", () => {
    const merged = mergeSkimBatches([{ start: 30, end: 35, recipes: [r("Tart", 9)] }]);
    expect(merged[0]!.source_page_index).toBeNull();
  });
});

describe("mapWithLimit", () => {
  it("never runs more than the limit at once, and keeps order", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((res) => setTimeout(res, 5 * (8 - n)));
      running--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);
    expect(peak).toBe(3);
  });
});
