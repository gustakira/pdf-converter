# PDF → Dark Mode Converter

Converts PDF files to dark mode using colour inversion + tinting.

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

1. **MuPDF** renders each PDF page to a high-res PNG (200 DPI)
2. **Sharp** inverts the colours and applies a subtle dark tint so the result feels like a proper dark theme rather than a raw negative
3. **pdf-lib** reassembles the processed images into a new PDF preserving original page dimensions

## Stack

- [Bun](https://bun.sh) – runtime
- [MuPDF](https://mupdf.com) – PDF rendering
- [Sharp](https://sharp.pixelplumbing.com) – image processing
- [pdf-lib](https://pdf-lib.js.org) – PDF generation
