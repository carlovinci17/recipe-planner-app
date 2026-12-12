import type { NextRequest } from "next/server";
import { assertInternalSecret } from "@/lib/ingestion/internal-endpoint";
import { ingestionStore } from "@/lib/ingestion/store";

export const runtime = "nodejs";

/**
 * Internal ingestion step: record the page images that `rasterize-pages` made,
 * once every batch is done. Later steps (skim, applySelection, persist, cleanup)
 * read `page_image_paths` from the job, so it is written in one go here rather
 * than appended per batch, which a replayed batch could double up.
 */
export async function POST(req: NextRequest) {
  const deny = assertInternalSecret(req);
  if (deny) return deny;

  const { jobId, pageImagePaths, pageNumbers } = (await req.json()) as {
    jobId: string;
    pageImagePaths: string[];
    /** The real book page behind each image, only when a selection narrowed the PDF. */
    pageNumbers?: number[] | null;
  };

  await ingestionStore.updateJob(jobId, {
    page_image_paths: pageImagePaths,
    ...(pageNumbers && pageNumbers.length === pageImagePaths.length
      ? { page_numbers: pageNumbers }
      : {}),
  });
  return Response.json({ ok: true });
}
