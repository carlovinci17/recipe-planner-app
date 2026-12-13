import "server-only";
import sharp from "sharp";

/**
 * Width of each stored page image. A page is what a recipe's cover gets cropped
 * from, so it needs room: a photo covering half the page still crops to ~1000px.
 * This costs no extra AI tokens — Azure OpenAI and Claude both scale an image
 * down to the same working size before reading it — and only the cover page is
 * kept once an import finishes (the cleanup step deletes the rest).
 */
export const PAGE_IMAGE_WIDTH = 2000;

/**
 * Renders run one at a time in each server process.
 *
 * A page at 240 DPI needed ~22 MB of native memory while rendering, plus the
 * whole PDF held twice. With two or three big Drive files rendering at once,
 * the 1 GiB container ran out and was killed: three times in six minutes on
 * 2026-12-13, each kill taking every in-flight request with it. A bigger
 * container costs more every month; a queue costs nothing — a second render
 * simply waits for the first (a batch of 8 pages takes ~40 s, well inside the
 * 240 s request limit even two deep, and the orchestrator retries a batch).
 */
let renderQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(task, task);
  // Keep the chain alive whether this render succeeds or fails.
  renderQueue = run.catch(() => undefined);
  return run;
}

/**
 * The 1-based pages to render: an explicit selection (deduped, sorted, out-of-range
 * entries dropped), or the leading run up to `maxPages`. Pure — shared by the
 * renderer and by `planPdfPages`, so a plan and its render can never disagree.
 */
export function selectPdfPages(
  documentPages: number,
  opts: { maxPages: number; pageNumbers?: number[] },
): number[] {
  return opts.pageNumbers && opts.pageNumbers.length > 0
    ? Array.from(new Set(opts.pageNumbers))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= documentPages)
        .sort((a, b) => a - b)
    : Array.from({ length: Math.min(documentPages, opts.maxPages) }, (_, i) => i + 1);
}

/**
 * Which pages a render would produce, without rendering any. Opening a PDF is
 * fast; rendering is the slow part (seconds per page), so the pipeline plans
 * first and then renders in small batches — one request rendering a whole
 * 40-page PDF ran past the 240-second limit on every HTTP request into Azure
 * Container Apps and left the job stuck.
 */
export async function planPdfPages(args: {
  buffer: ArrayBuffer | Uint8Array;
  maxPages?: number;
  pageNumbers?: number[];
}): Promise<{ selected: number[]; documentPages: number }> {
  const pdfjs: typeof import("pdfjs-dist/legacy/build/pdf.mjs") =
    await import("pdfjs-dist/legacy/build/pdf.mjs");
  const buf = args.buffer;
  const data: Uint8Array =
    buf instanceof ArrayBuffer ? new Uint8Array(buf.slice(0)) : new Uint8Array(buf);
  const doc = await pdfjs.getDocument({ data, useSystemFonts: true, disableFontFace: true })
    .promise;
  try {
    const selected = selectPdfPages(doc.numPages, {
      maxPages: args.maxPages ?? 25,
      pageNumbers: args.pageNumbers,
    });
    return { selected, documentPages: doc.numPages };
  } finally {
    await doc.destroy();
  }
}

/**
 * Convert a PDF buffer into one JPEG image per page.
 *
 * Strategy: use pdfjs-dist's `getDocument` to render each page to a canvas,
 * then encode through Sharp at a target DPI suitable for vision models.
 *
 * Output format is JPEG (q82, mozjpeg) at PAGE_IMAGE_WIDTH max width. PNG output was
 * 5–10× larger with no real benefit — JPEG at this quality is visually
 * indistinguishable to human eyes and Claude vision reads text equally well.
 * Smaller files = faster signed-URL fetches by Anthropic + faster cover
 * loads in the UI when the on-the-fly transform isn't cached yet.
 *
 * We dynamically import pdfjs because it's CJS/ESM-flaky and only needed
 * inside background functions — keeps the Vercel edge runtime happy.
 */
export function pdfBufferToPageImages(args: RenderArgs): Promise<Buffer[]> {
  return oneAtATime(() => renderPageImages(args));
}

type RenderArgs = {
  buffer: ArrayBuffer | Uint8Array;
  /** Target DPI when rasterizing. 200 is a reasonable balance. */
  dpi?: number;
  /** Hard cap to prevent runaway PDFs. Ignored when `pageNumbers` is given. */
  maxPages?: number;
  /**
   * Explicit 1-based pages to render, e.g. [2,5,6,7,8]. When given, ONLY these
   * pages are rasterized — the expensive part of a big cookbook import is
   * rendering pages nobody asked for, so we skip them rather than render and
   * discard. Out-of-range entries are dropped silently; the caller validates
   * against the real page count and reports that properly.
   */
  pageNumbers?: number[];
  /**
   * Called once, before rendering starts, with the pages actually chosen and
   * the document's real page count. The caller needs both — to record which
   * book page each image came from, and to tell the user when they asked for
   * a page the document doesn't have. A callback rather than a return value
   * so the existing `Buffer[]` signature keeps working everywhere else.
   */
  onSelection?: (info: { selected: number[]; documentPages: number }) => void;
  /** Called after each page is rendered. pageNum is the 1-based source page. */
  onPageRendered?: (pageNum: number, totalPages: number) => void | Promise<void>;
};

async function renderPageImages(args: RenderArgs): Promise<Buffer[]> {
  // 200 DPI renders an A4 page ~1650px wide: still room to crop a cover from a
  // half-page photo (~800px), and ~30% less memory per page than 240 DPI. The
  // AI reads it the same either way — both providers scale images down first.
  const dpi = args.dpi ?? 200;
  const maxPages = args.maxPages ?? 25;

  // pdfjs-dist legacy build is the safest one for server contexts
  const pdfjs: typeof import("pdfjs-dist/legacy/build/pdf.mjs") =
    await import("pdfjs-dist/legacy/build/pdf.mjs");

  // pdfjs-dist explicitly rejects Node's Buffer (`instanceof Buffer` check)
  // even though Buffer extends Uint8Array. Force a plain Uint8Array view —
  // same memory, different prototype, no copy.
  const buf = args.buffer;
  // Copy into a fresh ArrayBuffer — pdfjs transfers ownership and detaches
  // the source. Using a view of a pooled Node Buffer also causes detach errors.
  const data: Uint8Array =
    buf instanceof ArrayBuffer ? new Uint8Array(buf.slice(0)) : new Uint8Array(buf);

  const loadingTask = pdfjs.getDocument({
    data,
    useSystemFonts: true,
    disableFontFace: true,
  });
  const doc = await loadingTask.promise;

  const selected = selectPdfPages(doc.numPages, { maxPages, pageNumbers: args.pageNumbers });

  args.onSelection?.({ selected, documentPages: doc.numPages });

  const totalPages = selected.length;
  const images: Buffer[] = [];
  const scale = dpi / 72; // pdfjs default is 72 DPI

  for (let i = 0; i < selected.length; i++) {
    const pageNum = selected[i]!;
    const page = await doc.getPage(pageNum);
    const viewport = page.getViewport({ scale });

    // Render path differs in node — use OffscreenCanvas-shaped fallback via
    // sharp pipeline. We get the page as raw RGBA pixels through a virtual canvas.
    const canvasFactory = new NodeCanvasFactory();
    const { canvas, context } = canvasFactory.create(viewport.width, viewport.height);

    await page.render({
      canvasContext: context as unknown as CanvasRenderingContext2D,
      viewport,
      canvasFactory,
    } as Parameters<typeof page.render>[0]).promise;

    // @napi-rs/canvas requires an explicit MIME type — unlike node-canvas,
    // bare `toBuffer()` throws StringExpected. We round-trip PNG → sharp →
    // JPEG (mozjpeg q82) because that's lossless on the rasterized output
    // and lets sharp do both the resize and the perceptual encode in one
    // pipeline. See PAGE_IMAGE_WIDTH for the size.
    const png = canvas.toBuffer("image/png");
    // Free the page's pixels now. They live in native memory (~15 MB a page at
    // 200 DPI) that V8 can't see, so garbage collection doesn't hurry to free
    // them: an 8-page batch at 240 DPI grew the process by 172 MiB left alone, 22 MiB
    // shrunk. With three imports rendering at once, the 1 GiB container ran
    // out and was killed, taking every in-flight request with it (2026-12-12).
    canvasFactory.reset({ canvas }, 1, 1);

    const jpeg = await sharp(png)
      .resize({ width: PAGE_IMAGE_WIDTH, withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer();

    images.push(jpeg);
    page.cleanup();
    await args.onPageRendered?.(pageNum, totalPages);
  }

  await doc.cleanup();
  await doc.destroy();
  return images;
}

// --- minimal canvas factory backed by `@napi-rs/canvas` semantics via raw Buffer ---

interface NodeCanvas {
  width: number;
  height: number;
  toBuffer(mime: "image/png" | "image/jpeg" | "image/webp"): Buffer;
}

class NodeCanvasFactory {
  create(width: number, height: number): { canvas: NodeCanvas; context: unknown } {
    // Lazy require — installed in production via `@napi-rs/canvas` peer dep.
    // In Vercel Functions runtime, set NODE_OPTIONS=--no-warnings to silence noise.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createCanvas } = require("@napi-rs/canvas") as typeof import("@napi-rs/canvas");
    const canvas = createCanvas(Math.ceil(width), Math.ceil(height));
    const context = canvas.getContext("2d");
    return { canvas: canvas as unknown as NodeCanvas, context };
  }

  reset(canvasAndContext: { canvas: NodeCanvas }, width: number, height: number) {
    canvasAndContext.canvas.width = Math.ceil(width);
    canvasAndContext.canvas.height = Math.ceil(height);
  }

  destroy(canvasAndContext: { canvas: NodeCanvas | null }) {
    canvasAndContext.canvas = null;
  }
}
