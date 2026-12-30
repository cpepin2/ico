// What we accept, and what each kind of file can become.

const KIND_BY_EXT = {
  video: 'mp4 m4v mov mkv webm avi wmv flv mpg mpeg ts mts m2ts 3gp ogv vob',
  audio: 'mp3 m4a aac wav flac ogg oga opus wma aiff aif amr m4b caf',
  image: 'jpg jpeg jfif png webp gif bmp svg avif heic heif tif tiff ico',
  pdf: 'pdf',
};

const extToKind = new Map(
  Object.entries(KIND_BY_EXT).flatMap(([kind, list]) => list.split(' ').map((ext) => [ext, kind])),
);

const AUDIO_TARGETS = ['mp3', 'm4a', 'wav', 'flac', 'ogg'];

export const KINDS = {
  video: {
    one: 'video',
    many: 'videos',
    targets: [
      { label: 'Video', exts: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'gif'] },
      { label: 'Audio only', exts: AUDIO_TARGETS },
    ],
    initial: 'mp4',
  },
  audio: {
    one: 'audio file',
    many: 'audio files',
    targets: [{ label: 'Audio', exts: AUDIO_TARGETS }],
    initial: 'mp3',
  },
  image: {
    one: 'image',
    many: 'images',
    targets: [
      { label: 'Document', exts: ['pdf'] },
      { label: 'Image', exts: ['jpg', 'png', 'webp'] },
    ],
    initial: 'pdf',
  },
  pdf: {
    one: 'PDF',
    many: 'PDFs',
    targets: [
      { label: 'Merge, split or rotate', exts: ['pdf'] },
      { label: 'Image of every page', exts: ['jpg', 'png', 'webp'] },
      { label: 'Text', exts: ['txt'] },
    ],
    initial: 'pdf',
  },
};

export const MIME = {
  mp4: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm',
  avi: 'video/x-msvideo', gif: 'image/gif', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip',
};

export const ACCEPT = [...extToKind.keys()].map((ext) => `.${ext}`).join(',') + ',video/*,audio/*,image/*';

/** Split "trip.final.mov" into { base: "trip.final", ext: "mov" }. */
export function splitName(name) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
}

/** The kind of a File, judged by extension first and MIME type second. */
export function kindOf(file) {
  const known = extToKind.get(splitName(file.name).ext);
  if (known) return known;
  if (file.type === 'application/pdf') return 'pdf';
  const major = file.type.split('/')[0];
  return ['video', 'audio', 'image'].includes(major) ? major : null;
}

/** The colour family an extension belongs to when it is shown on screen. */
export function kindOfExt(ext) {
  return extToKind.get(ext) ?? 'pdf';
}

export function formatSize(bytes) {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1000;
  let i = 0;
  while (value >= 999.5 && i < units.length - 1) { value /= 1000; i += 1; }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}

/** "1:02:03.5", "2:03" or "123" to seconds. Empty is null; anything else is NaN. */
export function parseTime(text) {
  const clean = text.trim();
  if (!clean) return null;
  if (!/^(\d+:){0,2}\d+([.,]\d+)?$/.test(clean)) return NaN;
  return clean.replace(',', '.').split(':').reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatTime(seconds) {
  const tenths = Math.round(seconds * 10);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor(tenths / 600) % 60;
  const s = Math.floor(tenths / 10) % 60;
  const two = (n) => String(n).padStart(2, '0');
  return `${h ? `${h}:${two(m)}` : m}:${two(s)}${tenths % 10 ? `.${tenths % 10}` : ''}`;
}
