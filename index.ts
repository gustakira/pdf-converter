import { readdir, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import * as mupdf from "mupdf";
import sharp from "sharp";
import { PDFDocument } from "pdf-lib";

const INPUT_DIR = join(import.meta.dir, "input");
const OUTPUT_DIR = join(import.meta.dir, "output");
const DPI = 200;

/**
 * Convert a single PDF to dark mode.
 *
 * Strategy:
 *  1. Render each page as a PNG pixmap via MuPDF
 *  2. Use sharp to invert colours and tint for a warm dark-mode feel
 *  3. Reassemble the processed pages into a new PDF with pdf-lib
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
    const [, , w, h] = page.getBounds();

    // Render page to a PNG pixmap
    const scale = DPI / 72; // MuPDF works at 72 dpi internally
    const pixmap = page.toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false, // no alpha
      true // annots
    );

    const pngBytes = pixmap.asPNG();

    // Process with sharp: negate colours, then apply a slight warm tint
    // so the result feels like a proper dark mode rather than a raw invert
    const processed = await sharp(pngBytes)
      .negate({ alpha: false })
      // Shift the inverted white → a dark charcoal (#1a1a2e) and keep text light
      .modulate({ brightness: 0.92, saturation: 0.85 })
      .tint({ r: 26, g: 26, b: 46 }) // subtle cool-dark tint
      .png()
      .toBuffer();

    // Embed into the output PDF
    const img = await outPdf.embedPng(processed);
    const pdfPage = outPdf.addPage([w, h]);
    pdfPage.drawImage(img, {
      x: 0,
      y: 0,
      width: w,
      height: h,
    });

    process.stdout.write(`    ✔ page ${i + 1}/${pageCount}\n`);
  }

  const outBytes = await outPdf.save();
  await Bun.write(outputPath, outBytes);
  console.log(`  ✅ Saved → ${outputPath}\n`);
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  // Ensure directories exist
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