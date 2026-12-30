# ext

A file converter that runs entirely in the browser, for `ext.pepin.live`. It is a
static site: files are never uploaded, and the server only sends the page.

This folder is separate from the icoSTL website in the rest of this repository.

| From | To |
|---|---|
| Video | MP4, MOV, MKV, WebM, AVI, GIF, or audio only. Trim, smaller file, or a size limit in MB |
| Audio | MP3, M4A, WAV, FLAC, OGG. Trim |
| Images, including HEIC, TIFF and SVG | One combined PDF, or JPG, PNG, WebP |
| PDF | Merge, split, rotate and leave out pages; an image of every page; text |

## Work on it

```bash
npm install
npm run build    # writes dist/, which is the whole site
npm run serve    # http://localhost:8080
npm test         # real conversions in Chromium, checked with ffprobe and poppler
BASE_URL=https://ext.pepin.live/ npm test    # the same, against the live site
```

There is no bundler. `scripts/build.mjs` copies `src/` and the library files into `dist/`.

## Deploy

Upload the contents of `dist/`, including the hidden `.htaccess`, to the web root.

`.htaccess` matters. Its cross-origin isolation headers let ffmpeg use several CPU
cores. Without them the site falls back to one core and encodes video much more slowly.

## How it works

- `media.js` runs FFmpeg as WebAssembly. If the codecs already fit the new container it
  copies them, which takes seconds and loses nothing. Otherwise it re-encodes.
- `pdf.js` uses PDF.js to draw pages and read text, and pdf-lib to build new PDFs.
- `images.js` uses the browser's decoders first, then libheif (HEIC) or FFmpeg (TIFF).
- `dom.js` updates the page in place, so typing and previews survive a redraw.

## Limits

- The first video or audio conversion downloads the engine, about 10 MB compressed. After that it is cached.
- Results are held in memory, so expect trouble with results over about 1 GB, less on phones.
- PDF to text reads real text only. Scanned pages would need OCR.
- PDFs that are locked or protected against changes can't be edited.
