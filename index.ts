import { readdir, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import * as mupdf from "mupdf";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const INPUT_DIR = join(import.meta.dir, "input");
const OUTPUT_DIR = join(import.meta.dir, "output");
const DPI = 200;
const SCALE = DPI / 72; // MuPDF works in 72-dpi point space internally

type Rect = [number, number, number, number]; // [x0, y0, x1, y1] in PDF points

/**
 * Walk the page's StructuredText to collect the bounding boxes of all
 * embedded raster images. These areas will be excluded from inversion.
 */
function collectImageRects(page: mupdf.Page): Rect[] {
  const rects: Rect[] = [];
  page.toStructuredText("preserve-images").walk({
    onImageBlock(bbox) {
      rects.push([bbox[0], bbox[1], bbox[2], bbox[3]]);
    },
  });
  return rects;
}

/**
 * Convert PDF point coordinates → rendered pixmap pixel coordinates.
 *
 * MuPDF renders with origin at top-left; PDF coordinate origin is bottom-left.
 * The page height (in points) is needed to flip the Y axis.
 */
function pdfRectToPixels(
  rect: Rect,
  pageH: number,
  scale: number
): { left: number; top: number; right: number; bottom: number } {
  const [x0, y0, x1, y1] = rect;
  return {
    left: Math.max(0, Math.floor(x0 * scale)),
    // PDF y=0 is at bottom; pixmap y=0 is at top → flip
    top: Math.max(0, Math.floor((pageH - y1) * scale)),
    right: Math.ceil(x1 * scale),
    bottom: Math.ceil((pageH - y0) * scale),
  };
}

/**
 * Apply a true dark-mode transform to a rendered PNG:
 *  - Every pixel that is NOT inside an image region is converted to greyscale
 *    and its luminance is inverted (white→black, black→white).
 *  - Pixels inside image regions are left completely untouched.
 *
 * This gives a clean black-background / white-text result while keeping
 * photos and diagrams exactly as they appeared in the original PDF.
 */
async function applyDarkMode(
  pngBytes: Uint8Array,
  imageRects: Rect[],
  pageH: number
): Promise<Buffer> {
  const { data, info } = await sharp(pngBytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height, channels } = info; // channels === 4 (RGBA)
  const pixels = new Uint8Array(data);

  // Pre-compute image regions in pixel space
  const imagePixelRects = imageRects.map((r) =>
    pdfRectToPixels(r, pageH, SCALE)
  );

  for (let row = 0; row < height; row++) {
    // Fast row-level check: is this row inside any image region?
    const rowRegions = imagePixelRects.filter(
      (r) => row >= r.top && row < r.bottom
    );

    for (let col = 0; col < width; col++) {
      // If this pixel falls inside a preserved image region, skip it
      const inImage = rowRegions.some(
        (r) => col >= r.left && col < r.right
      );
      if (inImage) continue;

      const i = (row * width + col) * channels;
      const r = pixels[i]!;
      const g = pixels[i + 1]!;
      const b = pixels[i + 2]!;

      // Convert to luminance (perceptual weights) then invert
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      const inv = 255 - lum;

      pixels[i] = inv;
      pixels[i + 1] = inv;
      pixels[i + 2] = inv;
      // alpha (pixels[i+3]) is untouched
    }
  }

  return sharp(Buffer.from(pixels.buffer), {
    raw: { width, height, channels },
  })
    .removeAlpha()
    .png()
    .toBuffer();
}

/**
 * Convert a single PDF file to dark mode and write it to outputPath.
 */
async function convertPdf(inputPath: string, outputPath: string) {
  const fileData = await Bun.file(inputPath).arrayBuffer();
  const doc = mupdf.Document.openDocument(
    new Uint8Array(fileData) as unknown as Buffer,
    "application/pdf"
  );

  const pageCount = doc.countPages();
  console.log(`  📄 ${basename(inputPath)} — ${pageCount} page(s)`);

  const outPdf = await PDFDocument.create();

  for (let i = 0; i < pageCount; i++) {
    const page = doc.loadPage(i);
    const [, , w, h] = page.getBounds(); // w, h in PDF points

    // Collect image bounding boxes before rendering
    const imageRects = collectImageRects(page);

    // Render the page at target DPI
    const pixmap = page.toPixmap(
      mupdf.Matrix.scale(SCALE, SCALE),
      mupdf.ColorSpace.DeviceRGB,
      false, // no alpha channel in pixmap
      true   // include annotations
    );

    const pngBytes = pixmap.asPNG();

    // Apply smart dark-mode: invert document areas, preserve image areas
    const processed = await applyDarkMode(pngBytes, imageRects, h);

    // Embed into the output PDF at the original page dimensions
    const img = await outPdf.embedPng(processed);
    const pdfPage = outPdf.addPage([w, h]);
    pdfPage.drawImage(img, { x: 0, y: 0, width: w, height: h });

    process.stdout.write(`    ✔ page ${i + 1}/${pageCount}\n`);
  }

  const outBytes = await outPdf.save();
  await Bun.write(outputPath, outBytes);
  console.log(`  ✅ Saved → ${outputPath}\n`);
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  await mkdir(INPUT_DIR, { recursive: true });
  await mkdir(OUTPUT_DIR, { recursive: true });

  const files = (await readdir(INPUT_DIR)).filter((f) =>
    f.toLowerCase().endsWith(".pdf")
  );

  if (files.length === 0) {
    console.log("⚠️  No PDF files found in ./input/");
    console.log("   Drop some PDFs there and run again.");
    process.exit(0);
  }

  console.log(`\n🌙 Dark-mode PDF converter`);
  console.log(`   Found ${files.length} PDF(s) to convert.\n`);
  console.log(`   Strategy: invert background + text, preserve images.\n`);

  for (const file of files) {
    const inPath = join(INPUT_DIR, file);
    const outPath = join(OUTPUT_DIR, file.replace(/\.pdf$/i, "_dark.pdf"));
    await convertPdf(inPath, outPath);
  }

  console.log("🏁 All done!");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});