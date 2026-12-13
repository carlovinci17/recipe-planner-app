import "server-only";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { ingestionJobs, recipes } from "@/lib/db/schema";
import { ingestionStorage } from "@/lib/ingestion/storage";
import { blobStorage } from "@/lib/storage/blob";
import { tagRecipe } from "@/lib/ai/recipe-extraction";
import { getRecipeForTagging } from "@/lib/ingestion/persist-recipe";
import { logger } from "@/lib/logger";
import {
  fillEmptyOnly,
  findDuplicateGroups,
  jobFolder,
  pickPagesToDelete,
  recipeIssues,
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

export type HealthEntry = { id: string; title: string; status: string; issues: IssueKey[] };

export async function healthCheck(householdId: string): Promise<HealthEntry[]> {
  const db = await getDb();
  const rows = await db
    .select({
      id: recipes.id,
      title: recipes.title,
      status: recipes.status,
      imagePaths: recipes.imagePaths,
      coverImagePath: recipes.coverImagePath,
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
  return rows
    .map((r) => ({ id: r.id, title: r.title, status: r.status, issues: recipeIssues(r) }))
    .filter((r) => r.issues.length > 0);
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

/** Archive (hide) a recipe, or bring it back. Nothing is deleted either way. */
export async function setArchived(householdId: string, recipeId: string, archived: boolean): Promise<boolean> {
  const db = await getDb();
  const rows = await db
    .update(recipes)
    .set({ archivedAt: archived ? new Date().toISOString() : null })
    .where(
      and(
        eq(recipes.householdId, householdId),
        eq(recipes.id, recipeId),
        archived ? isNull(recipes.archivedAt) : isNotNull(recipes.archivedAt),
      ),
    )
    .returning({ id: recipes.id });
  return rows.length > 0;
}
