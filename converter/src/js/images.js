// Images: decoding, re-encoding, and combining into a PDF.

import { UserError, Cancelled } from './errors.js';
import { MIME, splitName } from './formats.js';

const MAX_SIDE = 16384; // Largest canvas side browsers reliably support.
const MAX_AREA = 100_000_000;

const small = (options) => options.size === 'small';

export const checkAbort = (signal) => { if (signal?.aborted) throw new Cancelled(); };

function loadElement(blob) {
  return new Promise((resolve, reject) => {
    const src = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve({ img, release: () => URL.revokeObjectURL(src) });
    img.onerror = () => { URL.revokeObjectURL(src); reject(new Error('decode failed')); };
    img.src = src;
  });
}

/** Get something drawable from any supported image file. */
async function decode(file, options) {
  try {
    return await loadElement(file);
  } catch { /* The browser cannot open it. Try the decoders below. */ }

  const { ext } = splitName(file.name);
  if (ext === 'heic' || ext === 'heif' || /hei[cf]/.test(file.type)) {
    options.onStatus('Reading HEIC photo');
    try {
      const { heicTo } = await import('../vendor/heic-to.js');
      checkAbort(options.signal);
      return await loadElement(await heicTo({ blob: file, type: 'image/jpeg', quality: 0.95 }));
    } catch (error) {
      if (error instanceof Cancelled) throw error;
      console.error(error);
    }
  }
  try {
    options.onStatus('Reading image');
    const { imageToPng } = await import('./media.js');
    const png = await imageToPng(file, options);
    if (png) return await loadElement(png);
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    console.error(error);
  }
  throw new UserError('This image could not be read. It may be damaged or an unsupported type.');
}

export function toBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) reject(new UserError('This image is too large for the browser to save.'));
      else if (blob.type !== type) reject(new UserError(`This browser cannot save ${type.split('/')[1].toUpperCase()} images. Choose another format.`));
      else resolve(blob);
    }, type, quality);
  });
}

async function draw(file, { opaque }, options) {
  const { img, release } = await decode(file, options);
  try {
    // SVGs without a size report 0; give them a sensible one.
    let width = img.naturalWidth || 1024;
    let height = img.naturalHeight || 1024;
    if (splitName(file.name).ext === 'svg' && Math.max(width, height) < 1024) {
      const up = 1024 / Math.max(width, height);
      width *= up; height *= up;
    }
    const fit = Math.min(1, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_AREA / (width * height)));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * fit));
    canvas.height = Math.max(1, Math.round(height * fit));
    const ctx = canvas.getContext('2d');
    if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    release();
  }
}

/** Convert one image File to jpg, png or webp. Returns a Blob. */
export async function convertImage(file, target, options) {
  options.onStatus('Converting');
  const canvas = await draw(file, { opaque: target === 'jpg' }, options);
  checkAbort(options.signal);
  return toBlob(canvas, MIME[target], small(options) ? 0.7 : 0.92);
}

/** EXIF orientation of a JPEG, or 1 when it has none. */
export function jpegOrientation(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return 1;
  let at = 2;
  while (at + 4 <= view.byteLength) {
    const marker = view.getUint16(at);
    if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) return 1;
    const size = view.getUint16(at + 2);
    const tiff = at + 10;
    if (marker === 0xffe1 && tiff + 8 <= view.byteLength && view.getUint32(at + 4) === 0x45786966) {
      const little = view.getUint16(tiff) === 0x4949;
      const ifd = tiff + view.getUint32(tiff + 4, little);
      if (ifd + 2 > view.byteLength) return 1;
      const count = view.getUint16(ifd, little);
      for (let i = 0; i < count; i += 1) {
        const entry = ifd + 2 + i * 12;
        if (entry + 10 > view.byteLength) return 1;
        if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
      }
      return 1;
    }
    at += 2 + size;
  }
  return 1;
}

const PAPER = { letter: [612, 792], a4: [595.28, 841.89] };
const MARGIN = 36;

async function embed(pdf, file, options) {
  // Upright JPEGs go in byte for byte, so nothing is lost.
  if (!small(options) && /^jpe?g$|^jfif$/.test(splitName(file.name).ext)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (jpegOrientation(bytes) === 1) {
      try { return await pdf.embedJpg(bytes); } catch { /* Not really a JPEG; redraw it below. */ }
    }
  }
  const lossless = !small(options) && /^(png|gif|bmp|svg|ico)$/.test(splitName(file.name).ext);
  const canvas = await draw(file, { opaque: true }, options);
  const blob = await toBlob(canvas, lossless ? 'image/png' : 'image/jpeg', small(options) ? 0.7 : 0.92);
  const bytes = await blob.arrayBuffer();
  return lossless ? pdf.embedPng(bytes) : pdf.embedJpg(bytes);
}

/**
 * Combine images into one PDF, one per page, in order.
 * `onFile(index, error)` is called after each image.
 */
export async function imagesToPdf(files, paper, options) {
  const { PDFDocument } = await import('../vendor/pdf-lib.js');
  const pdf = await PDFDocument.create();
  for (const [i, file] of files.entries()) {
    checkAbort(options.signal);
    options.onStatus(`Adding page ${i + 1} of ${files.length}`);
    let image;
    try {
      image = await embed(pdf, file, options);
    } catch (error) {
      if (error instanceof UserError) throw new UserError(`${file.name}: ${error.message}`);
      throw error;
    }
    if (paper === 'image') {
      // 96 pixels per inch, capped at the PDF limit of 14400 points.
      const scale = Math.min(0.75, 14400 / Math.max(image.width, image.height));
      const [w, h] = [image.width * scale, image.height * scale];
      pdf.addPage([w, h]).drawImage(image, { x: 0, y: 0, width: w, height: h });
    } else {
      let [w, h] = PAPER[paper];
      if (image.width > image.height) [w, h] = [h, w];
      const scale = Math.min((w - 2 * MARGIN) / image.width, (h - 2 * MARGIN) / image.height);
      const [iw, ih] = [image.width * scale, image.height * scale];
      pdf.addPage([w, h]).drawImage(image, { x: (w - iw) / 2, y: (h - ih) / 2, width: iw, height: ih });
    }
    options.onProgress((i + 1) / (files.length + 1));
  }
  return new Blob([await pdf.save()], { type: MIME.pdf });
}
