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
 * shifted by the batch's offset. A recipe that straddles two batches can be
 * listed by both, so titles are de-duplicated, keeping the first (earliest page).
 */
export function mergeSkimBatches(
  batches: Array<{ start: number; end: number; recipes: SkimmedRecipe[] }>,
): SkimmedRecipe[] {
  const seen = new Set<string>();
  const merged: SkimmedRecipe[] = [];
  for (const batch of [...batches].sort((a, b) => a.start - b.start)) {
    const size = batch.end - batch.start;
    for (const r of batch.recipes) {
      const key = normalizeTitle(r.title);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const local = r.source_page_index;
      merged.push({
        ...r,
        // A page number outside the batch is the model misreading; drop it
        // rather than point at another batch's page.
        source_page_index: local && local >= 1 && local <= size ? batch.start + local : null,
      });
    }
  }
  return merged;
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
