import type { NextRequest } from "next/server";
import { assertInternalSecret } from "@/lib/ingestion/internal-endpoint";
import { ingestionStore } from "@/lib/ingestion/store";
import { ingestionStorage } from "@/lib/ingestion/storage";
import { pdfBufferToPageImages } from "@/lib/ingestion/pdf-to-images";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * Internal ingestion step: render ONE batch of a PDF's pages to images.
 *
 * Every request into Azure Container Apps is cut off at 240 seconds, and that
 * limit can't be raised. Rendering is a few seconds per page, so a 40-page PDF
 * rendered in one `prepare` call ran past it, the activity threw, and the job
 * sat in `processing` until the nightly sweep. The orchestrator now asks
 * `prepare` for the page plan and calls this once per small batch.
 *
 * Idempotent: image `startIndex + i` always lands at the same blob path
 * (`page-NNN.jpg`), so a replayed or retried batch overwrites, never duplicates.
 */
export async function POST(req: NextRequest) {
  const deny = assertInternalSecret(req);
  if (deny) return deny;

  const { jobId, householdId, pageNumbers, startIndex } = (await req.json()) as {
    jobId: string;
    householdId: string;
    /** 1-based source pages to render in this batch, from `prepare`'s plan. */
    pageNumbers: number[];
    /** Index of this batch's first image in the job's full page list. */
    startIndex: number;
  };

  const job = await ingestionStore.getJob(jobId);
  if (!job) return Response.json({ error: `Job ${jobId} not found` }, { status: 404 });
  if (!job.storage_bucket || !job.storage_path) {
    return Response.json({ error: "Job missing storage location" }, { status: 400 });
  }

  const buf = await ingestionStorage.downloadFile({
    bucket: job.storage_bucket,
    path: job.storage_path,
  });
  const images = await pdfBufferToPageImages({ buffer: buf, pageNumbers });
  if (images.length !== pageNumbers.length) {
    return Response.json(
      { error: `Rendered ${images.length} of ${pageNumbers.length} pages` },
      { status: 500 },
    );
  }

  const pageImagePaths: string[] = [];
  for (let i = 0; i < images.length; i++) {
    pageImagePaths.push(
      await ingestionStorage.uploadDerivedImage({
        householdId,
        jobId,
        pageIndex: startIndex + i,
        buffer: images[i]!,
        format: "jpeg",
      }),
    );
  }

  // Each finished batch is progress: keep the stuck-job sweep off a long render.
  await ingestionStore.updateJob(jobId, { updated_at: new Date().toISOString() });

  return Response.json({ pageImagePaths });
}
