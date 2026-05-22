// Quick script to generate a tiny test PDF in ./input/
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const dir = join(import.meta.dir, "..", "input");
await mkdir(dir, { recursive: true });

const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const boldFont = await pdf.embedFont(StandardFonts.HelveticaBold);

const page = pdf.addPage([612, 792]); // US Letter

// White background (default)
page.drawRectangle({
  x: 0,
  y: 0,
  width: 612,
  height: 792,
  color: rgb(1, 1, 1),
});

// Title
page.drawText("Sample Document", {
  x: 72,
  y: 700,
  size: 28,
  font: boldFont,
  color: rgb(0.1, 0.1, 0.1),
});

// Body text
const lines = [
  "This is a test PDF to verify the dark-mode converter.",
  "It contains standard black text on a white background.",
  "",
  "After conversion the colours should be inverted:",
  "  - Background -- dark charcoal",
  "  - Text -- light / off-white",
  "",
  "Lorem ipsum dolor sit amet, consectetur adipiscing elit.",
  "Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.",
];

let y = 650;
for (const line of lines) {
  page.drawText(line, {
    x: 72,
    y,
    size: 13,
    font,
    color: rgb(0.15, 0.15, 0.15),
  });
  y -= 22;
}

// A coloured box
page.drawRectangle({
  x: 72,
  y: 340,
  width: 200,
  height: 60,
  color: rgb(0.2, 0.5, 0.9),
});
page.drawText("Coloured element", {
  x: 90,
  y: 362,
  size: 14,
  font: boldFont,
  color: rgb(1, 1, 1),
});

const bytes = await pdf.save();
await Bun.write(join(dir, "test.pdf"), bytes);
console.log("✅ Created input/test.pdf");
