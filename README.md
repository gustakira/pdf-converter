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

## How it works

1. **MuPDF** walks the page's structured content to collect the bounding boxes of all embedded raster images
2. **MuPDF** renders the page at 200 DPI to a PNG
3. **Per-pixel transform**: every pixel outside an image region is converted to greyscale and luminance-inverted (white→black, black→white). Pixels inside image regions are left completely untouched
4. **pdf-lib** reassembles the pages into a new PDF preserving original dimensions

## Stack

- [Bun](https://bun.sh) – runtime
- [MuPDF](https://mupdf.com) – PDF rendering
- [Sharp](https://sharp.pixelplumbing.com) – image processing
- [pdf-lib](https://pdf-lib.js.org) – PDF generation
