/**
 * Pure rules behind the admin tools (Settings → Admin). No database, storage or
 * AI here, so each rule is unit-tested on its own (tests/unit/admin-rules.test.ts).
 */
import { ensureMealTypes, normalizeList } from "@/lib/recipes/normalize";

// ---------------------------------------------------------------------------
// Tidy images
// ---------------------------------------------------------------------------

/** A rendered PDF page, as the importer names it: `<household>/<job>/page-012.jpg`. */
const PAGE_FILE = /^[^/]+\/[^/]+\/page-\d+\.jpg$/;

/** The import folder (`<household>/<job>`) a page belongs to, or null if it isn't one. */
export function jobFolder(path: string | null | undefined): string | null {
  if (!path || !PAGE_FILE.test(path)) return null;
  return path.split("/").slice(0, 2).join("/");
}

/**
 * Which files in an import folder can go: rendered pages that nothing still
 * points at. Anything that isn't a rendered page (the original PDF, say) is
 * never touched.
 */
export function pickPagesToDelete(
  files: Array<{ name: string; size: number }>,
  keep: ReadonlySet<string>,
): Array<{ name: string; size: number }> {
  return files.filter((f) => PAGE_FILE.test(f.name) && !keep.has(f.name));
}

// ---------------------------------------------------------------------------
// Recipe health check
// ---------------------------------------------------------------------------

export const ISSUES = {
  dish_photo: "No dish photo",
  recipe_page: "No recipe page",
  ingredients: "No ingredients",
  instructions: "No instructions",
  tags: "No tags",
  meal_type: "No meal type",
  cuisine: "No cuisine",
  times: "No prep or cook time",
} as const;

export type IssueKey = keyof typeof ISSUES;

export type HealthRow = {
  imagePaths: string[];
  coverImagePath: string | null;
  ingredientCount: number;
  instructionCount: number;
  tags: string[];
  mealTypes: string[];
  cuisines: string[];
  prepTimeMin: number | null;
  cookTimeMin: number | null;
};

/**
 * What a recipe is missing. "Dish photo" is the chosen cover (`image_paths`);
 * "recipe page" is the page it was imported from (`cover_image_path`), the
 * second of the two images every recipe should have.
 */
export function recipeIssues(r: HealthRow): IssueKey[] {
  const out: IssueKey[] = [];
  if (r.imagePaths.length === 0) out.push("dish_photo");
  if (!r.coverImagePath) out.push("recipe_page");
  if (r.ingredientCount === 0) out.push("ingredients");
  if (r.instructionCount === 0) out.push("instructions");
  if (r.tags.length === 0) out.push("tags");
  if (r.mealTypes.length === 0) out.push("meal_type");
  if (r.cuisines.length === 0) out.push("cuisine");
  if (r.prepTimeMin == null && r.cookTimeMin == null) out.push("times");
  return out;
}

// ---------------------------------------------------------------------------
// Fill missing details
// ---------------------------------------------------------------------------

export type DetailFields = {
  tags: string[];
  mealTypes: string[];
  cuisines: string[];
  dietTypes: string[];
  cookingMethods: string[];
  occasions: string[];
  difficulty: string | null;
};

export type AiTags = {
  tags: string[];
  meal_types: string[];
  cuisines: string[];
  diet_types: string[];
  cooking_methods: string[];
  occasions: string[];
  difficulty: string | null;
};

/**
 * The AI's suggestions, but only for fields that are empty now, so nothing
 * anyone typed is ever replaced. Returns just the fields to write (empty object
 * when there is nothing to fill).
 */
export function fillEmptyOnly(current: DetailFields, ai: AiTags): Partial<DetailFields> {
  const patch: Partial<DetailFields> = {};
  // The tagger sometimes leaves `tags` empty but fills the other lists; fall
  // back to those so a recipe still gets something to filter on.
  const aiTags = normalizeList(
    ai.tags.length ? ai.tags : [...ai.cuisines, ...ai.diet_types, ...ai.cooking_methods, ...ai.occasions],
  );
  const tags = current.tags.length ? current.tags : aiTags;
  if (!current.tags.length && aiTags.length) patch.tags = aiTags;
  if (!current.mealTypes.length) patch.mealTypes = ensureMealTypes(ai.meal_types, tags);
  const lists = [
    ["cuisines", ai.cuisines],
    ["dietTypes", ai.diet_types],
    ["cookingMethods", ai.cooking_methods],
    ["occasions", ai.occasions],
  ] as const;
  for (const [field, suggested] of lists) {
    const value = normalizeList(suggested);
    if (!current[field].length && value.length) patch[field] = value;
  }
  if (!current.difficulty && ai.difficulty) patch.difficulty = ai.difficulty;
  return patch;
}

// ---------------------------------------------------------------------------
// Find duplicates
// ---------------------------------------------------------------------------

/** Title reduced to its words, so "Mango & Lime Slice!" matches "mango and lime slice". */
export function duplicateKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Recipes sharing a title, oldest first in each group (the one to keep), groups
 * in title order. A recipe with an empty key never matches anything.
 */
export function findDuplicateGroups<T extends { title: string; createdAt: string }>(rows: T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key = duplicateKey(r.title);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.entries()]
    .filter(([, g]) => g.length > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, g]) => [...g].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
}
