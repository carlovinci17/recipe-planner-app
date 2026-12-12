import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import * as df from "durable-functions";
import { OrchestrationContext, OrchestrationHandler } from "durable-functions";
import { callApp } from "../lib/callApp";

type StartInput = {
  jobId: string;
  householdId: string;
  bulkMode?: boolean;
  useOpus?: boolean;
  maxPages?: number;
  startPage?: number;
  /**
   * Explicit 1-based pages the user picked in the import UI ("2, 5-8, 13-15").
   * When set, `prepare` rasterizes only these, so everything below already
   * operates on the narrowed document and must NOT slice again.
   */
  pageNumbers?: number[];
  /** "drive" for the Google Drive folder sync: no one is watching, see the mix rule below. */
  source?: "drive";
  /** Drive "Import again": the user asked, so wait on the picker even if nothing is new. */
  forcePicker?: boolean;
};

// ── Chunking (pure, deterministic — safe in the orchestrator). Mirrors the
//    app's lib/ingestion/pipeline-helpers.ts (duplicated: the thin Functions
//    app can't import the Next app's @/lib). ──
const VISION_CHUNK_PAGES = 5;
const VISION_CHUNK_OVERLAP = 1;
function chunkPages(pages: string[]): string[][] {
  if (pages.length <= VISION_CHUNK_PAGES) return [pages];
  const stride = VISION_CHUNK_PAGES - VISION_CHUNK_OVERLAP;
  const chunks: string[][] = [];
  for (let i = 0; i < pages.length; i += stride) {
    chunks.push(pages.slice(i, Math.min(i + VISION_CHUNK_PAGES, pages.length)));
    if (i + VISION_CHUNK_PAGES >= pages.length) break;
  }
  return chunks;
}

// ── PDF rendering in batches. Every request into the app (Azure Container Apps)
//    is cut off at 240 s and the limit can't be raised; rendering is seconds per
//    page, so a 40-page PDF in one call never finished. 8 pages leaves plenty of
//    room even on a cold, busy container. Batches are idempotent (stable blob
//    paths) and spend no AI tokens, so they're safe to retry. ──
const RASTER_BATCH_PAGES = 8;
const RASTER_RETRY = new df.RetryOptions(15_000, 2);

// ── Activities: each is a thin call to an internal endpoint on the Next app. ──
df.app.activity("prepare", { handler: (i: StartInput) => callApp("prepare", i) });
df.app.activity("rasterizePages", { handler: (i: unknown) => callApp("rasterize-pages", i) });
df.app.activity("savePages", { handler: (i: unknown) => callApp("save-pages", i) });
df.app.activity("extractChunk", { handler: (i: unknown) => callApp("extract-chunk", i) });
df.app.activity("finalizeExtraction", {
  handler: (i: unknown) => callApp("finalize-extraction", i),
});
df.app.activity("persistRecipe", { handler: (i: unknown) => callApp("persist-recipe", i) });
df.app.activity("finalizeJob", { handler: (i: unknown) => callApp("finalize-job", i) });
df.app.activity("cleanup", { handler: (i: unknown) => callApp("cleanup", i) });
df.app.activity("tagRecipe", { handler: (i: unknown) => callApp("tag-recipe", i) });
df.app.activity("skim", { handler: (i: unknown) => callApp("skim", i) });
df.app.activity("applySelection", { handler: (i: unknown) => callApp("apply-selection", i) });
df.app.activity("markFailed", { handler: (i: unknown) => callApp("mark-failed", i) });

// ── Orchestrator: the deterministic control flow of the ingestion pipeline. ──
// A step that throws (a non-2xx from the app, a request cut off at 240 s) used to
// end the orchestration without telling the database, so the job showed "in
// progress" until the nightly sweep. Now any throw marks the job failed at once.
const ingestionOrchestrator: OrchestrationHandler = function* (context: OrchestrationContext) {
  const input = context.df.getInput() as StartInput;
  try {
    return yield* runFileIngestion(context, input);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    yield context.df.callActivity("markFailed", {
      jobId: input.jobId,
      error:
        "The import stopped partway through, so nothing was saved. Try importing the file again. " +
        `(${detail.slice(0, 300)})`,
      reason: "step_failed",
    });
    return { jobId: input.jobId, recipesFound: 0 };
  }
};

function* runFileIngestion(context: OrchestrationContext, input: StartInput) {
  const jobId = input.jobId;

  // 1. Load + mark processing. A PDF comes back as a page plan (`renderPages`),
  //    rendered below in batches; photos and images come back already done.
  const prepared = (yield context.df.callActivity("prepare", { ...input, planOnly: true })) as {
    pageImagePaths: string[];
    renderPages?: number[];
    recordPageNumbers?: boolean;
    error?: string;
  };
  let pages = prepared.pageImagePaths ?? [];
  const renderPages = prepared.renderPages ?? [];
  if (renderPages.length > 0) {
    const rendered: string[] = [];
    for (let start = 0; start < renderPages.length; start += RASTER_BATCH_PAGES) {
      const batch = (yield context.df.callActivityWithRetry("rasterizePages", RASTER_RETRY, {
        jobId,
        householdId: input.householdId,
        pageNumbers: renderPages.slice(start, start + RASTER_BATCH_PAGES),
        startIndex: start,
      })) as { pageImagePaths: string[] };
      rendered.push(...batch.pageImagePaths);
    }
    yield context.df.callActivity("savePages", {
      jobId,
      pageImagePaths: rendered,
      pageNumbers: prepared.recordPageNumbers ? renderPages : null,
    });
    pages = rendered;
  }
  if (pages.length === 0) {
    // `prepare` supplies a specific message for a user-fixable mistake, such as
    // asking for page 400 of a 312-page book. Fall back to the generic one.
    yield context.df.callActivity("markFailed", {
      jobId,
      error: prepared.error ?? "No page images produced",
      reason: prepared.error ? "bad_page_selection" : "no_pages",
    });
    return { jobId, recipesFound: 0 };
  }

  // With an explicit page selection, `prepare` already rendered exactly the
  // wanted pages — slicing again here would cut into the user's choice.
  const hasSelection = (input.pageNumbers?.length ?? 0) > 0;
  const startOffset = hasSelection ? 0 : Math.max(0, (input.startPage ?? 1) - 1);
  let pagesToExtract = startOffset > 0 ? pages.slice(startOffset) : pages;
  if (!hasSelection && input.bulkMode && input.maxPages) {
    pagesToExtract = pagesToExtract.slice(0, input.maxPages);
  }

  // 6.3: interactive skim — for multi-recipe docs (>= 3 pages, non-bulk), skim the
  // titles, then PAUSE for the user to pick which to deep-extract. Durable Functions
  // dehydrates the orchestration while it waits — no compute, no tokens — so the
  // wait itself is free. Uploads wait 24h; Drive files 7 days, because one
  // "Sync now" can queue many pickers and a timed-out one costs a re-skim to retry.
  //
  // Drive imports ALWAYS skim, even a one-page file: the skim marks recipes the
  // household already has or said "Don't import again" to, so a re-synced folder
  // never duplicates and no full extraction is paid for before the user decides.
  //   - nothing new in the file → skip it without asking (no extraction at all)
  //   - otherwise               → wait on the picker: Import / Skip / Don't import again
  // Nothing from Drive is imported without the user choosing it in the picker.
  const isDrive = input.source === "drive";
  const skipIfNothingNew = isDrive && !input.forcePicker;
  if ((pages.length >= 3 && !input.bulkMode) || isDrive) {
    const skimmed = (yield context.df.callActivity("skim", { jobId, pages })) as {
      count: number;
      newIndices: number[];
    };
    if (skipIfNothingNew && skimmed.newIndices.length === 0) {
      yield context.df.callActivity("applySelection", {
        jobId,
        selectedIndices: [],
        emptyReason: skimmed.count === 0 ? "no_recipes" : "nothing_new",
      });
      return { jobId, recipesFound: 0 };
    }
    const waitDays = isDrive ? 7 : 1;
    const deadline = new Date(
      context.df.currentUtcDateTime.getTime() + waitDays * 24 * 60 * 60 * 1000,
    );
    const timeoutTask = context.df.createTimer(deadline);
    const selectionTask = context.df.waitForExternalEvent("skimSelection");
    const winner = yield context.df.Task.any([selectionTask, timeoutTask]);
    if (winner === timeoutTask) {
      yield context.df.callActivity("markFailed", {
        jobId,
        error: `Skim preview wasn't acted on within ${isDrive ? "7 days" : "24 hours"}.`,
        reason: "skim_timeout",
      });
      return { jobId, recipesFound: 0 };
    }
    timeoutTask.cancel(); // selection arrived — stop the timer keeping the instance alive
    const selection = selectionTask.result as {
      selectedIndices: number[];
      sourceName: string | null;
      sourceUrl: string | null;
    };
    const applied = (yield context.df.callActivity("applySelection", {
      jobId,
      ...selection,
    })) as {
      cancelled: boolean;
      pagesToExtract?: string[];
    };
    if (applied.cancelled) return { jobId, recipesFound: 0 };
    pagesToExtract = applied.pagesToExtract ?? pagesToExtract;
  }

  // 2. Vision extraction — one activity per chunk (per-chunk checkpointing).
  const chunks = chunkPages(pagesToExtract);
  const usage = { model: "", promptTokens: 0, completionTokens: 0, costCents: 0 };
  for (let ci = 0; ci < chunks.length; ci++) {
    const r = (yield context.df.callActivity("extractChunk", {
      jobId,
      pages: chunks[ci],
      chunkIndex: ci,
      totalChunks: chunks.length,
      bulkMode: input.bulkMode,
      useOpus: input.useOpus,
    })) as {
      usage: { model: string; promptTokens: number; completionTokens: number; costCents: number };
    };
    usage.model = r.usage.model;
    usage.promptTokens += r.usage.promptTokens;
    usage.completionTokens += r.usage.completionTokens;
    usage.costCents += r.usage.costCents;
  }

  // 3. Dedupe + filter + normalize (saved to the job).
  const fin = (yield context.df.callActivity("finalizeExtraction", {
    jobId,
    bulkMode: input.bulkMode,
    usage,
  })) as { count: number; reason?: string };
  if (fin.count === 0) {
    return { jobId, recipesFound: 0, reason: fin.reason };
  }

  // 4. Persist each recipe — fan out, collect tagged results.
  const persistTasks = [];
  for (let i = 0; i < fin.count; i++) {
    persistTasks.push(context.df.callActivity("persistRecipe", { jobId, index: i }));
  }
  const results = (yield context.df.Task.all(persistTasks)) as Array<
    { ok: true; id: string; title: string } | { ok: false; error: string; title?: string }
  >;
  const persisted = results
    .filter((r): r is { ok: true; id: string; title: string } => r.ok)
    .map((r) => r.id);
  const failed = results.filter((r) => !r.ok);

  if (persisted.length === 0) {
    yield context.df.callActivity("markFailed", {
      jobId,
      error: `All ${failed.length} recipe insert(s) failed`,
      reason: "all_persists_failed",
    });
    return { jobId, recipesFound: 0 };
  }

  // 5. Finalize the job (needs_review + primary recipe + partial summary).
  yield context.df.callActivity("finalizeJob", {
    jobId,
    primaryRecipeId: persisted[0],
    succeeded: persisted.length,
    failed: failed.length,
  });

  // 6. Clean up source files, then fan out AI tagging per recipe. Both are
  //    best-effort: the recipes are saved by now, so a throw here must not reach
  //    the orchestrator's catch and mark a finished import as failed.
  try {
    yield context.df.callActivity("cleanup", { jobId });
    const tagTasks = persisted.map((id) => context.df.callActivity("tagRecipe", { recipeId: id }));
    yield context.df.Task.all(tagTasks);
  } catch {
    // Untagged recipes or leftover page images are harmless; the import succeeded.
  }

  return { jobId, status: "needs_review", recipeIds: persisted };
}
df.app.orchestration("ingestionOrchestrator", ingestionOrchestrator);

// ── HTTP starter: the app POSTs here (with the internal secret) to kick off a job. ──
app.http("ingestionStart", {
  route: "ingestion/start",
  methods: ["POST"],
  authLevel: "anonymous", // guarded by the shared secret below
  extraInputs: [df.input.durableClient()],
  handler: async (req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    if (req.headers.get("x-internal-secret") !== process.env.INGESTION_INTERNAL_SECRET) {
      return { status: 403, jsonBody: { error: "Forbidden" } };
    }
    const client = df.getClient(context);
    const body = (await req.json()) as StartInput;
    // instanceId = jobId, so the app can raiseEvent (skim selection) by jobId.
    const instanceId = await client.startNew("ingestionOrchestrator", {
      instanceId: body.jobId,
      input: body,
    });
    context.log(`Started ingestion orchestration '${instanceId}' for job ${body.jobId}`);
    return client.createCheckStatusResponse(req, instanceId);
  },
});

// ── Resume a parked orchestration (e.g. skim selection). The app POSTs here. ──
app.http("ingestionRaiseEvent", {
  route: "ingestion/raise-event",
  methods: ["POST"],
  authLevel: "anonymous",
  extraInputs: [df.input.durableClient()],
  handler: async (req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    if (req.headers.get("x-internal-secret") !== process.env.INGESTION_INTERNAL_SECRET) {
      return { status: 403, jsonBody: { error: "Forbidden" } };
    }
    const { instanceId, eventName, payload } = (await req.json()) as {
      instanceId: string;
      eventName: string;
      payload: unknown;
    };
    const client = df.getClient(context);
    await client.raiseEvent(instanceId, eventName, payload);
    return { status: 202, jsonBody: { ok: true } };
  },
});

// ── URL import pipeline (Module 11.1 / Slice 5) — text-based, single-shot. ──
type UrlStartInput = { jobId: string; householdId: string; url: string };

df.app.activity("processUrl", { handler: (i: UrlStartInput) => callApp("process-url", i) });

const urlIngestionOrchestrator: OrchestrationHandler = function* (context: OrchestrationContext) {
  const input = context.df.getInput() as UrlStartInput;
  const result = (yield context.df.callActivity("processUrl", input)) as {
    recipeIds: string[];
    primaryRecipeId: string | null;
  };
  // Fan out AI tagging per persisted recipe (reuses the file pipeline's activity).
  const tagTasks = (result.recipeIds ?? []).map((id) =>
    context.df.callActivity("tagRecipe", { recipeId: id }),
  );
  if (tagTasks.length > 0) yield context.df.Task.all(tagTasks);
  return { jobId: input.jobId, recipeIds: result.recipeIds };
};
df.app.orchestration("urlIngestionOrchestrator", urlIngestionOrchestrator);

app.http("ingestionUrlStart", {
  route: "ingestion/url-start",
  methods: ["POST"],
  authLevel: "anonymous",
  extraInputs: [df.input.durableClient()],
  handler: async (req: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> => {
    if (req.headers.get("x-internal-secret") !== process.env.INGESTION_INTERNAL_SECRET) {
      return { status: 403, jsonBody: { error: "Forbidden" } };
    }
    const client = df.getClient(context);
    const body = (await req.json()) as UrlStartInput;
    const instanceId = await client.startNew("urlIngestionOrchestrator", {
      instanceId: body.jobId,
      input: body,
    });
    context.log(`Started URL ingestion orchestration '${instanceId}' for job ${body.jobId}`);
    return client.createCheckStatusResponse(req, instanceId);
  },
});
