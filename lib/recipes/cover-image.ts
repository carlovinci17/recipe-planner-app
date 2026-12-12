/**
 * Resolve which image to display as the recipe's "cover".
 *
 * Two-track storage:
 *   - `image_paths`         → user-uploaded photos in `recipe-images` bucket
 *   - `cover_image_path`    → AI-generated page preview in `recipe-uploads`
 *
 * User uploads always win. If none, fall back to the AI cover. If neither,
 * return null and the UI shows a placeholder.
 */
export type CoverImageRef = { path: string; bucket: "recipe-images" | "recipe-uploads" };

/**
 * CSS style object for `object-position` based on the recipe's focal point.
 * Defaults to 50%/50% (center crop, same as the historic behavior) when
 * the recipe doesn't have focal coordinates set.
 *
 * Pair with `object-fit: cover` on the `<img>` to keep the focal point
 * visible at any aspect ratio without re-encoding the underlying image.
 */
export function coverObjectPositionStyle(recipe: {
  cover_focal_x?: number | null;
  cover_focal_y?: number | null;
}): { objectPosition: string } {
  const x = clampPct(recipe.cover_focal_x);
  const y = clampPct(recipe.cover_focal_y);
  return { objectPosition: `${x}% ${y}%` };
}

function clampPct(v: number | null | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 50;
  if (v < 0) return 0;
  if (v > 100) return 100;
  return Math.round(v);
}

export function resolveCoverImage(recipe: {
  image_paths: string[] | null;
  cover_image_path: string | null;
}): CoverImageRef | null {
  const userImages = recipe.image_paths ?? [];
  // Legacy data: the old import pipeline used to seed image_paths with the
  // AI page path (which actually lives in recipe-uploads). If image_paths[0]
  // is byte-equal to cover_image_path, it's that artifact — fall through to
  // the cover entry below so the URL gets signed against the right bucket.
  const firstUser = userImages[0];
  if (firstUser && firstUser !== recipe.cover_image_path) {
    return { path: firstUser, bucket: "recipe-images" };
  }
  if (recipe.cover_image_path) {
    return { path: recipe.cover_image_path, bucket: "recipe-uploads" };
  }
  return null;
}

/**
 * Every image a recipe has, in display order: user photos (`image_paths`,
 * recipe-images; the first one is the cover), then the kept import page
 * (`cover_image_path`, recipe-uploads). The gallery and the cover editor both
 * list images this way, so "the cover" is always the first entry.
 */
export function listRecipeImages(recipe: {
  image_paths: string[] | null;
  cover_image_path: string | null;
}): CoverImageRef[] {
  const cover = recipe.cover_image_path;
  const seen = new Set<string>();
  const list: CoverImageRef[] = [];
  for (const p of recipe.image_paths ?? []) {
    // Legacy rows seeded image_paths with the page path itself (see
    // resolveCoverImage); that entry belongs to recipe-uploads, listed below.
    if (!p || seen.has(p) || p === cover) continue;
    seen.add(p);
    list.push({ path: p, bucket: "recipe-images" });
  }
  if (cover && !seen.has(cover)) list.push({ path: cover, bucket: "recipe-uploads" });
  return list;
}

/**
 * Everything the cover editor can make a cover from: the recipe's images
 * (`listRecipeImages`, same order, so the cover is still first) and then the
 * import pages kept around the recipe's own page (`import_page_paths`), where a
 * meal plan's photo of the dish usually is. Not used by the gallery: those
 * pages are raw material for a cover, not pictures of the recipe.
 */
export function listCoverSources(recipe: {
  image_paths: string[] | null;
  cover_image_path: string | null;
  import_page_paths?: string[] | null;
}): CoverImageRef[] {
  const list = listRecipeImages(recipe);
  const seen = new Set(list.map((i) => i.path));
  for (const p of recipe.import_page_paths ?? []) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    list.push({ path: p, bucket: "recipe-uploads" });
  }
  return list;
}

/** A crop selection as percentages (0–100) of the image's width and height. */
export type CropPercent = { x: number; y: number; width: number; height: number };

/**
 * Turn a percentage crop into whole pixels for an image of `width` × `height`,
 * kept inside the image and at least 1px each way.
 */
export function cropRegionPx(
  width: number,
  height: number,
  crop: CropPercent,
): { left: number; top: number; width: number; height: number } {
  const left = Math.min(width - 1, Math.max(0, Math.round((crop.x / 100) * width)));
  const top = Math.min(height - 1, Math.max(0, Math.round((crop.y / 100) * height)));
  return {
    left,
    top,
    width: Math.min(width - left, Math.max(1, Math.round((crop.width / 100) * width))),
    height: Math.min(height - top, Math.max(1, Math.round((crop.height / 100) * height))),
  };
}
