// Runs real conversions in Chromium and checks the results with native tools.
// Sections run at the same time, each with its own server, browser and files.
// Run one with: node test/e2e.mjs video
// Test the live site with: BASE_URL=https://ext.pepin.live/ npm test
// Needs ffmpeg, ffprobe, poppler (pdfinfo, pdftotext), Python with Pillow, unzip and Playwright.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { serve } from '../scripts/serve.mjs';

const SECTIONS = ['video', 'sound', 'trim', 'compress', 'audio', 'image', 'pdf', ...(process.env.BASE_URL ? [] : ['fallback'])];
const section = process.argv[2];
if (!section) {
  const codes = await Promise.all(SECTIONS.map((name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name]);
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('close', (code) => { console.log(output.trimEnd()); resolve(code); });
  })));
  console.log(codes.some(Boolean) ? '\nSome checks failed' : '\nEverything passed');
  process.exit(codes.some(Boolean) ? 1 : 0);
}
const port = 8123 + SECTIONS.indexOf(section);

const { chromium } = createRequire(import.meta.url)('playwright');
const tmp = fileURLToPath(new URL(`./tmp/${section}`, import.meta.url));
rmSync(tmp, { recursive: true, force: true });
mkdirSync(`${tmp}/out`, { recursive: true });
const f = (name) => `${tmp}/${name}`;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const ff = (...args) => run('ffmpeg', '-v', 'error', '-y', ...args);

// ---- Fixtures
const picture = ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=4'];
const sound = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=4'];
ff(...picture, ...sound, '-c:v', 'libx264', '-g', '50', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f('clip one.mov'));
ff(...picture, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f('silent.mp4'));
ff(...picture, ...sound, '-c:v', 'libvpx', '-c:a', 'libopus', f('web.webm'));
ff(...sound, '-c:a', 'pcm_s16le', f('tone.wav'));
ff('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=10', '-f', 'lavfi', '-i', 'anoisesrc=d=10', '-c:v', 'libx264', '-crf', '10', '-c:a', 'aac', f('big.mp4'));
run('python3', '-c', `
from PIL import Image, ImageDraw
t='${tmp}/'
im=Image.new('RGB',(800,400),'#d33'); ImageDraw.Draw(im).rectangle((0,0,100,100),fill='#fff'); im.save(t+'wide.jpg')
ex=Image.Exif(); ex[0x0112]=6; im.save(t+'sideways.jpg',exif=ex)
Image.new('RGBA',(300,500),(0,120,255,128)).save(t+'clear.png')
Image.new('RGB',(200,200),'#0a0').save(t+'scan.tiff')
def pdf(name,words):
    pages=[]
    for w in words:
        p=Image.new('RGB',(425,550),'white'); ImageDraw.Draw(p).text((50,50),w,fill='black'); pages.append(p)
    pages[0].save(t+name,save_all=True,append_images=pages[1:])
pdf('scanned.pdf',['one','two'])
`);
// A small PDF with real text, written by hand so there is no extra dependency.
run('python3', '-c', `
def make(name, words):
    objs=[b'<</Type/Catalog/Pages 2 0 R>>', None, b'<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>']; kids=[]
    for w in words:
        s=f'BT /F1 36 Tf 72 700 Td ({w}) Tj 0 -50 Td (second line) Tj ET'.encode()
        objs.append(b'<</Length %d>>stream\\n%s\\nendstream'%(len(s),s)); c=len(objs)
        objs.append(b'<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents %d 0 R/Resources<</Font<</F1 3 0 R>>>>>>'%c); kids.append(len(objs))
    objs[1]=b'<</Type/Pages/Count %d/Kids[%s]>>'%(len(kids),b' '.join(b'%d 0 R'%k for k in kids))
    out=b'%PDF-1.4\\n'; at=[]
    for i,o in enumerate(objs): at.append(len(out)); out+=b'%d 0 obj'%(i+1)+o+b'endobj\\n'
    x=len(out); out+=b'xref\\n0 %d\\n0000000000 65535 f \\n'%(len(objs)+1)+b''.join(b'%010d 00000 n \\n'%a for a in at)+b'trailer<</Size %d/Root 1 0 R>>startxref\\n%d\\n%%%%EOF'%(len(objs)+1,x)
    open('${tmp}/'+name,'wb').write(out)
make('alpha.pdf',['Alpha1','Alpha2','Alpha3']); make('beta.pdf',['Beta1','Beta2'])
`);

// ---- Helpers
let passed = 0; const failures = [];
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log(`  ok   ${name}`); } else { failures.push(name); console.log(`  FAIL ${name} ${detail}`); } };
const probe = (file) => {
  const info = JSON.parse(run('ffprobe', '-v', 'error', '-of', 'json', '-show_format', '-show_streams', file));
  const s = (type) => info.streams.find((x) => x.codec_type === type);
  return { v: s('video')?.codec_name, a: s('audio')?.codec_name, d: Number(info.format.duration), w: s('video')?.width, h: s('video')?.height };
};
const pdf = (file) => { const t = run('pdfinfo', '-l', '99', file); return { pages: Number(/Pages:\s+(\d+)/.exec(t)[1]), text: run('pdftotext', '-layout', file, '-'), rot: [...t.matchAll(/Page\s+\d+ rot:\s+(\d+)/g)].map((m) => Number(m[1])) }; };
const listZip = (file) => run('unzip', '-Z1', file).trim().split('\n');

const server = await serve(port, { isolated: section !== 'fallback' });
const browser = await chromium.launch();
const errors = [];
async function open(files, options = {}) {
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1100, height: 900 }, ...options });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) errors.push(m.text()); });
  await page.goto(process.env.BASE_URL ?? `http://127.0.0.1:${port}/`);
  await page.setInputFiles('#picker', files.map(f));
  return page;
}
const pick = (page, kind, field, value) => page.check(`#${kind}-${field}-${value}`, { force: true });
async function go(page, kind) {
  await page.locator(`#go-${kind}:enabled`).dblclick(); // The second click must not stop it.
  await page.waitForFunction((k) => !document.querySelector(`#stop-${k}`), kind, { timeout: 240_000 });
}
let n = 0;
async function save(page, locator) {
  const [download] = await Promise.all([page.waitForEvent('download'), locator.click()]);
  const path = `${tmp}/out/${n += 1}-${download.suggestedFilename()}`;
  await download.saveAs(path);
  return path;
}
const lastSave = (page) => page.locator('.outputs a').last();
const itemSave = (page) => page.locator('.file .outputs a').last();

let page; let out;
if (section === 'video' || section === 'sound') {
page = await open(['clip one.mov']);
check('threaded engine is available', await page.evaluate(() => crossOriginIsolated));
const formats = [['mp4', 'h264', 'aac'], ['mov', 'h264', 'aac'], ['mkv', 'h264', 'aac'], ['webm', 'vp8', 'opus'], ['avi', 'mpeg4', 'mp3'], ['gif', 'gif', undefined], ['mp3', undefined, 'mp3'], ['m4a', undefined, 'aac'], ['wav', undefined, 'pcm_s16le'], ['flac', undefined, 'flac'], ['ogg', undefined, 'vorbis']];
for (const [ext, v, a] of formats.filter((row) => Boolean(row[1]) === (section === 'video'))) {
  await pick(page, 'video', 'target', ext);
  await go(page, 'video');
  if (!(await page.locator('.outputs a').count())) { check(`mov to ${ext}`, false, await page.locator('.file-status').innerText()); continue; }
  const p = probe(await save(page, lastSave(page)));
  check(`mov to ${ext}`, p.v === v && p.a === a && Math.abs(p.d - 4) < 0.4, JSON.stringify(p));
}
await page.context().close();
}

if (section === 'trim') {
page = await open(['clip one.mov']);
await page.click('[id^=trim-]');
await page.fill('[id^=start-time]', '0:01.5'); await page.fill('[id^=end-time]', '3.5'); // Then straight to Convert: typing must not be lost.
await go(page, 'video');
out = await save(page, lastSave(page));
check('trim, fast', Math.abs(probe(out).d - 2) < 0.2, JSON.stringify(probe(out)));
await pick(page, 'video', 'exact', 'true');
await go(page, 'video');
out = await save(page, lastSave(page));
check('trim, exact', Math.abs(probe(out).d - 2) < 0.1 && /-trimmed\.mp4$/.test(out), JSON.stringify(probe(out)));
await page.fill('[id^=end-time]', '1'); await page.keyboard.press('Tab');
check('bad trim is explained and blocked', await page.locator('.problem').isVisible() && await page.locator('#go-video').isDisabled());
await page.context().close();

}

if (section === 'compress') {
page = await open(['big.mp4']);
await pick(page, 'video', 'size', 'limit');
await page.fill('#limit', '1');
await go(page, 'video');
out = await save(page, lastSave(page));
check('size limit', statSync(out).size <= 1e6 && statSync(out).size > 0.6e6 && Math.abs(probe(out).d - 10) < 0.3, `${statSync(f('big.mp4')).size} -> ${statSync(out).size}`);
await pick(page, 'video', 'size', 'small');
await go(page, 'video');
out = await save(page, lastSave(page));
check('smaller file', statSync(out).size < statSync(f('big.mp4')).size, String(statSync(out).size));
await pick(page, 'video', 'target', 'webm');
await page.click('#go-video');
await page.waitForTimeout(1500);
await page.click('#stop-video');
await page.waitForSelector('text=Stopped');
await pick(page, 'video', 'target', 'mp3');
await go(page, 'video');
check('works again after Stop', probe(await save(page, lastSave(page))).a === 'mp3');
await page.context().close();

page = await open(['silent.mp4', 'web.webm']);
await pick(page, 'video', 'target', 'mp3');
await go(page, 'video');
check('silent video is explained, others continue', (await page.locator('.file-status.error').innerText()).includes('no sound') && await page.locator('.outputs a').count() === 1);
await page.context().close();

}

if (section === 'audio') {
page = await open(['tone.wav']);
for (const [ext, codec] of [['mp3', 'mp3'], ['m4a', 'aac'], ['flac', 'flac'], ['ogg', 'vorbis']]) {
  await pick(page, 'audio', 'target', ext); await go(page, 'audio');
  const p = probe(await save(page, lastSave(page)));
  check(`wav to ${ext}`, p.a === codec && Math.abs(p.d - 4) < 0.2, JSON.stringify(p));
}
await page.context().close();

}

if (section === 'image') {
page = await open(['wide.jpg', 'sideways.jpg', 'clear.png', 'scan.tiff']);
await go(page, 'image');
out = await save(page, lastSave(page));
check('4 images to one PDF', pdf(out).pages === 4);
await pick(page, 'image', 'paper', 'image'); await go(page, 'image');
const sizes = run('pdfinfo', '-l', '9', await save(page, lastSave(page))).match(/Page\s+\d+ size:.*/g);
check('page matches image, EXIF rotation kept', /600 x 300/.test(sizes[0]) && /300 x 600/.test(sizes[1]), sizes.join('; '));
for (const ext of ['jpg', 'png', 'webp']) {
  await pick(page, 'image', 'target', ext); await go(page, 'image');
  out = await save(page, page.locator('#all-image'));
  const names = listZip(out);
  check(`images to ${ext}`, names.length === 4 && names.every((x) => x.endsWith(`.${ext}`)), names.join());
}
await page.context().close();

}

if (section === 'pdf') {
page = await open(['alpha.pdf', 'beta.pdf']);
await page.waitForSelector('.page >> nth=4');
await go(page, 'pdf');
let r = pdf(await save(page, lastSave(page)));
check('merge', r.pages === 5 && r.text.indexOf('Alpha3') < r.text.indexOf('Beta1') && r.text.includes('Beta2'), JSON.stringify(r));
await page.click('[id^=down-] >> nth=0');
await page.click('[aria-label="Rotate page 1"] >> nth=0');
await page.click('[aria-label="Leave out page 2"] >> nth=1');
await go(page, 'pdf');
r = pdf(await save(page, lastSave(page)));
check('reorder, rotate, leave out', r.pages === 4 && r.text.indexOf('Beta1') < r.text.indexOf('Alpha1') && !r.text.includes('Alpha2') && r.rot.join() === '90,0,0,0', JSON.stringify(r));
await pick(page, 'pdf', 'split', 'marks'); await go(page, 'pdf');
check('split between files', listZip(await save(page, lastSave(page))).length === 2);
await pick(page, 'pdf', 'split', 'pages'); await go(page, 'pdf');
check('split every page', listZip(await save(page, lastSave(page))).length === 4);
await pick(page, 'pdf', 'target', 'txt'); await go(page, 'pdf');
out = await save(page, itemSave(page));
const text = run('cat', out);
check('PDF to text', /Alpha1\nsecond line/.test(text) && text.includes('Alpha3'), text);
await pick(page, 'pdf', 'target', 'jpg'); await go(page, 'pdf');
check('PDF to images', listZip(await save(page, itemSave(page))).join() === 'alpha-1.jpg,alpha-2.jpg,alpha-3.jpg');
await page.context().close();
page = await open(['scanned.pdf']);
await pick(page, 'pdf', 'target', 'txt'); await go(page, 'pdf');
check('scanned PDF is explained', (await page.locator('.file-status.error').innerText()).includes('scan'));
await page.context().close();

}

if (section === 'fallback') {
page = await open(['clip one.mov']);
await pick(page, 'video', 'size', 'small'); await go(page, 'video');
check('falls back to one thread', !(await page.evaluate(() => crossOriginIsolated)) && probe(await save(page, lastSave(page))).v === 'h264');
}

await browser.close();

check('no page or security policy errors', errors.length === 0, errors.join('\n'));
console.log(`${section}: ${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
