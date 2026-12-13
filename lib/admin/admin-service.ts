import "server-only";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ingestionJobs, recipes } from "@/lib/db/schema";
import { ingestionStorage } from "@/lib/ingestion/storage";
import { blobStorage } from "@/lib/storage/blob";
import { scanRecipeImage, suggestCover, tagRecipe } from "@/lib/ai/recipe-extraction";
import { recipeService } from "@/lib/services/recipe-service";
import { getRecipeForTagging } from "@/lib/ingestion/persist-recipe";
import { logger } from "@/lib/logger";
import {
  coverCandidatePages,
  fillEmptyOnly,
  findDuplicateGroups,
  imageStatus,
  needsScan,
  recipeImages,
  jobFolder,
  normalizeCoverBox,
  tightenToPhoto,
  pickPagesToDelete,
  recipeIssues,
  type ImageGroup,
  type ImageLabel,
  type ImageLabels,
  type IssueKey,
} from "./rules";

/**
 * The work behind Settings → Admin. Every function takes the household and
 * scopes every query to it. The calling server action has already checked the
 * user owns that household; these use the server's own database connection
 * because the tidy-up has to see every reference to a file, whoever made it.
 *
 * `lib/db` is imported inside each function so `next build` can load this file
 * without a database URL (same as lib/ingestion/persist-recipe).
 */
async function getDb() {
  return (await import("@/lib/db")).db;
}

// ---------------------------------------------------------------------------
// Recipe health check
// ---------------------------------------------------------------------------

export type HealthEntry = { id: string; title: string; status: string; issues: IssueKey[]; group: ImageGroup };
export type HealthReport = { entries: HealthEntry[]; groups: Record<ImageGroup, number>; unscanned: number };

export async function healthCheck(householdId: string): Promise<HealthReport> {
  const db = await getDb();
  const rows = await db
    .select({
      id: recipes.id,
      title: recipes.title,
      status: recipes.status,
      imagePaths: recipes.imagePaths,
      coverImagePath: recipes.coverImagePath,
      imageLabels: recipes.imageLabels,
      sourceKind: recipes.sourceKind,
      tags: recipes.tags,
      mealTypes: recipes.mealTypes,
      cuisines: recipes.cuisines,
      prepTimeMin: recipes.prepTimeMin,
      cookTimeMin: recipes.cookTimeMin,
      ingredientCount: sql<number>`(select count(*)::int from recipe_ingredients i where i.recipe_id = "recipes"."id")`,
      instructionCount: sql<number>`(select count(*)::int from recipe_instructions s where s.recipe_id = "recipes"."id")`,
    })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), isNull(recipes.archivedAt)))
    .orderBy(asc(recipes.title));
  const groups: Record<ImageGroup, number> = { complete: 0, photo_only: 0, page_only: 0, neither: 0 };
  let unscanned = 0;
  const entries: HealthEntry[] = [];
  for (const r of rows) {
    const img = imageStatus(r);
    groups[img.group]++;
    if (!img.scanned) unscanned++;
    const issues = recipeIssues(r);
    if (issues.length > 0) entries.push({ id: r.id, title: r.title, status: r.status, issues, group: img.group });
  }
  return { entries, groups, unscanned };
}

// ---------------------------------------------------------------------------
// Tidy images
// ---------------------------------------------------------------------------

export type TidyPlan = { recipeIds: string[]; files: number; bytes: number };

/**
 * Recipes ready to tidy: published, not archived, with a cover photo chosen.
 * A recipe with no cover yet keeps its nearby pages, since that's where its
 * photo will come from.
 */
async function tidyTargets(householdId: string, recipeIds?: string[]) {
  const db = await getDb();
  return db
    .select({
      id: recipes.id,
      coverImagePath: recipes.coverImagePath,
      importPagePaths: recipes.importPagePaths,
    })
    .from(recipes)
    .where(
      and(
        eq(recipes.householdId, householdId),
        eq(recipes.status, "published"),
        isNull(recipes.archivedAt),
        sql`cardinality(${recipes.imagePaths}) > 0`,
        recipeIds ? inArray(recipes.id, recipeIds) : undefined,
      ),
    );
}

/**
 * Which page files tidying `targets` would delete. A page is kept if any
 * recipe in the household still uses it (as cover, recipe page or one of its
 * nearby pages, other than the targets' nearby pages, which are going), or if
 * its import is still running.
 */
async function pagesToDelete(
  householdId: string,
  targets: Array<{ id: string; coverImagePath: string | null; importPagePaths: string[] }>,
) {
  const db = await getDb();
  const folders = new Set<string>();
  for (const t of targets) {
    for (const p of [t.coverImagePath, ...t.importPagePaths]) {
      const f = jobFolder(p);
      if (f?.startsWith(`${householdId}/`)) folders.add(f);
    }
  }
  if (folders.size === 0) return [];

  const targetIds = new Set(targets.map((t) => t.id));
  const keep = new Set<string>();
  const refs = await db
    .select({
      id: recipes.id,
      cover: recipes.coverImagePath,
      images: recipes.imagePaths,
      pages: recipes.importPagePaths,
    })
    .from(recipes)
    .where(eq(recipes.householdId, householdId));
  for (const r of refs) {
    if (r.cover) keep.add(r.cover);
    for (const p of r.images) keep.add(p);
    if (!targetIds.has(r.id)) for (const p of r.pages) keep.add(p);
  }

  // Never touch the folder of an import that is still running.
  const running = await db
    .select({ id: ingestionJobs.id, pages: ingestionJobs.pageImagePaths })
    .from(ingestionJobs)
    .where(
      and(eq(ingestionJobs.householdId, householdId), inArray(ingestionJobs.status, ["draft", "processing"])),
    );
  const runningFolders = new Set(running.map((j) => `${householdId}/${j.id}`));
  for (const j of running) for (const p of j.pages) keep.add(p);

  const out: Array<{ name: string; size: number }> = [];
  for (const folder of folders) {
    if (runningFolders.has(folder)) continue;
    const files = await blobStorage.list(ingestionStorage.uploadsBucket, `${folder}/`);
    out.push(...pickPagesToDelete(files, keep));
  }
  return out;
}

/** Check: what tidying would remove. Changes nothing. */
export async function planImageTidy(householdId: string): Promise<TidyPlan> {
  const targets = await tidyTargets(householdId);
  const files = await pagesToDelete(householdId, targets);
  const withPages = targets.filter((t) => t.importPagePaths.length > 0).map((t) => t.id);
  const folderOf = new Set(files.map((f) => jobFolder(f.name)));
  const touched = targets
    .filter((t) => [t.coverImagePath, ...t.importPagePaths].some((p) => folderOf.has(jobFolder(p))))
    .map((t) => t.id);
  return {
    recipeIds: [...new Set([...withPages, ...touched])],
    files: files.length,
    bytes: files.reduce((n, f) => n + f.size, 0),
  };
}

/**
 * Apply: for these recipes, forget the nearby pages and delete every page file
 * nothing uses any more. Safe to repeat: a second run finds nothing to delete.
 */
export async function applyImageTidy(
  householdId: string,
  recipeIds: string[],
): Promise<{ recipes: number; files: number; bytes: number }> {
  const targets = await tidyTargets(householdId, recipeIds);
  if (targets.length === 0) return { recipes: 0, files: 0, bytes: 0 };
  const files = await pagesToDelete(householdId, targets);
  const db = await getDb();
  await db
    .update(recipes)
    .set({ importPagePaths: [] })
    .where(and(eq(recipes.householdId, householdId), inArray(recipes.id, targets.map((t) => t.id))));
  for (const f of files) await blobStorage.remove(ingestionStorage.uploadsBucket, f.name);
  return { recipes: targets.length, files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) };
}

/**
 * Tidy straight after publishing. Runs in the background (`after()`), so a
 * failure never stops the save: it is logged and the admin button catches it
 * later. Recipes without a cover photo are skipped by `tidyTargets`.
 */
export async function tidyImagesAfterPublish(recipeIds: string[]): Promise<void> {
  if (recipeIds.length === 0) return;
  try {
    const db = await getDb();
    const rows = await db
      .select({ householdId: recipes.householdId, id: recipes.id })
      .from(recipes)
      .where(inArray(recipes.id, recipeIds));
    const byHousehold = new Map<string, string[]>();
    for (const r of rows) byHousehold.set(r.householdId, [...(byHousehold.get(r.householdId) ?? []), r.id]);
    for (const [householdId, ids] of byHousehold) {
      const result = await applyImageTidy(householdId, ids);
      if (result.files > 0) logger.info({ ...result, recipeIds: ids }, "tidied images after publish");
    }
  } catch (err) {
    logger.warn({ err, recipeIds }, "tidy images after publish failed");
  }
}

// ---------------------------------------------------------------------------
// Fill missing details
// ---------------------------------------------------------------------------

const DETAIL_COLUMNS = {
  tags: recipes.tags,
  mealTypes: recipes.mealTypes,
  cuisines: recipes.cuisines,
  dietTypes: recipes.dietTypes,
  cookingMethods: recipes.cookingMethods,
  occasions: recipes.occasions,
  difficulty: recipes.difficulty,
};

/** Recipes missing tags, a meal type or a cuisine. */
export async function listFillCandidates(householdId: string): Promise<Array<{ id: string; title: string }>> {
  const db = await getDb();
  return db
    .select({ id: recipes.id, title: recipes.title })
    .from(recipes)
    .where(
      and(
        eq(recipes.householdId, householdId),
        isNull(recipes.archivedAt),
        sql`(cardinality(${recipes.tags}) = 0 or cardinality(${recipes.mealTypes}) = 0 or cardinality(${recipes.cuisines}) = 0)`,
      ),
    )
    .orderBy(asc(recipes.title));
}

/**
 * Ask the AI for one recipe's details and write only the empty ones. Tries
 * twice, as the model now and then returns nothing. Returns the fields filled.
 */
export async function fillDetails(householdId: string, recipeId: string): Promise<string[]> {
  const db = await getDb();
  const [current] = await db
    .select(DETAIL_COLUMNS)
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)));
  if (!current) return [];
  const recipe = await getRecipeForTagging(recipeId);
  if (!recipe) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data } = await tagRecipe(recipe);
    const patch = fillEmptyOnly(current, data);
    if (Object.keys(patch).length === 0 && attempt === 0) continue;
    if (Object.keys(patch).length === 0) return [];
    await db
      .update(recipes)
      .set(patch)
      .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)));
    return Object.keys(patch);
  }
  return [];
}

// ---------------------------------------------------------------------------
// Find duplicates
// ---------------------------------------------------------------------------

export type DuplicateRecipe = {
  id: string;
  title: string;
  status: string;
  createdAt: string;
  ingredientCount: number;
  hasPhoto: boolean;
};

export async function listDuplicates(householdId: string): Promise<DuplicateRecipe[][]> {
  const db = await getDb();
  const rows = await db
    .select({
      id: recipes.id,
      title: recipes.title,
      status: recipes.status,
      createdAt: recipes.createdAt,
      ingredientCount: sql<number>`(select count(*)::int from recipe_ingredients i where i.recipe_id = "recipes"."id")`,
      hasPhoto: sql<boolean>`cardinality(${recipes.imagePaths}) > 0`,
    })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), isNull(recipes.archivedAt)));
  return findDuplicateGroups(rows);
}

/**
 * Delete a duplicate recipe for good. Its planner entries and ratings go with
 * it (the database cascades). Its own photos and crops (`recipe-images`,
 * `<household>/<recipe>/…`) are deleted too, as nothing else uses that folder.
 * Import pages are left: the other copy often shares them, and the storage
 * clean-up removes any nobody uses.
 */
export async function deleteRecipe(householdId: string, recipeId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db
    .delete(recipes)
    .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)))
    .returning({ id: recipes.id });
  if (rows.length === 0) return false;
  try {
    const files = await blobStorage.list(ingestionStorage.imagesBucket, `${householdId}/${recipeId}/`);
    for (const f of files) await blobStorage.remove(ingestionStorage.imagesBucket, f.name);
  } catch (err) {
    logger.warn({ err, recipeId }, "deleted recipe but not all its photos");
  }
  return true;
}

// ---------------------------------------------------------------------------
// Suggest covers
// ---------------------------------------------------------------------------

/** AI-made covers are named `…/cover-ai-<time>.webp`, so they can be listed for review. */
const AI_COVER_PREFIX = "cover-ai";

/** Long edge the pages are shrunk to before the AI sees them: enough to place a box, cheap to send. */
const SUGGEST_PAGE_EDGE = 1024;

/**
 * Recipes whose scanned images show no dish photo, but which have pages to
 * find one on. Recipes not scanned yet are counted, not included: until a scan
 * says otherwise, a recipe may already have its photo (older imports kept it
 * where the recipe page goes).
 */
export async function listCoverCandidates(
  householdId: string,
): Promise<{ todo: Array<{ id: string; title: string }>; unscanned: number }> {
  const db = await getDb();
  const rows = await db
    .select({
      id: recipes.id,
      title: recipes.title,
      imagePaths: recipes.imagePaths,
      coverImagePath: recipes.coverImagePath,
      importPagePaths: recipes.importPagePaths,
      imageLabels: recipes.imageLabels,
      sourceKind: recipes.sourceKind,
    })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), isNull(recipes.archivedAt)))
    .orderBy(asc(recipes.title));
  const todo: Array<{ id: string; title: string }> = [];
  let unscanned = 0;
  for (const r of rows) {
    if (!r.coverImagePath && r.importPagePaths.length === 0) continue;
    const img = imageStatus(r);
    if (!img.scanned) unscanned++;
    else if (!img.photo) todo.push({ id: r.id, title: r.title });
  }
  return { todo, unscanned };
}

export type CoverOutcome = {
  id: string;
  title: string;
  outcome: "cropped" | "no_photo" | "failed";
  confidence?: "high" | "medium" | "low";
  reason?: string;
};

/**
 * One recipe: shrink its pages, ask the AI which page shows this dish and
 * where, then crop that into a new cover with the same code as the cover
 * editor. The pages themselves are left alone, so Adjust can still re-crop.
 */
export async function suggestCoverFor(householdId: string, recipeId: string): Promise<CoverOutcome> {
  const db = await getDb();
  const [r] = await db
    .select({
      title: recipes.title,
      coverImagePath: recipes.coverImagePath,
      importPagePaths: recipes.importPagePaths,
      imagePaths: recipes.imagePaths,
      imageLabels: recipes.imageLabels,
      sourceKind: recipes.sourceKind,
    })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)));
  if (!r) return { id: recipeId, title: "?", outcome: "failed", reason: "Recipe not found" };
  if (imageStatus(r).photo) return { id: recipeId, title: r.title, outcome: "failed", reason: "Already has a dish photo" };
  try {
    const pages = coverCandidatePages(r.coverImagePath, r.importPagePaths);
    if (pages.length === 0) return { id: recipeId, title: r.title, outcome: "no_photo", reason: "No pages to look at" };
    const sharp = (await import("sharp")).default;
    const buffers = await Promise.all(pages.map((p) => blobStorage.download(ingestionStorage.uploadsBucket, p)));
    const pageUrls = await Promise.all(
      buffers.map(async (buf) => {
        const small = await sharp(buf)
          .rotate()
          .resize(SUGGEST_PAGE_EDGE, SUGGEST_PAGE_EDGE, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 70 })
          .toBuffer();
        return `data:image/jpeg;base64,${small.toString("base64")}`;
      }),
    );
    const recipe = await getRecipeForTagging(recipeId);
    const { data } = await suggestCover({ title: r.title, ingredients: recipe?.ingredients ?? [], pageUrls });
    const page = data.page ? pages[data.page - 1] : undefined;
    const box = normalizeCoverBox(data.box);
    if (!page || !box) {
      return { id: recipeId, title: r.title, outcome: "no_photo", confidence: data.confidence, reason: data.reason };
    }
    // Trim the white page and text the AI's box often takes in (free, pixels only).
    const gray = await sharp(buffers[data.page! - 1]!)
      .rotate()
      .greyscale()
      .resize(400, 400, { fit: "inside" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const crop = tightenToPhoto(gray.data, gray.info.width, gray.info.height, box);
    await recipeService.cropCover({
      recipeId,
      source: { path: page, bucket: "recipe-uploads" },
      crop,
      namePrefix: AI_COVER_PREFIX,
    });
    return { id: recipeId, title: r.title, outcome: "cropped", confidence: data.confidence, reason: data.reason };
  } catch (err) {
    logger.warn({ err, recipeId }, "suggest cover failed");
    return { id: recipeId, title: r.title, outcome: "failed", reason: "Something went wrong; try again" };
  }
}

export type AiCover = { id: string; title: string; status: string; coverPath: string };

/** Recipes whose current cover was made by Suggest covers, newest first, for review. */
export async function listAiCovers(householdId: string): Promise<AiCover[]> {
  const db = await getDb();
  return db
    .select({
      id: recipes.id,
      title: recipes.title,
      status: recipes.status,
      coverPath: sql<string>`${recipes.imagePaths}[1]`,
    })
    .from(recipes)
    .where(
      and(
        eq(recipes.householdId, householdId),
        isNull(recipes.archivedAt),
        sql`${recipes.imagePaths}[1] like ${`%/${AI_COVER_PREFIX}-%`}`,
      ),
    )
    .orderBy(sql`${recipes.imagePaths}[1] desc`);
}

/** Remove an AI-made cover (the recipe goes back to having none). */
export async function removeAiCover(householdId: string, recipeId: string): Promise<boolean> {
  const db = await getDb();
  const [r] = await db
    .select({ cover: sql<string | null>`${recipes.imagePaths}[1]` })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)));
  if (!r?.cover?.includes(`/${AI_COVER_PREFIX}-`)) return false;
  await recipeService.removeImage({ recipeId, path: r.cover });
  return true;
}

// ---------------------------------------------------------------------------
// Scan images
// ---------------------------------------------------------------------------

/** Crops made in the app are photos of the dish by definition: label them free. */
const CROP_FILE = /\/cover-(ai|crop)-\d+\.webp$/;
const CROP_LABEL: ImageLabel = { photo: true, ingredients: false, method: false, matches: "yes", textMatches: null };

type ScanRow = {
  id: string;
  title: string;
  imagePaths: string[];
  coverImagePath: string | null;
  imageLabels: ImageLabels;
};

const unlabelled = (r: ScanRow) => recipeImages(r).filter((p) => needsScan(r.imageLabels[p]));

/** Recipes with an image not yet scanned. */
export async function listScanCandidates(householdId: string): Promise<Array<{ id: string; title: string; images: number }>> {
  const db = await getDb();
  const rows = await db
    .select({
      id: recipes.id,
      title: recipes.title,
      imagePaths: recipes.imagePaths,
      coverImagePath: recipes.coverImagePath,
      imageLabels: recipes.imageLabels,
    })
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), isNull(recipes.archivedAt)))
    .orderBy(asc(recipes.title));
  return rows
    .map((r) => ({ id: r.id, title: r.title, images: unlabelled(r).length }))
    .filter((r) => r.images > 0);
}

/**
 * Label one recipe's unscanned images and save the labels. Crops made in the
 * app are labelled without the AI; the rest go to the AI in one call, shrunk
 * to keep it cheap. Returns how many images were labelled.
 */
async function scanRow(r: ScanRow): Promise<number> {
  const todo = unlabelled(r);
  if (todo.length === 0) return 0;
  const patch: ImageLabels = {};
  const forAi = todo.filter((p) => {
    if (CROP_FILE.test(p)) patch[p] = CROP_LABEL;
    return !CROP_FILE.test(p);
  });
  if (forAi.length > 0) {
    const sharp = (await import("sharp")).default;
    const ingredients = (await getRecipeForTagging(r.id))?.ingredients ?? [];
    await Promise.all(
      forAi.map(async (p) => {
        // The import page lives with the uploads; photos and crops with the images.
        const bucket = p === r.coverImagePath ? ingestionStorage.uploadsBucket : ingestionStorage.imagesBucket;
        const buf = await blobStorage.download(bucket, p);
        const small = await sharp(buf)
          .rotate()
          .resize(SUGGEST_PAGE_EDGE, SUGGEST_PAGE_EDGE, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 70 })
          .toBuffer();
        const { data } = await scanRecipeImage({
          title: r.title,
          ingredients,
          imageUrl: `data:image/jpeg;base64,${small.toString("base64")}`,
        });
        patch[p] = {
          photo: data.dish_photo,
          ingredients: data.ingredients,
          method: data.method,
          matches: data.dish_photo ? data.matches_recipe : null,
          textMatches: data.ingredients || data.method ? data.recipe_text_matches : null,
        };
      }),
    );
  }
  if (Object.keys(patch).length === 0) return 0;
  const db = await getDb();
  await db
    .update(recipes)
    .set({ imageLabels: sql`${recipes.imageLabels} || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(recipes.id, r.id));
  return Object.keys(patch).length;
}

const SCAN_COLUMNS = {
  id: recipes.id,
  title: recipes.title,
  imagePaths: recipes.imagePaths,
  coverImagePath: recipes.coverImagePath,
  imageLabels: recipes.imageLabels,
};

/** Admin → Scan images, one recipe. */
export async function scanImagesFor(householdId: string, recipeId: string): Promise<{ id: string; labelled: number; error?: string }> {
  const db = await getDb();
  const [r] = await db
    .select(SCAN_COLUMNS)
    .from(recipes)
    .where(and(eq(recipes.householdId, householdId), eq(recipes.id, recipeId)));
  if (!r) return { id: recipeId, labelled: 0, error: "Recipe not found" };
  try {
    return { id: recipeId, labelled: await scanRow(r) };
  } catch (err) {
    logger.warn({ err, recipeId }, "scan images failed");
    return { id: recipeId, labelled: 0, error: "Couldn't scan; try again" };
  }
}

/** After an import: label the new recipe's images. Best-effort; Admin can rescan. */
export async function scanImagesAfterImport(recipeId: string): Promise<void> {
  try {
    const db = await getDb();
    const [r] = await db.select(SCAN_COLUMNS).from(recipes).where(eq(recipes.id, recipeId));
    if (r) await scanRow(r);
  } catch (err) {
    logger.warn({ err, recipeId }, "scan images after import failed");
  }
}
