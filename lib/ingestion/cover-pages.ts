import { normalizeTitle } from "@/lib/ingestion/pipeline-helpers";

/**
 * Which import pages a recipe keeps once the import finishes.
 *
 * A recipe's own page becomes its `cover_image_path`, as before. In a meal-plan
 * PDF the photo of the dish is usually on a *different* page, often the one
 * before the recipe, so the pages either side are kept too (`import_page_paths`)
 * for the cover editor to crop from. `persist-recipe` saves them and `cleanup`
 * spares them from deletion; both call this so they can't disagree.
 *
 * Pure — no I/O — so it's unit-tested directly.
 */

/** Pages kept on each side of the recipe's own page. */
export const NEARBY_PAGES = 2;

export function recipePagePaths(
  pageImagePaths: string[],
  /** 1-based page the recipe was read from; null/out of range → the first page. */
  sourcePageIndex: number | null | undefined,
  radius: number = NEARBY_PAGES,
): { cover: string | null; nearby: string[] } {
  if (pageImagePaths.length === 0) return { cover: null, nearby: [] };
  const own =
    sourcePageIndex && sourcePageIndex >= 1 && sourcePageIndex <= pageImagePaths.length
      ? sourcePageIndex - 1
      : 0;
  const nearby: string[] = [];
  const from = Math.max(0, own - radius);
  const to = Math.min(pageImagePaths.length - 1, own + radius);
  for (let i = from; i <= to; i++) if (i !== own) nearby.push(pageImagePaths[i]!);
  return { cover: pageImagePaths[own] ?? null, nearby };
}

/**
 * The 1-based page (counting the job's `page_image_paths`) a recipe came from.
 *
 * Prefer the skim's answer. The skim sees the whole document, so its page
 * numbers count from the first page. The detailed extraction is shown one
 * chunk of pages at a time, and its `source_page_index` counts within that
 * chunk: "page 2" of the chunk holding pages 21-25 is page 22, so taken as-is
 * it pointed the cover at the wrong page. Matched by title; falls back to the
 * extraction's own number when the skim didn't run or named it differently.
 */
export function recipePageIndex(
  recipe: { title: string; source_page_index?: number | null },
  skimRecipes: Array<{ title: string; source_page_index?: number | null }> | null | undefined,
): number | null {
  const key = normalizeTitle(recipe.title);
  const skim = (skimRecipes ?? []).map((s) => ({
    k: normalizeTitle(s.title),
    page: s.source_page_index,
  }));
  // Exact title first; then one title extending the other ("Quiche" vs
  // "Quiche with Garden Salad"), which the two passes often word differently.
  const match =
    skim.find((s) => s.k.length > 0 && s.k === key) ??
    skim.find(
      (s) => s.k.length > 0 && key.length > 0 && (key.startsWith(s.k) || s.k.startsWith(key)),
    );
  return match?.page ?? recipe.source_page_index ?? null;
}
