# PDF → Dark Mode Converter

Converts PDF files to true dark mode: black background, white text — images untouched.

## Setup

```bash
bun install
```

## Usage

1. Drop PDF files into `./input/`
2. Run the converter:

```bash
bun run convert
# or directly:
bun run index.ts
```

3. Pick up the dark-mode PDFs from `./output/`

Output files are named `<original>_dark.pdf`.

## PDF → EPUB

Also converts PDFs into reflowable EPUB 3 e-books:

```bash
bun run epub
# set the book language (default: und)
bun run epub.ts --lang=pt-BR
```

Output files are named `<original>.epub` in `./output/`.

- Text is extracted with MuPDF and reflowed into paragraphs (line breaks and hyphenation joined, paragraphs split by page breaks merged)
- Headings (`h1`–`h3`) are detected from font size relative to the body text; bold/italic are preserved; bullet lines become lists
- Repeating headers/footers and page numbers are removed
- Embedded images are extracted (deduplicated); the first page is rendered as the cover
- Chapters and the table of contents come from the PDF outline (bookmarks); without one, the book is split every 10 pages
- No colors are forced, so the e-reader's own dark/sepia themes work

Scanned PDFs (images only, no text layer) will produce an EPUB with just the page images, since there's no OCR.

## How it works (dark mode)

1. **MuPDF** walks the page's structured content to collect the bounding boxes of all embedded raster images
2. **MuPDF** renders the page at 200 DPI to a PNG
3. **Per-pixel transform**: every pixel outside an image region is converted to greyscale and luminance-inverted (white→black, black→white). Pixels inside image regions are left completely untouched
4. **pdf-lib** reassembles the pages into a new PDF preserving original dimensions

## Stack

- [Bun](https://bun.sh) – runtime
- [MuPDF](https://mupdf.com) – PDF rendering
- [Sharp](https://sharp.pixelplumbing.com) – image processing
- [pdf-lib](https://pdf-lib.js.org) – PDF generation
