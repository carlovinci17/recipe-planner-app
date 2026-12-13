import "server-only";
import type { SkimmedRecipe } from "@/lib/ai/schemas";
import { normalizeTitle } from "@/lib/ingestion/pipeline-helpers";

/**
 * Pages per skim request. One request carrying every page of a 40-page meal
 * plan ran past the 240-second limit on requests into Azure Container Apps,
 * and a 72-page one was refused outright (vision APIs cap images per request).
 * Ten keeps each request small and quick; the batches run side by side.
 */
export const SKIM_BATCH_PAGES = 10;

/** How many batch requests run at once — enough to finish fast, few enough not to hit rate limits. */
export const SKIM_CONCURRENCY = 4;

/** Split `pageCount` pages into consecutive [start, end) batches. */
export function skimBatches(
  pageCount: number,
  size: number = SKIM_BATCH_PAGES,
): Array<{ start: number; end: number }> {
  const batches: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < pageCount; start += size) {
    batches.push({ start, end: Math.min(start + size, pageCount) });
  }
  return batches;
}

/**
 * Merge per-batch skim results into one list for the whole document.
 *
 * Each batch numbers its pages from 1, so a recipe's `source_page_index` is
 * shifted by the batch's offset.
 *
 * A title can be listed twice: a recipe that straddles two batches, or — the
 * costly case — a meal plan's weekly overview page, which names every dish,
 * listed alongside the dish's real page. Keeping the earliest page picked the
 * overview, so "Import" deep-read a page with no recipe on it and the job
 * ended "No recipes found" (Meal Plan 66, 65 and a kids' guide, 2026-12-13).
 * So a duplicate keeps the entry whose page lists the fewest recipes: a real
 * recipe page holds one or two, an overview holds them all. Ties keep the
 * earlier page. The list stays in first-seen order.
 */
export function mergeSkimBatches(
  batches: Array<{ start: number; end: number; recipes: SkimmedRecipe[] }>,
): SkimmedRecipe[] {
  const entries: SkimmedRecipe[] = [];
  for (const batch of [...batches].sort((a, b) => a.start - b.start)) {
    const size = batch.end - batch.start;
    for (const r of batch.recipes) {
      const local = r.source_page_index;
      entries.push({
        ...r,
        // A page number outside the batch is the model misreading; drop it
        // rather than point at another batch's page.
        source_page_index: local && local >= 1 && local <= size ? batch.start + local : null,
      });
    }
  }

  const perPage = new Map<number, number>();
  for (const e of entries) {
    if (e.source_page_index) {
      perPage.set(e.source_page_index, (perPage.get(e.source_page_index) ?? 0) + 1);
    }
  }
  // Unknown page ranks last, so any real page beats it.
  const crowding = (e: SkimmedRecipe) =>
    e.source_page_index ? perPage.get(e.source_page_index)! : Number.POSITIVE_INFINITY;

  const byTitle = new Map<string, SkimmedRecipe>();
  for (const e of entries) {
    const key = normalizeTitle(e.title);
    if (!key) continue;
    const kept = byTitle.get(key);
    if (!kept || crowding(e) < crowding(kept)) byTitle.set(key, e);
  }
  return [...byTitle.values()];
}

/** Run `fn` over `items` with at most `limit` in flight, keeping input order. */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
