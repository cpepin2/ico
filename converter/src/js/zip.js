import { Zip, ZipPassThrough } from '../vendor/fflate.js';
import { MIME } from './formats.js';

/** Bundle [{ name, blob }] into one ZIP without recompressing. */
export async function zip(files) {
  const parts = [];
  let failure;
  const archive = new Zip((error, chunk) => {
    if (error) failure = error;
    else parts.push(chunk);
  });
  const used = new Set();
  for (const { name, blob } of files) {
    const entry = new ZipPassThrough(uniqueName(name, used));
    archive.add(entry);
    entry.push(new Uint8Array(await blob.arrayBuffer()), true);
    if (failure) throw failure;
  }
  archive.end();
  return new Blob(parts, { type: MIME.zip });
}

/** "a.jpg", then "a (2).jpg", so nothing is overwritten. */
export function uniqueName(name, used) {
  const dot = name.lastIndexOf('.');
  let candidate = name;
  for (let i = 2; used.has(candidate.toLowerCase()); i += 1) {
    candidate = dot > 0 ? `${name.slice(0, dot)} (${i})${name.slice(dot)}` : `${name} (${i})`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}
