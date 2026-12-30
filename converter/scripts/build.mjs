// Assembles dist/: our source plus the vendored libraries, no bundling.
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = `${root}dist`;
const from = (path) => `${root}node_modules/${path}`;
const vendor = (path) => `${dist}/vendor/${path}`;

await rm(dist, { recursive: true, force: true });
await cp(`${root}src`, dist, { recursive: true });
await mkdir(`${dist}/vendor`, { recursive: true });
await mkdir(`${dist}/fonts`, { recursive: true });
await mkdir(`${dist}/licenses`, { recursive: true });

for (const file of ['index', 'classes', 'const', 'errors', 'types', 'utils', 'worker']) {
  await cp(from(`@ffmpeg/ffmpeg/dist/esm/${file}.js`), vendor(`ffmpeg/${file}.js`));
}
for (const core of ['core', 'core-mt']) {
  for (const file of ['ffmpeg-core.js', 'ffmpeg-core.wasm']) {
    await cp(from(`@ffmpeg/${core}/dist/esm/${file}`), vendor(`${core}/${file}`));
  }
}
for (const file of ['pdf.min.mjs', 'pdf.renderer.min.mjs', 'pdf.worker.min.mjs']) {
  await cp(from(`pdfjs-dist/legacy/build/${file}`), vendor(`pdfjs/${file}`));
}
for (const dir of ['cmaps', 'iccs', 'standard_fonts', 'wasm']) {
  await cp(from(`pdfjs-dist/${dir}`), vendor(`pdfjs/${dir}`), { recursive: true });
}
await cp(from('pdf-lib/dist/pdf-lib.esm.min.js'), vendor('pdf-lib.js'));
await cp(from('fflate/esm/browser.js'), vendor('fflate.js'));
await cp(from('heic-to/dist/csp/heic-to.min.js'), vendor('heic-to.js'));
await cp(from('@fontsource-variable/anybody/files/anybody-latin-standard-normal.woff2'), `${dist}/fonts/anybody.woff2`);
await cp(from('@fontsource-variable/atkinson-hyperlegible-next/files/atkinson-hyperlegible-next-latin-wght-normal.woff2'), `${dist}/fonts/atkinson.woff2`);

const licensed = ['@ffmpeg/ffmpeg', '@ffmpeg/core', '@ffmpeg/core-mt', 'pdfjs-dist', 'pdf-lib', 'fflate', 'heic-to', '@fontsource-variable/anybody', '@fontsource-variable/atkinson-hyperlegible-next'];
const links = [];
for (const name of licensed) {
  const file = (await readdir(from(name))).find((entry) => /^licen[sc]e/i.test(entry));
  if (!file || !existsSync(from(`${name}/${file}`))) throw new Error(`No license file in ${name}`);
  const target = `${name.replace(/^@/, '').replace('/', '-')}.txt`;
  await cp(from(`${name}/${file}`), `${dist}/licenses/${target}`);
  links.push(`<li><a href="${target}">${name}</a></li>`);
}
await writeFile(`${dist}/licenses/index.html`, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>License texts: ext</title><link rel="stylesheet" href="../style.css"><main class="prose"><h1>License texts</h1><ul>${links.join('')}</ul><p><a href="../">Back to the converter</a></p></main></html>\n`);
console.log('Built dist/');
