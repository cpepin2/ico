{
// Layout of the Countpar workbook (sold as the Bar Inventory Workbook until December 2026): item rows start at row 6, counts for areas 1-4 sit in H:K,
// and the area names are typed on Setup C11:C14.
// The storage key and the PGT1 code further down keep their old names so saved counts and copied messages still load.
const R0 = 6, COLS = 'HIJK', KEY = 'pgt-count-1';
const LISTS = [
  { name: 'Liquor', tip: 'Count open bottles in tenths. 3 full bottles and one 40% full is 3.4.' },
  { name: 'Wine', tip: 'Count open bottles in tenths. 2 full and one half full is 2.5.' },
  { name: 'Draft Beer', tip: 'Count kegs in tenths. One full and one half full is 1.5.' },
  { name: 'Packaged Beer', tip: 'Count single cans and bottles. The case button adds a full case.' },
  { name: 'NA and Mixers', tip: 'Count open containers in tenths, and cans or bottles one by one.' }
];
const NOT_WB = "This file doesn't look like a Countpar workbook. Pick the .xlsx copy of your workbook.";

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

let S = { v: 1, file: null, bar: '', areas: [], lists: [], counts: {}, tab: 0, area: 0, view: 'start', note: '' };

// ---------- saving ----------
let saveT;
function saveNow() { clearTimeout(saveT); try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} }
const store = () => { clearTimeout(saveT); saveT = setTimeout(saveNow, 250); };
addEventListener('pagehide', saveNow);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); });

// ---------- reading the workbook ----------
const all = (el, n) => el.getElementsByTagNameNS('*', n);
function colNum(ref) { let n = 0; for (const ch of ref) { const c = ch.charCodeAt(0); if (c < 65 || c > 90) break; n = n * 26 + c - 64; } return n; }
function textOf(el) { let t = ''; for (const x of all(el, 't')) { if (x.parentNode && x.parentNode.localName === 'rPh') continue; t += x.textContent; } return t; }

function parseBook(buf) {
  let files;
  try {
    files = fflate.unzipSync(new Uint8Array(buf), { filter: f => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/i.test(f.name) });
  } catch (e) { throw new Error(NOT_WB); }
  const dec = new TextDecoder();
  const names = Object.keys(files);
  const doc = n => { const k = names.find(x => x.toLowerCase() === n.toLowerCase()); return k ? new DOMParser().parseFromString(dec.decode(files[k]), 'application/xml') : null; };
  const wb = doc('xl/workbook.xml'); if (!wb) throw new Error(NOT_WB);
  const rels = {}, rd = doc('xl/_rels/workbook.xml.rels');
  if (rd) for (const r of all(rd, 'Relationship')) { let t = r.getAttribute('Target') || ''; t = t.startsWith('/') ? t.slice(1) : 'xl/' + t.replace(/^\.\//, ''); rels[r.getAttribute('Id')] = t; }
  const sheets = {};
  for (const s of all(wb, 'sheet')) { let id = ''; for (const a of s.attributes) if (a.localName === 'id') id = a.value; sheets[(s.getAttribute('name') || '').trim().toLowerCase()] = rels[id]; }
  const sst = [], sd = doc('xl/sharedStrings.xml');
  if (sd) for (const si of all(sd, 'si')) sst.push(textOf(si));

  // rows -> { column number: value } for columns up to maxCol
  function grid(name, maxCol) {
    const path = sheets[name.toLowerCase()]; if (!path) return null;
    const d = doc(path); if (!d) return null;
    const rows = new Map(); let rn = 0;
    for (const row of all(d, 'row')) {
      rn = +row.getAttribute('r') || rn + 1; let cn = 0; const vals = {};
      for (const c of row.children) {
        if (c.localName !== 'c') continue;
        const ref = c.getAttribute('r'); cn = ref ? colNum(ref) : cn + 1; if (cn > maxCol) continue;
        const t = c.getAttribute('t'); let v = null;
        if (t === 'inlineStr') { const is = all(c, 'is')[0]; v = is ? textOf(is) : null; }
        else { const ve = all(c, 'v')[0]; if (ve) { const x = ve.textContent; v = t === 's' ? (sst[+x] ?? null) : (t === 'str' || t === 'e') ? x : t === 'b' ? x === '1' : (x === '' ? null : +x); } }
        if (v !== null && v !== '') vals[cn] = v;
      }
      rows.set(rn, vals);
    }
    return rows;
  }

  const setup = grid('Setup', 3); if (!setup) throw new Error(NOT_WB);
  const at = (g, r, c) => g.get(r)?.[c];
  const str = v => String(v ?? '').trim();
  const areas = [11, 12, 13, 14].map(r => str(at(setup, r, 3)));
  const lists = [], problems = [];
  for (const L of LISTS) {
    const g = grid(L.name, 11);
    if (!g) { problems.push(`There's no ${L.name} tab in this file.`); continue; }
    const h = g.get(5) || {};
    const moved = str(h[1]).toLowerCase() !== 'item' || (h[8] != null && areas[0] && str(h[8]) !== areas[0]);
    if (moved) { problems.push(`The columns on the ${L.name} tab have moved, so it was left out to keep counts off the wrong items.`); continue; }
    const rows = [];
    for (const [r, v] of g) {
      if (r < R0 || str(v[1]) === '') continue;
      rows.push({ r, n: str(v[1]), c: str(v[2]), s: str(v[4]), p: typeof v[6] === 'number' && v[6] > 1 ? Math.round(v[6]) : 0 });
    }
    rows.sort((a, b) => a.r - b.r);
    lists.push({ name: L.name, rows });
  }
  if (!lists.length) throw new Error(NOT_WB);
  return { bar: str(at(setup, 5, 3)), areas, lists, problems };
}

// ---------- loading a workbook, keeping counts that were already typed ----------
function apply(book, fileName, force) {
  const old = S.counts, next = {}, moved = [], lost = [];
  for (const L of book.lists) {
    const prev = Object.entries(old[L.name] || {}).filter(([, e]) => e.v.some(x => x !== ''));
    const out = {}, used = new Set(), byRow = new Map(L.rows.map(x => [x.r, x])), left = [];
    for (const [r, e] of prev) { const x = byRow.get(+r); if (x && x.n === e.n && x.s === e.s) { out[x.r] = e; used.add(x.r); } else left.push([+r, e]); }
    for (const [r, e] of left) {
      const x = L.rows.find(y => !used.has(y.r) && y.n === e.n && y.s === e.s) || L.rows.find(y => !used.has(y.r) && y.n === e.n);
      if (x) { out[x.r] = { n: x.n, s: x.s, v: e.v }; used.add(x.r); if (x.r !== r) moved.push(e.n); } else lost.push(e.n);
    }
    next[L.name] = out;
  }
  for (const k in old) if (!book.lists.some(L => L.name === k)) for (const e of Object.values(old[k])) if (e.v.some(x => x !== '')) lost.push(e.n);
  if (lost.length && !force) { askDrop(book, fileName, lost); return; }
  const notes = [...book.problems];
  if (moved.length) notes.push(`${plural(moved.length, 'item you counted is', 'items you counted are')} on a different row now. The counts moved with them.`);
  if (lost.length) notes.push(`${plural(lost.length, 'item you counted is', 'items you counted are')} no longer in the file, so ${lost.length === 1 ? 'its count was' : 'their counts were'} dropped: ${lost.join(', ')}.`);
  Object.assign(S, { file: { name: fileName, at: Date.now() }, bar: book.bar, areas: book.areas, lists: book.lists, counts: next, note: notes.join(' ') });
  if (S.tab >= S.lists.length) S.tab = 0;
  if (!areaIdx().includes(S.area)) S.area = areaIdx()[0];
  $('find').value = '';
  renderPick(); show('count'); saveNow();
}

// A file that would drop typed counts (wrong file, or items deleted) waits for a yes.
function askDrop(book, fileName, lost) {
  show('count');
  const box = document.createElement('div'); box.className = 'ask'; box.style.marginTop = '1rem';
  box.innerHTML = `<p>${esc(fileName)} is missing ${plural(lost.length, 'item', 'items')} you already counted: ${esc(lost.join(', '))}. Open it anyway and drop ${lost.length === 1 ? 'that count' : 'those counts'}?</p><div class="row2"><button type="button" class="danger" data-yes>Open it anyway</button><button type="button" class="btn" data-no>Keep my current list</button></div>`;
  $('notice').before(box);
  box.addEventListener('click', e => {
    if (e.target.closest('[data-yes]')) { box.remove(); apply(book, fileName, true); }
    else if (e.target.closest('[data-no]')) box.remove();
  });
}

async function openFile(f) {
  if (!f) return;
  const err = S.lists.length ? showNote : startErr;
  try { apply(parseBook(await f.arrayBuffer()), f.name); }
  catch (e) { err(e.message || NOT_WB); }
}
function startErr(m) { const p = $('startErr'); p.textContent = m; p.hidden = false; }
function showNote(m) { S.note = m; renderNote(); }

// ---------- counting ----------
function areaIdx() { const a = S.areas.map((x, i) => x ? i : -1).filter(i => i >= 0); return a.length ? a : [0, 1, 2, 3]; }
const areaName = i => S.areas[i] || `Area ${i + 1}`;
const list = () => S.lists[S.tab];
const val = (L, r, a) => S.counts[L.name]?.[r]?.v[a] ?? '';
const entered = (L, a) => L.rows.filter(x => val(L, x.r, a) !== '').length;

function renderPick() {
  $('tabSel').innerHTML = S.lists.map((L, i) => `<option value="${i}">${esc(L.name)}</option>`).join('');
  $('tabSel').value = S.tab;
  $('areaSel').innerHTML = areaIdx().map(i => `<option value="${i}">${esc(areaName(i))}</option>`).join('');
  $('areaSel').value = S.area;
  $('fName').textContent = S.bar ? `${S.bar}, ${S.file?.name || ''}` : (S.file?.name || '');
  $('fWhen').textContent = S.file ? 'Opened ' + new Date(S.file.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
}

function renderItems() {
  const L = list(); if (!L) return;
  $('tip').textContent = LISTS.find(x => x.name === L.name).tip;
  const q = $('find').value.trim().toLowerCase();
  const rows = q ? L.rows.filter(x => `${x.n} ${x.c} ${x.s}`.toLowerCase().includes(q)) : L.rows;
  const cases = L.name === 'Packaged Beer', an = esc(areaName(S.area));
  $('items').innerHTML = rows.map(x => `<li data-r="${x.r}"><div class="it"><b>${esc(x.n)}</b><span>${esc([x.s, x.c].filter(Boolean).join(', '))}</span><em>Numbers only, such as 3.4</em></div><div class="cnt">${cases && x.p ? `<button type="button" class="case" data-add="${x.p}" aria-label="Add a case of ${x.p}, ${esc(x.n)}">+${x.p}</button>` : ''}<input id="c${x.r}" data-r="${x.r}" value="${esc(val(L, x.r, S.area))}" inputmode="decimal" enterkeyhint="next" autocomplete="off" placeholder="–" aria-label="${esc(x.n)}, ${an}"></div></li>`).join('');
  const e = $('empty');
  e.hidden = rows.length > 0;
  e.textContent = q ? `No items on the ${L.name} list match "${$('find').value.trim()}".` : `The ${L.name} tab has no items yet. Add them in your workbook, then open it here again.`;
  renderProg();
}
function renderProg() { const L = list(); $('prog').innerHTML = `<b>${entered(L, S.area)}</b> of ${L.rows.length} entered`; }
function renderNote() { $('notice').hidden = !S.note; $('noticeText').textContent = S.note; }

const clean = s => String(s).trim().replace(',', '.');
const valid = s => s === '' || /^(\d+\.?\d*|\.\d+)$/.test(s);
const tidy = n => String(Math.round(n * 1000) / 1000);

function setCount(inp) {
  const L = list(), r = +inp.dataset.r, x = L.rows.find(y => y.r === r), s = clean(inp.value);
  const ok = valid(s); inp.closest('li').classList.toggle('bad', !ok);
  if (!ok) return;
  const C = S.counts[L.name] ??= {};
  const e = C[r] ??= { n: x.n, s: x.s, v: ['', '', '', ''] };
  e.v[S.area] = s;
  if (e.v.every(v => v === '')) delete C[r];
  renderProg(); store();
}

// ---------- copying back ----------
function blocks() {
  return S.lists.map(L => {
    const C = S.counts[L.name] || {};
    const used = [0, 1, 2, 3].filter(a => L.rows.some(x => val(L, x.r, a) !== ''));
    const n = L.rows.reduce((t, x) => t + [0, 1, 2, 3].filter(a => val(L, x.r, a) !== '').length, 0);
    if (!used.length) return { L, n: 0 };
    const a0 = used[0], a1 = used[used.length - 1], last = L.rows[L.rows.length - 1].r, lines = [];
    for (let r = R0; r <= last; r++) {
      const cells = [];
      for (let a = a0; a <= a1; a++) { const v = C[r]?.v[a] ?? ''; cells.push(v === '' ? '' : tidy(parseFloat(v))); }
      lines.push(cells);
    }
    // Some apps trim blank space off the ends of pasted text, which would shift every count up a row.
    // A 0 in the two corner cells keeps the block anchored; the workbook treats 0 the same as blank.
    const first = lines[0], end = lines[lines.length - 1];
    if (first[0] === '') first[0] = '0';
    if (end[end.length - 1] === '') end[end.length - 1] = '0';
    for (let i = 0; i < lines.length; i++) lines[i] = lines[i].join('\t');
    return { L, n, start: COLS[a0] + R0, end: COLS[a1] + last, text: lines.join('\r\n') };
  });
}
function renderSend() {
  S.where ??= matchMedia('(pointer: coarse)').matches ? 'away' : 'here';
  $('segHere').setAttribute('aria-pressed', String(S.where === 'here'));
  $('segAway').setAttribute('aria-pressed', String(S.where === 'away'));
  $('here').hidden = S.where !== 'here'; $('away').hidden = S.where !== 'away';
  $('codeMsg').hidden = true; $('away').querySelector('textarea')?.remove();
  $('lists').innerHTML = blocks().map((b, i) => b.n
    ? `<li data-i="${i}"><div><h3>${esc(b.L.name)}</h3><p>${plural(b.n, 'count', 'counts')}. On the ${esc(b.L.name)} tab, click <b>${b.start}</b> and paste. It fills ${b.start} through ${b.end}.</p></div><button type="button" class="go" data-copy="${i}">Copy ${esc(b.L.name)}</button></li>`
    : `<li class="none"><div><h3>${esc(b.L.name)}</h3><p>Nothing counted.</p></div></li>`).join('');
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) {}
  const t = $('clip'); t.value = text; t.focus(); t.select(); t.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) {}
  t.blur(); return ok;
}

// ---------- moving counts to another device ----------
// The whole count (lists, areas and counts) travels as one compressed code between PGT1: and :END,
// so the other device can show the copy steps without the workbook file.
function b64(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function unb64(t) { t = t.replace(/-/g, '+').replace(/_/g, '/'); while (t.length % 4) t += '='; const s = atob(t), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
function makeCode() {
  const p = { v: 1, bar: S.bar, areas: S.areas, file: S.file, lists: S.lists, counts: S.counts };
  const code = b64(fflate.zlibSync(fflate.strToU8(JSON.stringify(p)), { level: 9 }));
  const home = /(^|\.)icostl\.com$/.test(location.hostname) ? ` (${location.origin}${location.pathname})` : '';
  return `Bar counts${S.bar ? ' for ' + S.bar : ''}, ${plural(total(), 'count', 'counts')}. On your other device, open the counting page${home}, choose Paste counts from another device, and paste this whole message.\n\nPGT1:${code}:END`;
}
function readCode(text) {
  const m = /PGT1:([\s\S]*?):END/.exec(text);
  if (!m) throw new Error("That doesn't look like a counts message. Paste the whole message, including the part that starts with PGT1.");
  let p;
  try { p = JSON.parse(fflate.strFromU8(fflate.unzlibSync(unb64(m[1].replace(/\s+/g, ''))))); }
  catch (e) { throw new Error('Part of the message is missing or changed. Copy it again from the other device and paste all of it.'); }
  if (p.v !== 1 || !Array.isArray(p.lists)) throw new Error('This message came from a newer version of the page. Reload this page and try again.');
  return p;
}
function loadCode(p) {
  Object.assign(S, { bar: p.bar || '', areas: p.areas || [], file: { name: (p.file?.name || 'Counts') + ', pasted', at: Date.now() }, lists: p.lists, counts: p.counts || {}, note: '', where: 'here', tab: 0 });
  S.area = areaIdx()[0];
  renderPick(); show('send'); saveNow();
}
function pasteIn() {
  const err = $('pasteErr'); err.hidden = true;
  let p;
  try { p = readCode($('pasteBox').value); } catch (e) { err.textContent = e.message; err.hidden = false; return; }
  const n = total();
  if (!n) { loadCode(p); return; }
  document.querySelector('.ask')?.remove();
  const box = document.createElement('div'); box.className = 'ask'; box.style.marginTop = '1rem';
  box.innerHTML = `<p>This device already has ${plural(n, 'count', 'counts')}. Replace them with the ones you pasted?</p><div class="row2"><button type="button" class="danger" data-yes>Replace them</button><button type="button" class="btn" data-no>Keep what's here</button></div>`;
  $('pasteBtn').after(box);
  box.addEventListener('click', e => {
    if (e.target.closest('[data-yes]')) { box.remove(); loadCode(p); }
    else if (e.target.closest('[data-no]')) box.remove();
  });
}

// ---------- clearing ----------
function total() { return S.lists.reduce((t, L) => t + L.rows.reduce((u, x) => u + [0, 1, 2, 3].filter(a => val(L, x.r, a) !== '').length, 0), 0); }
function askClear(btn) {
  document.querySelector('.ask')?.remove();
  const n = total();
  const box = document.createElement('div'); box.className = 'ask';
  box.innerHTML = n ? `<p>Clear all ${plural(n, 'count', 'counts')}? This can't be undone.</p><div class="row2"><button type="button" class="danger" data-yes>Clear counts</button><button type="button" class="btn" data-no>Keep them</button></div>` : `<p>There are no counts to clear.</p><div class="row2"><button type="button" class="btn" data-no>OK</button></div>`;
  btn.parentNode.after(box);
  box.addEventListener('click', e => {
    if (e.target.closest('[data-yes]')) { S.counts = {}; saveNow(); box.remove(); show('count'); }
    else if (e.target.closest('[data-no]')) box.remove();
  });
}

// ---------- screens ----------
function show(v) {
  S.view = v; document.body.dataset.view = v;
  for (const id of ['start', 'count', 'send', 'paste']) $(id).hidden = id !== v;
  $('fileBtn').hidden = v === 'start' || v === 'paste';
  $('filePanel').hidden = true; $('fileBtn').setAttribute('aria-expanded', 'false');
  document.querySelector('.ask')?.remove();
  if (v === 'count') { renderItems(); renderNote(); }
  if (v === 'send') renderSend();
  scrollTo(0, 0); store();
}

function bind() {
  $('file').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = ''; });
  $('file2').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = ''; });
  $('sampleBtn').addEventListener('click', async () => {
    // Only the sample's item list ships with the page, not the workbook itself.
    try { const r = await fetch('sample.json'); if (!r.ok) throw new Error(); const s = await r.json(); apply({ bar: s.bar, areas: s.areas, lists: s.lists, problems: [] }, 'Sample workbook'); }
    catch (e) { startErr("The sample workbook didn't load. Check your connection and try again."); }
  });
  $('tabSel').addEventListener('change', e => { S.tab = +e.target.value; $('find').value = ''; renderItems(); scrollTo(0, 0); store(); });
  $('areaSel').addEventListener('change', e => { S.area = +e.target.value; renderItems(); scrollTo(0, 0); store(); });
  $('find').addEventListener('input', renderItems);
  $('noticeOk').addEventListener('click', () => { S.note = ''; renderNote(); store(); });
  $('fileBtn').addEventListener('click', () => {
    if (S.view !== 'count') show('count');
    const p = $('filePanel'); p.hidden = !p.hidden; $('fileBtn').setAttribute('aria-expanded', String(!p.hidden));
    if (p.hidden) document.querySelector('.ask')?.remove(); else scrollTo(0, 0);
  });
  $('doneBtn').addEventListener('click', () => show('send'));
  $('backBtn').addEventListener('click', () => show('count'));
  document.addEventListener('click', e => {
    const b = e.target.closest('[data-clear]'); if (b) askClear(b);
    if (e.target.closest('[data-paste]')) { $('pasteBox').value = ''; $('pasteErr').hidden = true; show('paste'); }
  });
  $('pasteBack').addEventListener('click', () => show(S.lists.length ? 'count' : 'start'));
  $('pasteBtn').addEventListener('click', pasteIn);
  $('segHere').addEventListener('click', () => { S.where = 'here'; renderSend(); store(); });
  $('segAway').addEventListener('click', () => { S.where = 'away'; renderSend(); store(); });
  $('codeBtn').addEventListener('click', async () => {
    const text = makeCode(), li = $('codeBtn').closest('li');
    li.querySelector('textarea')?.remove();
    if (await copy(text)) { $('codeMsg').textContent = 'Copied. Your counts are ready to send.'; $('codeMsg').hidden = false; return; }
    const t = document.createElement('textarea'); t.readOnly = true; t.value = text; t.setAttribute('aria-label', 'Counts message');
    t.style.cssText = 'width:100%;height:7rem;font:14px/1.4 Arial,sans-serif;padding:.5rem;border:1px solid var(--edge);border-radius:4px;background:var(--cell)';
    $('codeMsg').hidden = false; $('codeMsg').textContent = 'Copying was blocked here. Press and hold the box, choose Select All, then Copy.';
    li.append(t);
  });

  const items = $('items');
  items.addEventListener('input', e => { if (e.target.tagName === 'INPUT') setCount(e.target); });
  items.addEventListener('focusout', e => { const t = e.target; if (t.tagName === 'INPUT' && valid(clean(t.value)) && t.value !== clean(t.value)) t.value = clean(t.value); });
  items.addEventListener('focusin', e => { const t = e.target; if (t.tagName === 'INPUT' && t.value) setTimeout(() => t.select(), 0); });
  items.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    const n = e.target.closest('li').nextElementSibling?.querySelector('input');
    if (n) { n.focus(); n.scrollIntoView({ block: 'center' }); } else e.target.blur();
  });
  items.addEventListener('click', e => {
    const b = e.target.closest('.case'); if (!b) return;
    const inp = b.parentNode.querySelector('input');
    inp.value = tidy((parseFloat(clean(inp.value)) || 0) + +b.dataset.add); setCount(inp);
  });

  $('lists').addEventListener('click', async e => {
    const b = e.target.closest('[data-copy]'); if (!b) return;
    const blk = blocks()[+b.dataset.copy], li = b.closest('li');
    li.querySelector('textarea')?.remove();
    if (await copy(blk.text)) { li.classList.add('done'); b.textContent = 'Copy again'; }
    else {
      const t = document.createElement('textarea'); t.readOnly = true; t.value = blk.text; t.setAttribute('aria-label', `${blk.L.name} counts`);
      li.append(t);
      const p = document.createElement('p'); p.textContent = "Copying was blocked here. Press and hold the box, choose Select All, then Copy."; t.before(p);
    }
  });
}

function start(d) {
  let saved = d && d.lists ? d : null;
  if (!saved) { try { saved = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) {} }
  if (saved && saved.v === 1) Object.assign(S, saved);
  bind();
  if (S.lists.length) { if (!areaIdx().includes(S.area)) S.area = areaIdx()[0]; renderPick(); show(S.view === 'send' ? 'send' : 'count'); }
  else show('start');
}
const hot = window.claude?.hot;
hot?.snapshot?.(() => S);
hot?.ready ? hot.ready(start) : start(hot?.data ?? {});
}
