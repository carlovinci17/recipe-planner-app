"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getActiveHousehold } from "@/lib/services/active-household";
import {
  applyImageTidy,
  fillDetails,
  healthCheck,
  listAiCovers,
  listCoverCandidates,
  listDuplicates,
  listScanCandidates,
  listFillCandidates,
  planImageTidy,
  removeAiCover,
  deleteRecipe,
  suggestCoverFor,
  scanImagesFor,
} from "@/lib/admin/admin-service";
import { logger } from "@/lib/logger";

/**
 * Settings → Admin. Every action works on the caller's active household and
 * refuses anyone who isn't its owner. The household comes from the session,
 * never from the browser, so one household can't reach into another.
 */
async function ownerHousehold(): Promise<string> {
  const household = await getActiveHousehold();
  if (household.role !== "owner") throw new Error("Only household owners can use admin tools.");
  return household.id;
}

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function run<T>(name: string, fn: (householdId: string) => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn(await ownerHousehold()) };
  } catch (err) {
    logger.error({ err }, `admin ${name} failed`);
    return { ok: false, error: (err as Error).message };
  }
}

const Ids = z.array(z.string().uuid()).min(1).max(25);

export async function healthCheckAction() {
  return run("health check", healthCheck);
}

export async function planImageTidyAction() {
  return run("plan image tidy", planImageTidy);
}

/** One batch of the tidy (the page sends 10 recipes at a time). */
export async function applyImageTidyAction(recipeIds: string[]) {
  const ids = Ids.parse(recipeIds);
  return run("apply image tidy", (h) => applyImageTidy(h, ids));
}

export async function listFillCandidatesAction() {
  return run("list fill candidates", listFillCandidates);
}

/** One batch of the AI fill (the page sends 3 recipes at a time). */
export async function fillDetailsAction(recipeIds: string[]) {
  const ids = Ids.max(5).parse(recipeIds);
  return run("fill details", async (h) => {
    const filled: Array<{ id: string; fields: string[] }> = [];
    for (const id of ids) filled.push({ id, fields: await fillDetails(h, id) });
    revalidatePath("/recipes");
    return filled;
  });
}

export async function listDuplicatesAction() {
  return run("list duplicates", listDuplicates);
}

export async function deleteRecipeAction(recipeId: string) {
  const id = z.string().uuid().parse(recipeId);
  return run("delete recipe", async (h) => {
    const deleted = await deleteRecipe(h, id);
    revalidatePath("/recipes");
    revalidatePath("/planner");
    return deleted;
  });
}

export async function listCoverCandidatesAction() {
  return run("list cover candidates", listCoverCandidates);
}

/** One batch of Suggest covers (the page sends 2 recipes at a time). */
export async function suggestCoversAction(recipeIds: string[]) {
  const ids = Ids.max(3).parse(recipeIds);
  return run("suggest covers", async (h) => {
    const out = await Promise.all(ids.map((id) => suggestCoverFor(h, id)));
    revalidatePath("/recipes");
    return out;
  });
}

export async function listAiCoversAction() {
  return run("list AI covers", listAiCovers);
}

export async function removeAiCoverAction(recipeId: string) {
  const id = z.string().uuid().parse(recipeId);
  return run("remove AI cover", async (h) => {
    const removed = await removeAiCover(h, id);
    revalidatePath("/recipes");
    return removed;
  });
}

export async function listScanCandidatesAction() {
  return run("list scan candidates", listScanCandidates);
}

/** One batch of Scan images (the page sends 3 recipes at a time). */
export async function scanImagesAction(recipeIds: string[]) {
  const ids = Ids.max(5).parse(recipeIds);
  return run("scan images", (h) => Promise.all(ids.map((id) => scanImagesFor(h, id))));
}
