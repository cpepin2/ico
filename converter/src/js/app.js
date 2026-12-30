import { el, patch } from './dom.js';
import { ACCEPT, KINDS, formatSize, formatTime, kindOf, kindOfExt, parseTime, splitName } from './formats.js';
import { Cancelled, UserError } from './errors.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- State

let nextId = 1;
/** kind -> group: the files of one kind and the settings they share */
const groups = new Map();
let job = null; // { group, controller } while something is converting

const newGroup = (kind) => ({
  kind,
  items: [],
  outputs: [], // Results made from the whole group, such as a combined PDF.
  message: '',
  progress: null,
  target: KINDS[kind].initial,
  size: 'best', // best | small | limit
  limitMb: 25,
  exact: false,
  paper: 'letter',
  dpi: 150,
  split: 'one', // one | marks | pages
});

const newItem = (file) => ({
  id: nextId++,
  file,
  outputs: [],
  status: '',
  error: false,
  progress: null, // A number while converting.
  trim: null, // { start, end } as typed
  pages: null, // PDF pages: { index, rotate, skip, cut }
  doc: null,
});

/** These jobs make their result from every file together. */
const isMerge = (group) => group.target === 'pdf';
const isBoard = (group) => group.kind === 'pdf' && group.target === 'pdf';
const isMedia = (group) => group.kind === 'video' || group.kind === 'audio';
const isMoving = (group) => group.kind === 'video' && ['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(group.target);

/** Typed times to { start, end }, or null when nothing is trimmed. */
function readTrim(item) {
  if (!item.trim) return { value: null };
  const start = parseTime(item.trim.start);
  const end = parseTime(item.trim.end);
  if (Number.isNaN(start) || Number.isNaN(end)) return { problem: 'Type times like 1:30' };
  if (end !== null && end <= (start ?? 0)) return { problem: 'The end has to be after the start' };
  if (!start && end === null) return { value: null };
  return { value: { start: start ?? 0, end } };
}

/** Identifies "this file with these settings", so changing one lets you convert again. */
function settingsKey(group, item) {
  if (isBoard(group)) {
    return JSON.stringify([group.split, group.items.map(({ id, pages }) => [id, pages?.map((p) => [p.rotate, p.skip, group.split === 'marks' && p.cut])])]);
  }
  const key = [group.target, group.size];
  if (group.size === 'limit') key.push(group.limitMb);
  if (group.kind === 'pdf') key.push(group.dpi);
  if (isMerge(group)) key.push(group.paper, group.items.map(({ id }) => id));
  else if (isMedia(group)) key.push(group.exact, readTrim(item).value);
  return JSON.stringify(key);
}

/** The files that still need converting with the current settings. */
function pending(group) {
  if (isMerge(group)) {
    const key = settingsKey(group);
    return group.outputs.some((o) => o.key === key) ? [] : group.items;
  }
  return group.items.filter((item) => !currentOutput(group, item));
}
const currentOutput = (group, item) => {
  const key = settingsKey(group, item);
  return item.outputs.find((o) => o.key === key);
};

function addFiles(fileList) {
  const rejected = [];
  let added = 0;
  for (const file of fileList) {
    const kind = kindOf(file);
    if (!kind) { rejected.push(file.name); continue; }
    if (job?.group.kind === kind) { rejected.push(null); continue; }
    if (!groups.has(kind)) groups.set(kind, newGroup(kind));
    const group = groups.get(kind);
    const item = newItem(file);
    group.items.push(item);
    if (kind === 'pdf') readPages(group, item);
    added += 1;
  }
  const names = rejected.filter(Boolean);
  if (names.length) {
    $('notice').textContent = `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''} can’t be converted here. Add video, audio, image or PDF files.`;
  } else {
    $('notice').textContent = rejected.length ? 'Those files are the same kind as the ones converting now. Add them when that finishes.' : '';
  }
  if (added) say(`${added} ${added === 1 ? 'file' : 'files'} added`);
  render();
}

async function readPages(group, item) {
  try {
    const { openPdf } = await import('./pdf.js');
    const opened = await openPdf(item.file);
    if (!group.items.includes(item)) { opened.close(); return; }
    item.doc = opened;
    item.pages = Array.from({ length: opened.doc.numPages }, (_, index) => ({ index, rotate: 0, skip: false, cut: index === opened.doc.numPages - 1 }));
  } catch (error) {
    item.error = true;
    item.status = explain(error);
  }
  render();
}

function dispose(item) {
  item.outputs.forEach(release);
  item.doc?.close();
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
}

function removeItem(group, item) {
  dispose(item);
  group.items = group.items.filter((other) => other !== item);
  if (group.items.length === 0) {
    group.outputs.forEach(release);
    groups.delete(group.kind);
  }
  render();
  (document.querySelector(`#group-${group.kind} .tool`) ?? $('picker')).focus();
}

function moveItem(group, item, step) {
  const from = group.items.indexOf(item);
  group.items.splice(from, 1);
  group.items.splice(from + step, 0, item);
  render();
}

function makeOutput(key, name, blob) {
  return { key, name, blob, url: URL.createObjectURL(blob) };
}
const release = (output) => URL.revokeObjectURL(output.url);

// ---------------------------------------------------------------- Converting

async function convert(group) {
  if (job) return;
  const controller = new AbortController();
  const queue = [...pending(group)];
  job = { group, controller };
  group.message = '';
  for (const item of queue) Object.assign(item, { status: isMerge(group) ? '' : 'Waiting', error: false, progress: null });

  let failed = 0;
  try {
    if (isMerge(group)) {
      group.progress = 0;
      render();
      const key = settingsKey(group);
      const { name, blob } = await convertGroup(group, {
        size: group.size,
        signal: controller.signal,
        onStatus: (text) => { group.message = text; paint(group); },
        onProgress: (value) => { group.progress = value; paint(group); },
      });
      group.outputs.push(makeOutput(key, name, blob));
      group.message = '';
    } else {
      for (const item of queue) {
        item.progress = 0;
        item.status = 'Starting';
        render();
        try {
          const { name, blob } = await convertOne(group, item, controller.signal);
          item.outputs.push(makeOutput(settingsKey(group, item), name, blob));
          item.status = '';
        } catch (error) {
          if (error instanceof Cancelled) throw error;
          failed += 1;
          item.error = true;
          item.status = explain(error);
        }
        item.progress = null;
      }
    }
    say(failed ? `Finished. ${failed} could not be converted.` : 'Finished converting');
  } catch (error) {
    group.message = error instanceof Cancelled ? 'Stopped' : explain(error);
    say(group.message);
    for (const item of queue) if (!item.error) Object.assign(item, { status: '', progress: null });
  } finally {
    group.progress = null;
    job = null;
    render();
  }
}

/** The pages to keep, as one list per PDF that will be made. */
function boardParts(group) {
  const parts = [[]];
  for (const item of group.items) {
    for (const page of item.pages ?? []) {
      if (!page.skip) parts.at(-1).push({ file: item.file, index: page.index, rotate: page.rotate });
      if (group.split === 'pages' || (group.split === 'marks' && page.cut)) parts.push([]);
    }
  }
  return parts.filter((part) => part.length > 0);
}

async function convertGroup(group, options) {
  const first = splitName(group.items[0].file.name).base;
  if (group.kind === 'image') {
    const { imagesToPdf } = await import('./images.js');
    const blob = await imagesToPdf(group.items.map((item) => item.file), group.paper, options);
    return { name: `${group.items.length === 1 ? first : 'images'}.pdf`, blob };
  }
  const { buildPdfs } = await import('./pdf.js');
  const blobs = await buildPdfs(boardParts(group), options);
  const base = group.items.length === 1 ? first : 'merged';
  if (blobs.length === 1) return { name: group.items.length === 1 ? `${base}-edited.pdf` : `${base}.pdf`, blob: blobs[0] };
  return bundle(blobs, group.items.length === 1 ? base : 'split', 'pdf');
}

/** Number a list of blobs and put them in one ZIP. */
async function bundle(blobs, base, ext) {
  const { zip } = await import('./zip.js');
  const width = String(blobs.length).length;
  const files = blobs.map((blob, i) => ({ name: `${base}-${String(i + 1).padStart(width, '0')}.${ext}`, blob }));
  return { name: `${base}-${ext}.zip`, blob: await zip(files) };
}

function explain(error) {
  if (error instanceof UserError) return error.message;
  console.error(error);
  return 'Something went wrong with this file. Try again, or choose another format.';
}

async function convertOne(group, item, signal) {
  const { kind, target } = group;
  const { base } = splitName(item.file.name);
  const options = {
    size: group.size,
    signal,
    onStatus: (text) => { item.status = text; paint(item); },
    onProgress: (value) => { item.progress = value; paint(item); },
  };
  if (isMedia(group)) {
    const { convertMedia } = await import('./media.js');
    const trim = readTrim(item);
    if (trim.problem) throw new UserError(trim.problem);
    const blob = await convertMedia(item.file, target, { ...options, limitMb: group.limitMb, exact: group.exact, trim: trim.value });
    return { name: `${base}${trim.value ? '-trimmed' : ''}.${target}`, blob };
  }
  if (kind === 'image') {
    const { convertImage } = await import('./images.js');
    return { name: `${base}.${target}`, blob: await convertImage(item.file, target, options) };
  }
  const { pdfToImages, pdfToText } = await import('./pdf.js');
  if (target === 'txt') return { name: `${base}.txt`, blob: await pdfToText(item.file, options) };
  const pages = await pdfToImages(item.file, target, group.dpi, options);
  if (pages.length === 1) return { name: `${base}.${target}`, blob: pages[0].blob };
  return bundle(pages.map((page) => page.blob), base, target);
}

async function saveAll(group) {
  const files = group.items.map((item) => currentOutput(group, item)).filter(Boolean);
  const { zip } = await import('./zip.js');
  const output = makeOutput('', `converted-${group.target}.zip`, await zip(files));
  const link = el('a', { href: output.url, download: output.name });
  link.click();
  setTimeout(() => release(output), 60_000);
}

// ---------------------------------------------------------------- Rendering

const ICONS = {
  up: 'M10 16V4M5 9l5-5 5 5',
  down: 'M10 4v12M5 11l5 5 5-5',
  remove: 'M5 5l10 10M15 5L5 15',
  rotate: 'M15.5 10a5.5 5.5 0 1 1-1.6-3.9M14.5 2.5v4h-4',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  for (const [k, v] of Object.entries({ d: ICONS[name], fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) path.setAttribute(k, v);
  svg.append(path);
  return svg;
}

const say = (text) => { $('live').textContent = text; };

/** Update text and progress in place, without rebuilding the page. */
function paint(thing) {
  const id = thing.items ? `group-status-${thing.kind}` : `status-${thing.id}`;
  const status = $(id);
  if (!status) return;
  const text = thing.items ? thing.message : thing.status;
  const percent = thing.progress > 0 ? ` ${Math.round(thing.progress * 100)}%` : '';
  status.textContent = thing.items ? text : `${text}${percent}`;
  const bar = $(id.replace('status', 'bar'));
  if (bar && thing.progress > 0) bar.value = thing.progress;
}

function render() {
  const focused = document.activeElement?.id;
  document.body.classList.toggle('has-files', groups.size > 0);
  $('picker-label').textContent = groups.size ? 'Add more files' : 'Choose files';
  patch($('groups'), [...groups.values()].map(renderGroup));
  if (focused && document.activeElement?.id !== focused) restoreFocus(focused);
}

/** Put focus back, or on whatever replaced the control that had it. */
function restoreFocus(id) {
  const kind = id.split('-')[1];
  const next = $(id)
    ?? (id.startsWith('go-') ? $(`stop-${kind}`) : null)
    ?? (id.startsWith('stop-') ? $(`go-${kind}`) ?? $(`all-${kind}`) ?? [...document.querySelectorAll(`#group-${kind} .outputs a`)].at(-1) : null);
  next?.focus({ preventScroll: true });
}

function renderGroup(group) {
  const { kind, items } = group;
  const { one, many, targets } = KINDS[kind];
  const busy = job?.group === group;
  const todo = pending(group);
  const merge = isMerge(group);
  const board = isBoard(group);
  const ready = merge ? [] : items.filter((item) => currentOutput(group, item));

  const change = (field, value) => { group[field] = value; group.message = ''; render(); };
  const radios = (legend, field, choices, ext = false) => el('fieldset', { disabled: busy },
    el('legend', {}, legend),
    el('div', { class: 'choices' }, choices.map(([value, label]) => el('label', { class: ext ? 'choice ext' : 'choice' },
      el('input', { type: 'radio', name: `${kind}-${field}`, id: `${kind}-${field}-${value}`, value: String(value), checked: group[field] === value, onchange: () => change(field, value) }),
      el('span', {}, label)))));

  const lossless = ['wav', 'flac'].includes(group.target) || (kind === 'image' && group.target === 'png');
  if (group.size === 'limit' && !isMoving(group)) group.size = 'best';
  const trimmed = isMoving(group) && items.some((item) => readTrim(item).value?.start);

  const settings = el('div', { class: 'settings' },
    targets.map(({ label, exts }) => radios(label, 'target', exts.map((ext) => [ext, `.${ext}`]), true)),
    kind === 'image' && merge && radios('Page size', 'paper', [['letter', 'Letter'], ['a4', 'A4'], ['image', 'Same as image']]),
    kind === 'pdf' && !board && group.target !== 'txt' && radios('Sharpness', 'dpi', [[96, 'Screen'], [150, 'Standard'], [300, 'Print']]),
    kind !== 'pdf' && !lossless && el('div', { class: 'with-extra' },
      radios('Quality', 'size', [['best', 'Best quality'], ['small', 'Smaller file'], ...(isMoving(group) ? [['limit', 'Size limit']] : [])]),
      group.size === 'limit' && el('label', { class: 'extra' }, 'Under ',
        el('input', {
          type: 'number', id: 'limit', min: 1, max: 2000, step: 1, value: group.limitMb, disabled: busy,
          onchange: (event) => change('limitMb', Math.min(2000, Math.max(1, Math.round(event.target.valueAsNumber) || 25))),
        }), ' MB')),
    trimmed && group.size === 'best' && radios('Cutting', 'exact', [[false, 'Fast, may start a moment early'], [true, 'Exact, takes longer']]),
    board && radios('Save as', 'split', [['one', 'One PDF'], ['marks', 'Split where I choose'], ['pages', 'A PDF for each page']]));

  let label;
  let blocked = Boolean(job);
  if (board) {
    const made = boardParts(group).length;
    const loading = items.some((item) => !item.pages && !item.error);
    label = loading ? 'Reading pages' : made === 1 ? (items.length > 1 ? `Merge ${items.length} PDFs` : 'Save as a new PDF') : `Split into ${made} PDFs`;
    if (made === 0 && !loading) label = 'Choose at least one page';
    blocked ||= loading || made === 0 || items.some((item) => !item.pages);
  } else {
    const count = `${todo.length} ${todo.length === 1 ? one : many}`;
    if (merge) label = items.length === 1 ? 'Convert to .pdf' : `Combine ${count} into one .pdf`;
    else label = `Convert ${items.length === 1 ? '' : `${count} `}to .${group.target}`;
    blocked ||= isMedia(group) && items.some((item) => readTrim(item).problem);
  }

  return el('section', { class: 'group', id: `group-${kind}`, 'data-kind': kind, 'aria-labelledby': `title-${kind}` },
    el('h2', { id: `title-${kind}` }, `${items.length} ${items.length === 1 ? one : many}`),
    settings,
    el('ul', { class: 'files' }, items.map((item, index) => renderItem(group, item, index, busy))),
    busy && merge && el('progress', { id: `group-bar-${kind}`, max: 1, value: group.progress ?? 0, 'aria-label': 'Progress' }),
    group.outputs.length > 0 && el('ul', { class: 'outputs' }, group.outputs.map((o) => renderOutput(o, `Save ${o.name}`))),
    el('div', { class: 'actions' },
      busy && el('button', { type: 'button', class: 'button', id: `stop-${kind}`, onclick: (event) => { if (event.detail < 2) job?.controller.abort(); } }, 'Stop'),
      !busy && todo.length > 0 && el('button', { type: 'button', class: 'button', id: `go-${kind}`, disabled: blocked, onclick: () => convert(group) }, label),
      !busy && ready.length > 1 && el('button', { type: 'button', class: 'button quiet', id: `all-${kind}`, onclick: () => saveAll(group) }, `Save all ${ready.length} as .zip`),
      el('p', { class: 'group-status', id: `group-status-${kind}` }, group.message || (job && !busy && todo.length ? 'Waiting for the other files to finish' : ''))));
}

function renderItem(group, item, index, busy) {
  const { base, ext } = splitName(item.file.name);
  const merge = isMerge(group);
  const tool = (name, text, action, disabled) => el('button', {
    type: 'button', class: 'tool', id: `${name}-${item.id}`, 'aria-label': `${text} ${item.file.name}`, title: text, disabled: busy || disabled, onclick: action,
  }, icon(name));
  const pages = item.pages && `${item.pages.length} ${item.pages.length === 1 ? 'page' : 'pages'}, `;

  return el('li', { class: 'file', id: `file-${item.id}` },
    el('p', { class: 'file-name' }, base, ext && el('span', { class: 'old-ext' }, `.${ext}`),
      !merge && ' ', !merge && el('span', { class: 'new-ext', 'data-kind': kindOfExt(group.target) }, el('span', { class: 'visually-hidden' }, 'to '), `.${group.target}`)),
    el('p', { class: item.error ? 'file-status error' : 'file-status', id: `status-${item.id}` }, item.status || `${pages ?? ''}${formatSize(item.file.size)}`),
    el('div', { class: 'file-tools' },
      merge && group.items.length > 1 && [
        tool('up', 'Move up', () => moveItem(group, item, -1), index === 0),
        tool('down', 'Move down', () => moveItem(group, item, 1), index === group.items.length - 1),
      ],
      isMedia(group) && el('button', {
        type: 'button', class: 'tool', id: `trim-${item.id}`, disabled: busy, 'aria-expanded': String(Boolean(item.trim)), 'aria-label': `Trim ${item.file.name}`,
        onclick: () => { item.trim = item.trim ? null : { start: '', end: '' }; render(); },
      }, item.trim ? 'Don’t trim' : 'Trim'),
      isBoard(group) && item.pages && el('button', {
        type: 'button', class: 'tool', id: `spin-${item.id}`, disabled: busy, 'aria-label': `Rotate all pages of ${item.file.name}`,
        onclick: () => { for (const page of item.pages) page.rotate += 90; render(); },
      }, 'Rotate all'),
      tool('remove', 'Remove', () => removeItem(group, item))),
    item.trim && renderTrim(item, busy),
    isBoard(group) && item.pages && renderPages(group, item, busy),
    item.progress !== null && el('progress', { id: `bar-${item.id}`, max: 1, value: item.progress, 'aria-label': `Converting ${item.file.name}` }),
    item.outputs.length > 0 && el('ul', { class: 'outputs' }, item.outputs.map((o) => renderOutput(o, `Save .${splitName(o.name).ext}`))));
}

// Trimming: play the file, stop at the right moment, and mark it.
function renderTrim(item, busy) {
  if (!item.player) {
    item.previewUrl = URL.createObjectURL(item.file);
    // A video element plays sound files too, and keeps odd ones from failing loudly.
    item.player = el(kindOf(item.file) === 'video' ? 'video' : 'audio', { src: item.previewUrl, controls: true, preload: 'metadata', playsinline: true });
    item.player.addEventListener('error', () => { item.noPreview = true; render(); }, { once: true });
  }
  const { problem } = readTrim(item);
  const field = (name, label, placeholder) => el('div', { class: 'time' },
    el('label', { for: `${name}-time-${item.id}` }, label),
    el('input', {
      id: `${name}-time-${item.id}`, type: 'text', inputmode: 'text', autocomplete: 'off', placeholder, value: item.trim[name], disabled: busy, 'aria-describedby': problem && `trim-problem-${item.id}`,
      onchange: (event) => { item.trim[name] = event.target.value; render(); },
    }),
    !item.noPreview && el('button', {
      type: 'button', class: 'tool', id: `${name}-here-${item.id}`, disabled: busy, 'aria-label': `Set ${name} to where the preview is`,
      onclick: () => { item.trim[name] = formatTime(item.player.currentTime); render(); },
    }, 'Use current time'));
  return el('div', { class: 'trim' },
    item.noPreview ? el('p', {}, 'Your browser can’t preview this file, but you can still type the times.') : el('div', { class: 'player', id: `player-${item.id}`, live: item.player }),
    el('div', { class: 'times' }, field('start', 'Start', '0:00'), field('end', 'End', 'End of file'),
      problem && el('p', { class: 'problem', id: `trim-problem-${item.id}` }, problem)));
}

// Page board: every page as a thumbnail you can rotate, leave out or split after.
const THUMB = 220;
const thumbnails = new IntersectionObserver((entries) => {
  for (const { isIntersecting, target } of entries) {
    if (!isIntersecting) continue;
    thumbnails.unobserve(target);
    target.draw();
  }
}, { rootMargin: '400px' });

function thumbnail(item, page) {
  if (page.canvas) return page.canvas;
  const canvas = el('canvas', { width: 1, height: 1, 'aria-hidden': 'true' });
  canvas.draw = async () => {
    try {
      const { drawThumbnail } = await import('./pdf.js');
      await drawThumbnail(item.doc.doc, page.index, canvas, THUMB * Math.min(devicePixelRatio, 2));
    } catch (error) {
      console.warn('No preview for this page', error);
    }
  };
  page.canvas = canvas;
  thumbnails.observe(canvas);
  return canvas;
}

function renderPages(group, item, busy) {
  return el('ol', { class: 'pages' }, item.pages.map((page) => {
    const n = page.index + 1;
    const id = `${item.id}-${n}`;
    const canvas = thumbnail(item, page);
    return el('li', { class: page.skip ? 'page skipped' : 'page', id: `page-${id}` },
      el('div', { class: 'sheet', style: `transform: rotate(${page.rotate}deg)`, live: canvas }),
      el('div', { class: 'page-tools' },
        el('span', {}, el('span', { class: 'visually-hidden' }, 'Page '), String(n)),
        el('button', { type: 'button', class: 'tool', id: `rotate-${id}`, title: 'Rotate', 'aria-label': `Rotate page ${n}`, disabled: busy || page.skip, onclick: () => { page.rotate += 90; render(); } }, icon('rotate')),
        el('button', { type: 'button', class: 'tool', id: `skip-${id}`, 'aria-label': page.skip ? `Keep page ${n}` : `Leave out page ${n}`, disabled: busy, onclick: () => { page.skip = !page.skip; render(); } }, page.skip ? 'Keep' : icon('remove'))),
      group.split === 'marks' && el('label', { class: 'choice cut' },
        el('input', { type: 'checkbox', id: `cut-${id}`, checked: page.cut, disabled: busy, onchange: () => { page.cut = !page.cut; render(); } }),
        el('span', {}, 'Split after')));
  }));
}

const renderOutput = (output, label) => el('li', {},
  el('a', { class: 'button', href: output.url, download: output.name, 'aria-label': `Save ${output.name}` }, `${label} (${formatSize(output.blob.size)})`));

// ---------------------------------------------------------------- Input

const picker = $('picker');
// iOS greys out unusual extensions when a list is given, so let it show everything.
if (!/iP(hone|ad|od)/.test(navigator.userAgent)) picker.accept = ACCEPT;
picker.addEventListener('change', () => { addFiles(picker.files); picker.value = ''; });

const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
let depth = 0;
const showDrop = (on) => { $('drop').hidden = !on; if (!on) depth = 0; };
addEventListener('dragenter', (event) => { if (hasFiles(event)) { event.preventDefault(); depth += 1; showDrop(true); } });
addEventListener('dragleave', (event) => { if (hasFiles(event)) { depth -= 1; if (depth <= 0) showDrop(false); } });
addEventListener('dragover', (event) => { if (hasFiles(event)) event.preventDefault(); });
addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  showDrop(false);
  addFiles(event.dataTransfer.files);
});
addEventListener('paste', (event) => { if (event.clipboardData?.files.length) addFiles(event.clipboardData.files); });
addEventListener('beforeunload', (event) => { if (job) event.preventDefault(); });

// ---------------------------------------------------------------- Intro

const DEMO = [['holiday', 'mp4'], ['holiday', 'mp3'], ['receipts', 'jpg'], ['receipts', 'pdf'], ['receipts', 'png'], ['holiday', 'mov']];
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  let step = 0;
  const timer = setInterval(() => {
    if (groups.size || step === DEMO.length) { clearInterval(timer); return; }
    const [base, ext] = DEMO[step++];
    const node = $('demo-ext');
    $('demo-base').textContent = base;
    node.textContent = `.${ext}`;
    node.dataset.kind = kindOfExt(ext);
    node.classList.remove('swap');
    void node.offsetWidth; // Restart the animation.
    node.classList.add('swap');
  }, 1400);
}
