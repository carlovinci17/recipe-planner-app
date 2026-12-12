import type { NextRequest } from "next/server";
import { assertInternalSecret } from "@/lib/ingestion/internal-endpoint";
import { ingestionStore } from "@/lib/ingestion/store";
import { ingestionStorage } from "@/lib/ingestion/storage";
import { logger } from "@/lib/logger";
import type { ExtractedRecipe } from "@/lib/ai/schemas";
import { recipePageIndex, recipePagePaths } from "@/lib/ingestion/cover-pages";

export const runtime = "nodejs";

/**
 * Internal ingestion step (Module 6): the recipe data is now in Postgres, so
 * delete the original source file and every page render that isn't a recipe's
 * own page or one of the pages either side of it (kept for picking a cover).
 * Best-effort — a failure here never fails the job.
 */
export async function POST(req: NextRequest) {
  const deny = assertInternalSecret(req);
  if (deny) return deny;

  const { jobId } = (await req.json()) as { jobId: string };

  const job = await ingestionStore.getJob(jobId);
  if (!job) return Response.json({ ok: true, deleted: 0 });

  const pageImagePaths = job.page_image_paths ?? [];
  const normalized = (job.normalized as ExtractedRecipe[] | null) ?? [];

  const toDelete: string[] = [];
  if (job.storage_path) toDelete.push(job.storage_path);

  // Keep each recipe's own page and the pages either side of it (the same
  // rule persist-recipe used to record them); delete the rest.
  const skimRecipes = (
    job.skim_results as {
      recipes?: Array<{ title: string; source_page_index?: number | null }>;
    } | null
  )?.recipes;
  const kept = new Set<string>();
  for (const r of normalized) {
    const { cover, nearby } = recipePagePaths(pageImagePaths, recipePageIndex(r, skimRecipes));
    if (cover) kept.add(cover);
    for (const p of nearby) kept.add(p);
  }
  for (const p of pageImagePaths) if (!kept.has(p)) toDelete.push(p);

  if (toDelete.length === 0) return Response.json({ ok: true, deleted: 0 });

  try {
    await ingestionStorage.remove({ bucket: ingestionStorage.uploadsBucket, paths: toDelete });
    return Response.json({ ok: true, deleted: toDelete.length });
  } catch (err) {
    logger.warn({ jobId, err: (err as Error).message }, "source file cleanup failed (non-fatal)");
    return Response.json({ ok: true, deleted: 0, warning: (err as Error).message });
  }
}
