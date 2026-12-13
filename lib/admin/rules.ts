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
  photo_mismatch: "Photo may be a different dish",
  page_mismatch: "Page may be a different recipe",
  not_scanned: "Images not scanned yet",
  ingredients: "No ingredients",
  instructions: "No instructions",
  tags: "No tags",
  meal_type: "No meal type",
  cuisine: "No cuisine",
  times: "No prep or cook time",
} as const;

export type IssueKey = keyof typeof ISSUES;

/** What the AI saw in one image (Admin → Scan images). */
export type ImageLabel = {
  photo: boolean;
  ingredients: boolean;
  method: boolean;
  matches: "yes" | "no" | "unsure" | null;
  /**
   * For an image showing ingredients or a method: is that text this recipe's?
   * Missing on labels made before this was checked; those images get rescanned.
   */
  textMatches?: "yes" | "no" | "unsure" | null;
};
export type ImageLabels = Record<string, ImageLabel>;

/** Sources that come from a scanned document, so should have a recipe page image. */
const PAGE_SOURCES = new Set(["pdf", "image", "screenshot", "google_drive"]);

/** The images shown on a recipe (not the nearby pages kept only for cropping). */
export function recipeImages(r: { imagePaths: string[]; coverImagePath: string | null }): string[] {
  return [...new Set([...r.imagePaths, r.coverImagePath].filter((p): p is string => !!p))];
}

export type ImageGroup = "complete" | "photo_only" | "page_only" | "neither";

/** Does this label still need the AI? (never scanned, or scanned before text matching) */
export function needsScan(label: ImageLabel | undefined): boolean {
  if (!label) return true;
  return (label.ingredients || label.method) && label.textMatches === undefined;
}

/**
 * Does the recipe have a photo of THIS dish, and an image of ITS recipe
 * (ingredients or method)? Judged by what the images show once scanned; a
 * photo or page the scan says belongs to a different recipe doesn't count (an
 * import can save the wrong page). Until scanned it falls back to where the
 * images are stored, which is only a guess: older imports kept the dish photo
 * where the recipe page goes.
 */
export function imageStatus(r: {
  imagePaths: string[];
  coverImagePath: string | null;
  imageLabels: ImageLabels;
  sourceKind: string;
}): {
  scanned: boolean;
  photo: boolean;
  page: boolean;
  pageNeeded: boolean;
  mismatch: boolean;
  pageMismatch: boolean;
  group: ImageGroup;
} {
  const images = recipeImages(r);
  const labels = images.map((p) => r.imageLabels[p]).filter((l): l is ImageLabel => !!l);
  const scanned = images.length > 0 && labels.length === images.length;
  const isPage = (l: ImageLabel) => l.ingredients || l.method;
  const photo = scanned ? labels.some((l) => l.photo && l.matches !== "no") : r.imagePaths.length > 0;
  const page = scanned ? labels.some((l) => isPage(l) && l.textMatches !== "no") : !!r.coverImagePath;
  const pageNeeded = PAGE_SOURCES.has(r.sourceKind);
  const mismatch = labels.some((l) => l.photo && l.matches === "no");
  const pageMismatch = labels.some((l) => isPage(l) && l.textMatches === "no");
  const pageOk = page || !pageNeeded;
  const group: ImageGroup = photo && pageOk ? "complete" : photo ? "photo_only" : page ? "page_only" : "neither";
  return { scanned: images.length === 0 || scanned, photo, page, pageNeeded, mismatch, pageMismatch, group };
}

export type HealthRow = {
  imagePaths: string[];
  coverImagePath: string | null;
  imageLabels: ImageLabels;
  sourceKind: string;
  ingredientCount: number;
  instructionCount: number;
  tags: string[];
  mealTypes: string[];
  cuisines: string[];
  prepTimeMin: number | null;
  cookTimeMin: number | null;
};

/** What a recipe is missing. A recipe typed in or from a website needs no recipe page. */
export function recipeIssues(r: HealthRow): IssueKey[] {
  const img = imageStatus(r);
  const out: IssueKey[] = [];
  if (!img.photo) out.push("dish_photo");
  if (img.pageNeeded && !img.page) out.push("recipe_page");
  if (img.mismatch) out.push("photo_mismatch");
  if (img.pageMismatch) out.push("page_mismatch");
  if (!img.scanned) out.push("not_scanned");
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

// ---------------------------------------------------------------------------
// Suggest covers
// ---------------------------------------------------------------------------

/** Smallest crop worth using, as a percentage of the page each way. */
const MIN_COVER_PCT = 8;

/**
 * Turn the AI's box into a crop that fits the page, or null when it is too
 * small to be a real photo (the model sometimes boxes an icon or returns 0s).
 */
export function normalizeCoverBox(
  box: { x: number; y: number; width: number; height: number } | null,
): { x: number; y: number; width: number; height: number } | null {
  if (!box) return null;
  const x = Math.min(100, Math.max(0, box.x));
  const y = Math.min(100, Math.max(0, box.y));
  const width = Math.min(100 - x, Math.max(0, box.width));
  const height = Math.min(100 - y, Math.max(0, box.height));
  if (width < MIN_COVER_PCT || height < MIN_COVER_PCT) return null;
  return { x, y, width, height };
}

/** A recipe's import pages in page order, each once (recipe page first if tied). */
export function coverCandidatePages(coverImagePath: string | null, importPagePaths: string[]): string[] {
  return [...new Set([coverImagePath, ...importPagePaths].filter((p): p is string => !!p))].sort();
}

/**
 * Tighten the AI's box to the photo itself. The model finds the right photo
 * but its box often takes in white page or a line of text at the edges. On a
 * greyscale copy of the page, a row (or column) belongs to the photo when most
 * of its pixels inside the box aren't page-white; text on white is mostly
 * white. Keeps the longest run of photo rows (bridging tiny gaps), then does
 * the same for columns. Free: no AI, just the pixels. Falls back to the box
 * when the result would be too small to trust.
 */
export function tightenToPhoto(
  gray: Uint8Array | Buffer,
  width: number,
  height: number,
  box: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const WHITE = 245; // brighter than this counts as blank page
  const PHOTO_SHARE = 0.4; // share of non-white pixels that makes a row/column "photo"
  const x0 = Math.floor((box.x / 100) * width);
  const y0 = Math.floor((box.y / 100) * height);
  const x1 = Math.min(width, Math.ceil(((box.x + box.width) / 100) * width));
  const y1 = Math.min(height, Math.ceil(((box.y + box.height) / 100) * height));

  const share = (from: number, to: number, at: (i: number) => number) => {
    let n = 0;
    for (let i = from; i < to; i++) if (at(i) < WHITE) n++;
    return to > from ? n / (to - from) : 0;
  };
  const longestRun = (flags: boolean[], gap: number): [number, number] | null => {
    let best: [number, number] | null = null;
    let start = -1;
    let lastOn = -1;
    for (let i = 0; i <= flags.length; i++) {
      const on = i < flags.length && flags[i];
      if (on) {
        if (start < 0 || i - lastOn > gap + 1) start = i;
        lastOn = i;
        if (!best || lastOn - start > best[1] - best[0]) best = [start, lastOn];
      }
    }
    return best;
  };

  const rows = Array.from({ length: y1 - y0 }, (_, r) =>
    share(x0, x1, (c) => gray[(y0 + r) * width + c]!) >= PHOTO_SHARE,
  );
  const rowRun = longestRun(rows, Math.ceil(height * 0.02));
  if (!rowRun) return box;
  const top = y0 + rowRun[0];
  const bottom = y0 + rowRun[1] + 1;
  const cols = Array.from({ length: x1 - x0 }, (_, c) =>
    share(top, bottom, (r) => gray[r * width + x0 + c]!) >= PHOTO_SHARE,
  );
  const colRun = longestRun(cols, Math.ceil(width * 0.02));
  if (!colRun) return box;
  const left = x0 + colRun[0];
  const right = x0 + colRun[1] + 1;

  const tight = {
    x: (left / width) * 100,
    y: (top / height) * 100,
    width: ((right - left) / width) * 100,
    height: ((bottom - top) / height) * 100,
  };
  // Don't trust a result that threw away most of the AI's box.
  if (tight.width * tight.height < 0.35 * box.width * box.height) return box;
  return tight;
}
