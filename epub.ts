import { readdir, mkdir } from "node:fs/promises";
import { join, basename } from "node:path";
import * as mupdf from "mupdf";
import { createZip, type ZipEntry } from "./lib/zip.ts";

const INPUT_DIR = join(import.meta.dir, "input");
const OUTPUT_DIR = join(import.meta.dir, "output");
const PAGES_PER_CHAPTER_FALLBACK = 10; // when the PDF has no outline
const MIN_IMAGE_PX = 24; // skip icons, bullets, rules
type OutlineItem = NonNullable<ReturnType<mupdf.Document["loadOutline"]>>[number];
const LANG_ARG = process.argv.find((a) => a.startsWith("--lang="))?.slice(7);

// ── extracted content model ──────────────────────────────────────────────────

interface Run {
  text: string;
  bold: boolean;
  italic: boolean;
  size: number;
}

interface TextBlock {
  kind: "text";
  page: number;
  runs: Run[]; // lines already joined into a single flow
  size: number; // dominant font size of the block
  top: number;
  bottom: number;
  pageHeight: number;
}

interface ImageBlock {
  kind: "image";
  page: number;
  href: string;
}

type Block = TextBlock | ImageBlock;

interface ImageFile {
  href: string;
  mediaType: string;
  data: Uint8Array;
}

const BULLET = /^\s*[●•◦▪▫■□‣⁃∙·–—\-*]\s+/;
const BIDI_CONTROLS = /^[\u200E\u200F\u202A-\u202E\u2066-\u2069]$/;

// ── helpers ──────────────────────────────────────────────────────────────────

const escapeXml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    // strip control chars that are illegal in XML
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");

const blockText = (b: TextBlock) => b.runs.map((r) => r.text).join("");

/** Append text to a run list, merging with the previous run when styles match. */
function pushRun(runs: Run[], run: Run) {
  const last = runs[runs.length - 1];
  if (last && last.bold === run.bold && last.italic === run.italic) {
    last.text += run.text;
    last.size = Math.max(last.size, run.size);
  } else {
    runs.push({ ...run });
  }
}

/** Join a line onto a flow, handling end-of-line hyphenation. */
function appendLine(flow: Run[], line: Run[]) {
  if (line.length === 0) return;
  const last = flow[flow.length - 1];
  const firstChar = line[0]!.text.trimStart()[0] ?? "";
  if (last) {
    const trimmed = last.text.trimEnd();
    if (/[\p{L}]-$/u.test(trimmed) && /\p{Ll}/u.test(firstChar)) {
      last.text = trimmed.slice(0, -1); // "conver-" + "sion" → "conversion"
      line[0]!.text = line[0]!.text.trimStart();
    } else if (!/\s$/.test(last.text)) {
      last.text += " ";
    }
  }
  for (const r of line) pushRun(flow, r);
}

/** Encode a MuPDF image as PNG/JPEG bytes, or null if it should be skipped. */
function encodeImage(
  image: mupdf.Image,
): { data: Uint8Array; ext: string; mediaType: string } | null {
  if (image.getImageMask()) return null; // stencil masks are decorative
  if (image.getWidth() < MIN_IMAGE_PX || image.getHeight() < MIN_IMAGE_PX)
    return null;

  let pix = image.toPixmap();
  const csName = pix.getColorSpace()?.getName() ?? "";
  if (!/rgb|gray/i.test(csName)) {
    pix = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB, true);
  }

  const large = pix.getWidth() * pix.getHeight() > 200 * 200;
  if (large && !pix.getAlpha()) {
    return { data: pix.asJPEG(85), ext: "jpg", mediaType: "image/jpeg" };
  }
  return { data: pix.asPNG(), ext: "png", mediaType: "image/png" };
}

// ── extraction ───────────────────────────────────────────────────────────────

function extractPage(
  page: mupdf.Page,
  pageIndex: number,
  images: ImageFile[],
  seenImages: Map<string, string>,
): Block[] {
  const [, y0, , y1] = page.getBounds();
  const pageHeight = y1 - y0;
  const blocks: Block[] = [];
  const stext = page.toStructuredText("preserve-images");

  let flow: Run[] = [];
  let line: Run[] = [];
  let sizeWeights = new Map<number, number>();
  let blockTop = 0;
  let blockBottom = 0;
  let afterBidiEnd = false;

  stext.walk({
    onImageBlock(_bbox, _transform, image) {
      const encoded = encodeImage(image);
      if (!encoded) return;
      const key = Bun.hash(encoded.data).toString(36);
      let href = seenImages.get(key);
      if (!href) {
        href = `images/img${images.length + 1}.${encoded.ext}`;
        images.push({ href, mediaType: encoded.mediaType, data: encoded.data });
        seenImages.set(key, href);
      }
      blocks.push({ kind: "image", page: pageIndex, href });
    },
    beginTextBlock(bbox) {
      flow = [];
      sizeWeights = new Map();
      blockTop = bbox[1] - y0;
      blockBottom = bbox[3] - y0;
    },
    beginLine() {
      line = [];
    },
    onChar(c, _origin, font, size) {
      // Google Docs & co. wrap every word in bidi overrides (LRO … PDF) and
      // drop the real spaces: turn "PDF LRO" boundaries back into a space.
      if (BIDI_CONTROLS.test(c)) {
        if (c === "\u202C") afterBidiEnd = true;
        else if (c === "\u202D" && afterBidiEnd) {
          const last = line[line.length - 1];
          if (last && !/\s$/.test(last.text)) last.text += " ";
          afterBidiEnd = false;
        }
        return;
      }
      afterBidiEnd = false;
      const rounded = Math.round(size * 2) / 2;
      sizeWeights.set(rounded, (sizeWeights.get(rounded) ?? 0) + 1);
      const name = font.getName();
      pushRun(line, {
        text: c,
        bold: font.isBold() || /bold|black|heavy|semibold/i.test(name),
        italic: font.isItalic() || /italic|oblique/i.test(name),
        size: rounded,
      });
    },
    endLine() {
      appendLine(flow, line);
    },
    endTextBlock() {
      const text = flow.map((r) => r.text).join("").trim();
      if (!text) return;
      let size = 0;
      let best = -1;
      for (const [s, n] of sizeWeights) {
        if (n > best) [size, best] = [s, n];
      }
      blocks.push({
        kind: "text",
        page: pageIndex,
        runs: flow,
        size,
        top: blockTop,
        bottom: blockBottom,
        pageHeight,
      });
    },
  });

  return blocks;
}

/**
 * Drop running headers/footers and bare page numbers: short blocks in the
 * top/bottom margin whose text (digits normalised) repeats across pages.
 */
function removeHeadersFooters(blocks: Block[], pageCount: number): Block[] {
  const isMargin = (b: TextBlock) =>
    b.bottom < b.pageHeight * 0.08 || b.top > b.pageHeight * 0.92;
  const norm = (b: TextBlock) =>
    blockText(b).trim().replace(/\d+/g, "#").toLowerCase();

  const pagesByKey = new Map<string, Set<number>>();
  for (const b of blocks) {
    if (b.kind !== "text" || !isMargin(b)) continue;
    const key = norm(b);
    if (!pagesByKey.has(key)) pagesByKey.set(key, new Set());
    pagesByKey.get(key)!.add(b.page);
  }
  const threshold = Math.max(3, pageCount * 0.3);

  return blocks.filter((b) => {
    if (b.kind !== "text" || !isMargin(b)) return true;
    const text = blockText(b).trim();
    if (/^[\divxlcdm\s\-–—|.]+$/i.test(text) && text.length < 12) return false;
    return (pagesByKey.get(norm(b))?.size ?? 0) < Math.min(threshold, pageCount);
  });
}

/** Most common font size across all body text, weighted by characters. */
function bodyFontSize(blocks: Block[]): number {
  const weights = new Map<number, number>();
  for (const b of blocks) {
    if (b.kind !== "text") continue;
    weights.set(b.size, (weights.get(b.size) ?? 0) + blockText(b).length);
  }
  let size = 10;
  let best = -1;
  for (const [s, n] of weights) if (n > best) [size, best] = [s, n];
  return size;
}

function headingLevel(b: TextBlock, body: number): 0 | 1 | 2 | 3 {
  const text = blockText(b).trim();
  if (text.length > 160) return 0;
  const ratio = b.size / body;
  if (ratio >= 1.6) return 1;
  if (ratio >= 1.3) return 2;
  if (ratio >= 1.12 || (b.runs.every((r) => r.bold) && text.length < 80))
    return 3;
  return 0;
}

/** Merge paragraphs that were split by a column or page break mid-sentence. */
function mergeBrokenParagraphs(blocks: Block[], body: number): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (
      b.kind === "text" &&
      prev?.kind === "text" &&
      headingLevel(prev, body) === 0 &&
      headingLevel(b, body) === 0 &&
      !/[.!?:;"”»)\]]\s*$/.test(blockText(prev)) &&
      /^\s*\p{Ll}/u.test(blockText(b))
    ) {
      appendLine(prev.runs, b.runs);
      continue;
    }
    out.push(b);
  }
  return out;
}

// ── XHTML rendering ──────────────────────────────────────────────────────────

function renderRuns(runs: Run[], withStyle: boolean): string {
  return runs
    .map((r) => {
      let html = escapeXml(r.text.replace(/\s+/g, " "));
      if (!withStyle || !r.text.trim()) return html;
      if (r.italic) html = `<em>${html}</em>`;
      if (r.bold) html = `<strong>${html}</strong>`;
      return html;
    })
    .join("")
    .trim();
}

function renderChapter(
  title: string,
  blocks: Block[],
  pages: number[],
  body: number,
  lang: string,
): string {
  const parts: string[] = [];
  const pending = [...pages]; // page anchors not yet emitted
  const anchorsUpTo = (page: number) => {
    while (pending.length && pending[0]! <= page) {
      parts.push(`<div id="page-${pending.shift()! + 1}"></div>`);
    }
  };

  let inList = false;
  const closeList = () => {
    if (inList) parts.push("</ul>");
    inList = false;
  };

  for (const b of blocks) {
    if (b.kind === "image") {
      closeList();
      anchorsUpTo(b.page);
      parts.push(`<figure><img src="${b.href}" alt=""/></figure>`);
      continue;
    }
    const level = headingLevel(b, body);
    const bullet = level === 0 && BULLET.test(blockText(b));
    if (!bullet) closeList();
    if (!inList) anchorsUpTo(b.page); // anchors can't sit directly in <ul>

    if (bullet) {
      const runs = b.runs.map((r) => ({ ...r }));
      runs[0]!.text = runs[0]!.text.replace(BULLET, "");
      const html = renderRuns(runs, true);
      if (!html) continue;
      if (!inList) parts.push("<ul>");
      inList = true;
      parts.push(`<li>${html}</li>`);
      continue;
    }

    const html = renderRuns(b.runs, level === 0);
    if (!html) continue;
    parts.push(level ? `<h${level}>${html}</h${level}>` : `<p>${html}</p>`);
  }
  closeList();
  anchorsUpTo(Infinity);

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head>
<meta charset="UTF-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
${parts.join("\n")}
</body>
</html>
`;
}

const STYLE_CSS = `body { margin: 0 4%; line-height: 1.5; }
p { margin: 0 0 0.8em; text-align: justify; hyphens: auto; -webkit-hyphens: auto; }
h1, h2, h3 { line-height: 1.25; text-align: left; page-break-after: avoid; break-after: avoid; }
h1 { font-size: 1.6em; margin: 1.2em 0 0.6em; }
h2 { font-size: 1.3em; margin: 1em 0 0.5em; }
h3 { font-size: 1.1em; margin: 0.9em 0 0.4em; }
figure { margin: 1em 0; text-align: center; page-break-inside: avoid; break-inside: avoid; }
img { max-width: 100%; height: auto; }
ul { margin: 0 0 0.8em; padding-left: 1.4em; }
li { margin: 0 0 0.3em; }
`;

// ── chapters & navigation ────────────────────────────────────────────────────

interface Chapter {
  title: string;
  file: string;
  firstPage: number;
  lastPage: number;
}

function buildChapters(
  outline: OutlineItem[] | null,
  pageCount: number,
): Chapter[] {
  const starts = new Map<number, string>();
  for (const item of outline ?? []) {
    if (item.page !== undefined && item.page >= 0 && !starts.has(item.page)) {
      starts.set(item.page, item.title?.trim() || `Página ${item.page + 1}`);
    }
  }
  if (starts.size === 0) {
    for (let p = 0; p < pageCount; p += PAGES_PER_CHAPTER_FALLBACK) {
      const end = Math.min(p + PAGES_PER_CHAPTER_FALLBACK, pageCount);
      starts.set(p, `Páginas ${p + 1}–${end}`);
    }
  }
  if (!starts.has(0)) starts.set(0, "Início");

  const sorted = [...starts.entries()].sort((a, b) => a[0] - b[0]);
  return sorted.map(([firstPage, title], i) => ({
    title,
    file: `chapter${String(i + 1).padStart(3, "0")}.xhtml`,
    firstPage,
    lastPage: (sorted[i + 1]?.[0] ?? pageCount) - 1,
  }));
}

function hrefForPage(chapters: Chapter[], page: number): string {
  const ch =
    chapters.find((c) => page >= c.firstPage && page <= c.lastPage) ??
    chapters[0]!;
  return page === ch.firstPage ? ch.file : `${ch.file}#page-${page + 1}`;
}

interface NavItem {
  title: string;
  href: string;
  children: NavItem[];
}

function buildNav(
  outline: OutlineItem[] | null,
  chapters: Chapter[],
): NavItem[] {
  if (!outline?.length) {
    return chapters.map((c) => ({ title: c.title, href: c.file, children: [] }));
  }
  const walk = (items: OutlineItem[]): NavItem[] =>
    items.flatMap((item) => {
      const children = walk(item.down ?? []);
      if (item.page === undefined || item.page < 0) return children;
      return [
        {
          title: item.title?.trim() || `Página ${item.page + 1}`,
          href: hrefForPage(chapters, item.page),
          children,
        },
      ];
    });
  const nav = walk(outline);
  // Make sure a leading chapter not in the outline is reachable
  if (chapters[0] && !nav.some((n) => n.href === chapters[0]!.file)) {
    nav.unshift({ title: chapters[0].title, href: chapters[0].file, children: [] });
  }
  return nav;
}

function renderNavXhtml(nav: NavItem[], title: string, lang: string): string {
  const list = (items: NavItem[]): string =>
    `<ol>\n${items
      .map(
        (i) =>
          `<li><a href="${escapeXml(i.href)}">${escapeXml(i.title)}</a>${
            i.children.length ? list(i.children) : ""
          }</li>`,
      )
      .join("\n")}\n</ol>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head><meta charset="UTF-8"/><title>${escapeXml(title)}</title></head>
<body>
<nav epub:type="toc" id="toc"><h1>${escapeXml(title)}</h1>
${list(nav)}
</nav>
</body>
</html>
`;
}

function renderNcx(nav: NavItem[], title: string, uid: string): string {
  let order = 0;
  const points = (items: NavItem[]): string =>
    items
      .map((i) => {
        order++;
        return `<navPoint id="np${order}" playOrder="${order}"><navLabel><text>${escapeXml(
          i.title,
        )}</text></navLabel><content src="${escapeXml(i.href)}"/>${points(
          i.children,
        )}</navPoint>`;
      })
      .join("\n");
  const body = points(nav);
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${uid}"/></head>
<docTitle><text>${escapeXml(title)}</text></docTitle>
<navMap>
${body}
</navMap>
</ncx>
`;
}

// ── per-file conversion ──────────────────────────────────────────────────────

async function convertPdfToEpub(inputPath: string, outputPath: string) {
  const fileData = await Bun.file(inputPath).arrayBuffer();
  const doc = mupdf.Document.openDocument(
    new Uint8Array(fileData) as unknown as Buffer,
    "application/pdf",
  );

  const pageCount = doc.countPages();
  console.log(`  📄 ${basename(inputPath)} — ${pageCount} page(s)`);

  const title =
    doc.getMetaData("info:Title")?.trim() ||
    basename(inputPath).replace(/\.pdf$/i, "");
  const author = doc.getMetaData("info:Author")?.trim() || "";
  const lang = LANG_ARG || "und";
  const uid = `urn:uuid:${crypto.randomUUID()}`;

  // 1. Extract text + images from every page
  const images: ImageFile[] = [];
  const seenImages = new Map<string, string>();
  let blocks: Block[] = [];
  for (let i = 0; i < pageCount; i++) {
    blocks.push(...extractPage(doc.loadPage(i), i, images, seenImages));
    process.stdout.write(`    ✔ page ${i + 1}/${pageCount}\r`);
  }
  process.stdout.write("\n");

  // 2. Clean up layout artefacts
  blocks = removeHeadersFooters(blocks, pageCount);
  const body = bodyFontSize(blocks);
  blocks = mergeBrokenParagraphs(blocks, body);

  // 3. Cover: render the first page
  const coverPix = doc
    .loadPage(0)
    .toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false, true);
  const cover = coverPix.asJPEG(85);

  // 4. Split into chapters and build navigation
  let outline: OutlineItem[] | null = null;
  try {
    outline = doc.loadOutline();
  } catch {
    outline = null;
  }
  const chapters = buildChapters(outline, pageCount);
  const nav = buildNav(outline, chapters);

  const chapterFiles = chapters.map((c) => {
    const chBlocks = blocks.filter(
      (b) => b.page >= c.firstPage && b.page <= c.lastPage,
    );
    const pages: number[] = [];
    for (let p = c.firstPage; p <= c.lastPage; p++) pages.push(p);
    return {
      file: c.file,
      html: renderChapter(c.title, chBlocks, pages, body, lang),
    };
  });

  // 5. Package
  const modified = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const manifest = [
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`,
    `<item id="css" href="style.css" media-type="text/css"/>`,
    `<item id="cover-image" href="images/cover.jpg" media-type="image/jpeg" properties="cover-image"/>`,
    `<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>`,
    ...chapterFiles.map(
      (c, i) =>
        `<item id="ch${i + 1}" href="${c.file}" media-type="application/xhtml+xml"/>`,
    ),
    ...images.map(
      (img, i) =>
        `<item id="img${i + 1}" href="${img.href}" media-type="${img.mediaType}"/>`,
    ),
  ];
  const spine = [
    `<itemref idref="cover" linear="yes"/>`,
    ...chapterFiles.map((_, i) => `<itemref idref="ch${i + 1}"/>`),
  ];

  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${lang}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="bookid">${uid}</dc:identifier>
<dc:title>${escapeXml(title)}</dc:title>
${author ? `<dc:creator>${escapeXml(author)}</dc:creator>\n` : ""}<dc:language>${lang}</dc:language>
<meta property="dcterms:modified">${modified}</meta>
<meta name="cover" content="cover-image"/>
</metadata>
<manifest>
${manifest.join("\n")}
</manifest>
<spine toc="ncx">
${spine.join("\n")}
</spine>
</package>
`;

  const coverXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${lang}" lang="${lang}">
<head><meta charset="UTF-8"/><title>${escapeXml(title)}</title>
<style>body{margin:0;text-align:center}img{max-width:100%;max-height:100vh}</style></head>
<body epub:type="cover"><img src="images/cover.jpg" alt="${escapeXml(title)}"/></body>
</html>
`;

  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`;

  const entries: ZipEntry[] = [
    { path: "mimetype", data: "application/epub+zip", store: true }, // must be first
    { path: "META-INF/container.xml", data: containerXml },
    { path: "OEBPS/content.opf", data: opf },
    { path: "OEBPS/nav.xhtml", data: renderNavXhtml(nav, title, lang) },
    { path: "OEBPS/toc.ncx", data: renderNcx(nav, title, uid) },
    { path: "OEBPS/style.css", data: STYLE_CSS },
    { path: "OEBPS/cover.xhtml", data: coverXhtml },
    { path: "OEBPS/images/cover.jpg", data: cover, store: true },
    ...chapterFiles.map((c) => ({ path: `OEBPS/${c.file}`, data: c.html })),
    ...images.map((img) => ({
      path: `OEBPS/${img.href}`,
      data: img.data,
      store: true, // already compressed
    })),
  ];

  await Bun.write(outputPath, createZip(entries));
  console.log(
    `  📚 ${chapters.length} chapter(s), ${images.length} image(s)`,
  );
  console.log(`  ✅ Saved → ${outputPath}\n`);
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  await mkdir(INPUT_DIR, { recursive: true });
  await mkdir(OUTPUT_DIR, { recursive: true });

  const files = (await readdir(INPUT_DIR)).filter((f) =>
    f.toLowerCase().endsWith(".pdf"),
  );

  if (files.length === 0) {
    console.log("⚠️  No PDF files found in ./input/");
    console.log("   Drop some PDFs there and run again.");
    process.exit(0);
  }

  console.log(`\n📖 PDF → EPUB converter`);
  console.log(`   Found ${files.length} PDF(s) to convert.\n`);

  for (const file of files) {
    const inPath = join(INPUT_DIR, file);
    const outPath = join(OUTPUT_DIR, file.replace(/\.pdf$/i, ".epub"));
    try {
      await convertPdfToEpub(inPath, outPath);
    } catch (err) {
      console.error(`  ❌ Failed to convert ${file}:`, err);
    }
  }

  console.log("🏁 All done!");
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
