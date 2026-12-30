// Everything that starts from a PDF. PDF.js reads and draws pages; pdf-lib
// builds new files, so merged, split and rotated pages keep their text.

import { UserError } from './errors.js';
import { MIME } from './formats.js';
import { checkAbort, toBlob } from './images.js';

const vendor = (path) => new URL(`../vendor/pdfjs/${path}`, import.meta.url).href;
const MAX_AREA = 60_000_000;

/** Open a PDF File. Returns { doc, close }. */
export async function openPdf(file) {
  const { getDocument, GlobalWorkerOptions } = await import('../vendor/pdfjs/pdf.min.mjs');
  GlobalWorkerOptions.workerSrc = vendor('pdf.worker.min.mjs');
  const task = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    cMapUrl: vendor('cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: vendor('standard_fonts/'),
    wasmUrl: vendor('wasm/'),
    iccUrl: vendor('iccs/'),
    isEvalSupported: false,
  });
  try {
    return { doc: await task.promise, close: () => task.destroy() };
  } catch (error) {
    await task.destroy();
    if (error?.name === 'PasswordException') {
      throw new UserError('This PDF is locked with a password. Save an unlocked copy, then add that.');
    }
    console.error(error);
    throw new UserError('This PDF could not be opened. It may be damaged.');
  }
}

async function drawPage(page, canvas, scale) {
  const viewport = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  await page.render({ canvas, viewport, background: '#fff', intent: 'print' }).promise;
}

/** Draw a small preview of a page (counted from 0) into a canvas. */
export async function drawThumbnail(doc, index, canvas, side) {
  const page = await doc.getPage(index + 1);
  const { width, height } = page.getViewport({ scale: 1 });
  await drawPage(page, canvas, side / Math.max(width, height));
  page.cleanup();
}

/** Render every page. Returns [{ page, blob }]. */
export async function pdfToImages(file, target, dpi, options) {
  options.onStatus('Opening PDF');
  const { doc, close } = await openPdf(file);
  try {
    const canvas = document.createElement('canvas');
    const pages = [];
    for (let n = 1; n <= doc.numPages; n += 1) {
      checkAbort(options.signal);
      options.onStatus(`Page ${n} of ${doc.numPages}`);
      const page = await doc.getPage(n);
      const { width, height } = page.getViewport({ scale: 1 });
      await drawPage(page, canvas, Math.min(dpi / 72, Math.sqrt(MAX_AREA / (width * height))));
      pages.push({ page: n, blob: await toBlob(canvas, MIME[target], 0.92) });
      page.cleanup();
      options.onProgress(n / doc.numPages);
    }
    canvas.width = 0;
    return pages;
  } finally {
    await close();
  }
}

/** Pull the text out of a PDF. Returns a Blob. */
export async function pdfToText(file, options) {
  options.onStatus('Opening PDF');
  const { doc, close } = await openPdf(file);
  try {
    const pages = [];
    for (let n = 1; n <= doc.numPages; n += 1) {
      checkAbort(options.signal);
      options.onStatus(`Page ${n} of ${doc.numPages}`);
      const page = await doc.getPage(n);
      const { items } = await page.getTextContent();
      pages.push(items.map((item) => (item.str ?? '') + (item.hasEOL ? '\n' : '')).join('').trim());
      page.cleanup();
      options.onProgress(n / doc.numPages);
    }
    if (!pages.some(Boolean)) {
      throw new UserError('This PDF has no text in it. It is probably a scan, where each page is a picture.');
    }
    return new Blob([`${pages.join('\n\n')}\n`], { type: 'text/plain;charset=utf-8' });
  } finally {
    await close();
  }
}

/**
 * Build new PDFs out of pages from existing ones.
 * parts: [[{ file, index, rotate }]], one inner list per PDF to create.
 * Returns a Blob for each part.
 */
export async function buildPdfs(parts, options) {
  const { PDFDocument, degrees } = await import('../vendor/pdf-lib.js');
  const sources = new Map();
  const blobs = [];
  for (const [i, part] of parts.entries()) {
    const pdf = await PDFDocument.create();
    // Copy all pages from one file together, so shared fonts and images are stored once.
    const copies = new Map();
    for (const file of new Set(part.map((page) => page.file))) {
      checkAbort(options.signal);
      options.onStatus(`Reading ${file.name}`);
      if (!sources.has(file)) {
        try {
          sources.set(file, await PDFDocument.load(await file.arrayBuffer()));
        } catch (error) {
          console.error(error);
          throw new UserError(/encrypted/i.test(error?.message)
            ? `${file.name} is protected against changes, so its pages can’t be copied.`
            : `${file.name} could not be read. It may be damaged.`);
        }
      }
      const mine = part.filter((page) => page.file === file);
      const copied = await pdf.copyPages(sources.get(file), mine.map((page) => page.index));
      mine.forEach((page, n) => copies.set(page, copied[n]));
    }
    for (const page of part) {
      const copy = pdf.addPage(copies.get(page));
      if (page.rotate) copy.setRotation(degrees((((copy.getRotation().angle + page.rotate) % 360) + 360) % 360));
    }
    options.onStatus(parts.length > 1 ? `Writing PDF ${i + 1} of ${parts.length}` : 'Writing PDF');
    blobs.push(new Blob([await pdf.save()], { type: MIME.pdf }));
    options.onProgress((i + 1) / parts.length);
  }
  return blobs;
}
