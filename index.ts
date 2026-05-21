import { readdir, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import * as mupdf from "mupdf";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const INPUT_DIR = join(import.meta.dir, "input");
const OUTPUT_DIR = join(import.meta.dir, "output");
const DPI = 200;
const SCALE = DPI / 72; // MuPDF internal space is 72 dpi

/** Bounding box already in rendered-pixmap pixel coordinates. */
interface PixelRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Run the page through a custom Device to intercept every fillImage /
 * fillImageMask callback. This is the only reliable way to catch images that
 * live inside Form XObjects, patterns, or other indirect PDF containers that
 * toStructuredText() misses.
 *
 * We pass the same SCALE matrix that we use for rendering, so the ctm values
 * MuPDF hands back are already in pixmap-pixel space — no manual Y-flip or
 * page-origin offsetting needed.
 */
function collectImageRects(page: mupdf.Page): PixelRect[] {
  const rects: PixelRect[] = [];
  const PADDING = 3; // extra pixels around each rect to absorb anti-aliasing

  /** Transform the image's unit-square corners through ctm to get the bbox. */
  function addRect(ctm: mupdf.Matrix) {
    const [a, b, c, d, e, f] = ctm;
    // The four corners of the unit square [0,0]-[1,1] under the affine ctm:
    const xs = [e, a + e, c + e, a + c + e];
    const ys = [f, b + f, d + f, b + d + f];
    rects.push({
      left:   Math.max(0, Math.floor(Math.min(...xs)) - PADDING),
      top:    Math.max(0, Math.floor(Math.min(...ys)) - PADDING),
      right:  Math.ceil(Math.max(...xs)) + PADDING,
      bottom: Math.ceil(Math.max(...ys)) + PADDING,
    });
  }

  const device = new mupdf.Device({
    // Raster image drawn directly
    fillImage(
      _image: mupdf.Image,
      ctm: mupdf.Matrix,
      _alpha: number
    ) {
      addRect(ctm);
    },
    // Image used as a stencil mask (still occupies the same pixel area)
    fillImageMask(
      _image: mupdf.Image,
      ctm: mupdf.Matrix,
      _colorspace: mupdf.ColorSpace,
      _color: number[],
      _alpha: number
    ) {
      addRect(ctm);
    },
  });

  // Run with the same scale matrix we use for toPixmap() so ctm is in pixels
  page.run(device, mupdf.Matrix.scale(SCALE, SCALE));
  device.close();

  return rects;
}

/**
 * Per-pixel dark-mode transform:
 *   • Pixels inside any image rect  → left completely untouched
 *   • All other pixels              → greyscale + luminance-inverted
 *                                     (white bg → black, dark text → white)
 */
async function applyDarkMode(
  pngBytes: Uint8Array,
  imageRects: PixelRect[]
): Promise<Buffer> {
  const { data, info } = await sharp(pngBytes)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height, channels } = info; // channels === 4 (RGBA)
  const pixels = new Uint8Array(data);

  for (let row = 0; row < height; row++) {
    // Pre-filter rects that overlap this row (avoids redundant .some() work)
    const rowRects = imageRects.filter((r) => row >= r.top && row < r.bottom);

    for (let col = 0; col < width; col++) {
      // Skip pixels that fall inside a preserved image region
      if (rowRects.some((r) => col >= r.left && col < r.right)) continue;

      const i = (row * width + col) * channels;
      const r = pixels[i]!;
      const g = pixels[i + 1]!;
      const b = pixels[i + 2]!;

      // Perceptual luminance → invert → store as neutral grey
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      const inv = 255 - lum;

      pixels[i]     = inv;
      pixels[i + 1] = inv;
      pixels[i + 2] = inv;
      // alpha (pixels[i+3]) untouched
    }
  }

  return sharp(Buffer.from(pixels.buffer), {
    raw: { width, height, channels },
  })
    .removeAlpha()
    .png()
    .toBuffer();
}

// ── per-file conversion ───────────────────────────────────────────────────────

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
    const [, , w, h] = page.getBounds(); // page dimensions in PDF points

    // 1. Collect image rects in pixel space via Device callbacks
    const imageRects = collectImageRects(page);

    // 2. Render page at target DPI
    const pixmap = page.toPixmap(
      mupdf.Matrix.scale(SCALE, SCALE),
      mupdf.ColorSpace.DeviceRGB,
      false, // no alpha in pixmap
      true   // include annotations
    );
    const pngBytes = pixmap.asPNG();

    // 3. Selective dark-mode transform
    const processed = await applyDarkMode(pngBytes, imageRects);

    // 4. Embed processed page into output PDF at original dimensions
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