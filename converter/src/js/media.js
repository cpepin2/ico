// Video and audio, converted by ffmpeg compiled to WebAssembly.

import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { UserError, Cancelled } from './errors.js';
import { MIME, splitName } from './formats.js';

let engine = null; // { ffmpeg, threads }
let loading = null;
let lastLog = [];

const url = (path) => new URL(`../vendor/${path}`, import.meta.url).href;

async function start(core) {
  const ffmpeg = new FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    lastLog.push(message);
    if (lastLog.length > 200) lastLog.shift();
  });
  try {
    await ffmpeg.load({ coreURL: url(`${core}/ffmpeg-core.js`), wasmURL: url(`${core}/ffmpeg-core.wasm`) });
  } catch (error) {
    ffmpeg.terminate();
    throw error;
  }
  return ffmpeg;
}

async function getEngine() {
  if (engine) return engine;
  loading ??= (async () => {
    // The threaded build is several times faster at encoding video, but it needs
    // cross-origin isolation headers. Without them, use the single-threaded build.
    if (globalThis.crossOriginIsolated) {
      try {
        return { ffmpeg: await start('core-mt'), threads: Math.min(navigator.hardwareConcurrency || 2, 8) };
      } catch (error) {
        console.warn('Threaded engine failed to start, using the single-threaded one', error);
      }
    }
    return { ffmpeg: await start('core'), threads: 1 };
  })();
  try {
    engine = await loading;
    return engine;
  } catch (error) {
    console.error(error);
    throw new UserError('The converter could not be downloaded. Check your connection and try again.');
  } finally {
    loading = null;
  }
}

function stopEngine() {
  engine?.ffmpeg.terminate();
  engine = null;
}

async function probe(ffmpeg, input) {
  await ffmpeg.ffprobe([
    '-v', 'error', '-show_entries',
    'format=duration:stream=index,codec_type,codec_name,pix_fmt,width,height:stream_disposition=attached_pic',
    '-of', 'json', input, '-o', 'probe.json',
  ]);
  let info;
  try {
    info = JSON.parse(await ffmpeg.readFile('probe.json', 'utf8'));
  } catch {
    info = {};
  }
  await ffmpeg.deleteFile('probe.json').catch(() => {});
  const streams = info.streams ?? [];
  return {
    duration: Number(info.format?.duration) || 0,
    video: streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic),
    audio: streams.filter((s) => s.codec_type === 'audio'),
  };
}

// Codecs each container can carry as they are. When the file already matches we
// copy the streams: it takes seconds and loses nothing.
const COPY = {
  mp4: { video: ['h264', 'hevc', 'av1', 'mpeg4'], audio: ['aac', 'mp3', 'ac3', 'eac3', 'alac'] },
  mov: { video: ['h264', 'hevc', 'mpeg4', 'prores', 'mjpeg'], audio: ['aac', 'mp3', 'ac3', 'alac', 'pcm_s16le', 'pcm_s24le'] },
  mkv: { video: ['h264', 'hevc', 'av1', 'vp8', 'vp9', 'mpeg4', 'mpeg2video'], audio: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'vorbis', 'flac', 'pcm_s16le', 'dts'] },
  webm: { video: ['vp8', 'vp9', 'av1'], audio: ['opus', 'vorbis'] },
  avi: { video: ['mpeg4', 'msmpeg4v3', 'mjpeg'], audio: ['mp3', 'pcm_s16le', 'ac3'] },
};

const EVEN = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
// Fit inside a square without enlarging, keeping even dimensions.
const fitInside = (side) => `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;

const canCopy = (target, info) => ({
  video: COPY[target].video.includes(info.video.codec_name),
  audio: info.audio.every((s) => COPY[target].audio.includes(s.codec_name)),
});

/** Share out a byte limit between picture and sound. */
function budget(bytes, seconds, hasAudio) {
  const total = (bytes * 8 * 0.94) / seconds;
  const audio = hasAudio ? Math.round(Math.min(128_000, Math.max(32_000, total * 0.12))) : 0;
  const video = Math.round(total - audio);
  if (video < 50_000) {
    throw new UserError(`This is too long to fit in ${Math.round(bytes / 1e6)} MB. Raise the limit or trim it.`);
  }
  const side = video > 3_000_000 ? 1920 : video > 1_000_000 ? 1280 : video > 450_000 ? 854 : 640;
  return { video, audio, side };
}

function gifArgs(small) {
  const [fps, width] = small ? [8, 320] : [12, 540];
  return [
    '-filter_complex',
    `[0:v:0]fps=${fps},scale='min(${width},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`,
    '-an', '-loop', '0',
  ];
}

/** `limit` is a budget() result, or null when there is no size limit. */
function videoArgs(target, info, { small, limit, exact, threads }) {
  if (target === 'gif') return gifArgs(small);

  const args = ['-map', '0:v:0', '-map', limit ? '0:a:0?' : '0:a?'];
  const copy = canCopy(target, info);
  const encode = small || limit;

  if (copy.video && !encode && !exact) {
    args.push('-c:v', 'copy');
    // Apple players only recognise HEVC under this tag.
    if (info.video.codec_name === 'hevc' && (target === 'mp4' || target === 'mov')) args.push('-tag:v', 'hvc1');
  } else {
    args.push('-vf', limit ? fitInside(limit.side) : small ? fitInside(1280) : EVEN, '-pix_fmt', 'yuv420p');
    const rate = limit && ['-b:v', String(limit.video), '-maxrate', String(Math.round(limit.video * 1.3)), '-bufsize', String(limit.video * 2)];
    if (target === 'webm') {
      args.push('-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '5', ...(rate || ['-crf', small ? '30' : '12', '-b:v', small ? '1M' : '5M']));
    } else if (target === 'avi') {
      args.push('-c:v', 'mpeg4', ...(rate || ['-q:v', small ? '8' : '3']));
    } else {
      args.push('-c:v', 'libx264', '-preset', threads > 1 ? 'veryfast' : 'ultrafast', ...(rate || ['-crf', small ? '28' : '20']));
    }
  }

  if (copy.audio && !encode) {
    args.push('-c:a', 'copy');
  } else {
    const rate = limit ? String(limit.audio || 64_000) : small ? '96k' : '192k';
    if (target === 'webm') args.push('-c:a', 'libopus', '-b:a', rate, '-ar', '48000', '-ac', '2');
    else if (target === 'avi') args.push('-c:a', 'libmp3lame', '-b:a', rate, '-ac', '2');
    else args.push('-c:a', 'aac', '-b:a', rate, '-ac', '2');
  }
  if (target === 'mp4' || target === 'mov') args.push('-movflags', '+faststart');
  return args;
}

function audioArgs(target, info, small) {
  const args = ['-map', '0:a:0', '-vn'];
  const codec = info.audio[0].codec_name;
  switch (target) {
    case 'mp3': return [...args, ...(codec === 'mp3' && !small ? ['-c:a', 'copy'] : ['-c:a', 'libmp3lame', '-b:a', small ? '128k' : '256k'])];
    case 'm4a': return [...args, ...(codec === 'aac' && !small ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', small ? '96k' : '224k']), '-movflags', '+faststart'];
    case 'ogg': return [...args, ...(codec === 'vorbis' && !small ? ['-c:a', 'copy'] : ['-c:a', 'libvorbis', '-q:a', small ? '3' : '7'])];
    case 'wav': return [...args, '-c:a', 'pcm_s16le'];
    case 'flac': return [...args, '-c:a', 'flac'];
    default: throw new Error(`Unknown audio target ${target}`);
  }
}

/**
 * Convert one video or audio File. Returns a Blob.
 * options: size ('best' | 'small' | 'limit'), limitMb, trim ({ start, end } in
 * seconds, end may be null), exact (re-encode so cuts land on the exact frame).
 */
export async function convertMedia(file, target, options) {
  const { onStatus, signal } = options;
  if (!engine) onStatus('Getting the video and audio converter ready');

  let rejectOnAbort;
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => { stopEngine(); reject(new Cancelled()); };
  });
  aborted.catch(() => {});
  signal?.addEventListener('abort', rejectOnAbort, { once: true });

  try {
    if (signal?.aborted) throw new Cancelled();
    return await Promise.race([run(file, target, options), aborted]);
  } catch (error) {
    if (error instanceof UserError || error instanceof Cancelled) throw error;
    // A crash (usually out of memory) leaves the engine unusable, so drop it.
    console.error(error, lastLog.join('\n'));
    stopEngine();
    throw new UserError('This file needs more memory than the browser allows. Try “Smaller file”, or a shorter clip.');
  } finally {
    signal?.removeEventListener('abort', rejectOnAbort);
  }
}

async function run(file, target, { size, limitMb, trim, exact, onStatus, onProgress }) {
  const { ffmpeg, threads } = await getEngine();
  lastLog = [];

  // Mounting reads the file straight from disk instead of copying it into memory.
  const { ext } = splitName(file.name);
  const input = `/in/input${ext ? `.${ext}` : ''}`;
  const output = `output.${target}`;
  await ffmpeg.createDir('/in').catch(() => {});
  await ffmpeg.mount('WORKERFS', { blobs: [{ name: input.slice(4), data: file }] }, '/in');

  let duration = 0; // Of the part being converted.
  const report = ({ time }) => {
    if (duration > 0 && time > 0) onProgress(Math.min(time / 1e6 / duration, 0.99));
  };
  ffmpeg.on('progress', report);

  try {
    onStatus('Reading');
    const info = await probe(ffmpeg, input);
    const wantsVideo = target in COPY || target === 'gif';
    if (!info.video && info.audio.length === 0) {
      throw new UserError('This file could not be read. It may be damaged or copy protected.');
    }
    if (wantsVideo && !info.video) throw new UserError('This file has no picture. Choose an audio format instead.');
    if (!wantsVideo && info.audio.length === 0) throw new UserError('This video has no sound, so there is no audio to save.');

    const start = trim?.start ?? 0;
    if (info.duration && start >= info.duration) throw new UserError('The trim starts after the end of this file.');
    const end = Math.min(trim?.end ?? Infinity, info.duration || Infinity);
    duration = Number.isFinite(end) ? end - start : 0;
    const cut = [...(start > 0 ? ['-ss', String(start)] : []), ...(trim?.end != null ? ['-t', String(trim.end - start)] : [])];

    const encode = async (args) => {
      const code = await ffmpeg.exec([
        '-hide_banner', '-y', ...cut, '-i', input, ...args,
        ...(threads > 1 ? ['-threads', String(threads)] : []),
        output,
      ]);
      if (code !== 0) {
        const log = lastLog.join('\n');
        if (/Cannot allocate memory|Aborted|out of memory/i.test(log)) throw new Error('out of memory');
        console.error(log);
        throw new UserError(`This file could not be converted to .${target}. Try another format.`);
      }
      return new Blob([await ffmpeg.readFile(output)], { type: MIME[target] });
    };

    onStatus('Converting');
    const small = size === 'small';
    if (!wantsVideo) return await encode(audioArgs(target, info, small));
    const plan = { small, limit: null, exact: exact && start > 0, threads };
    if (size !== 'limit' || target === 'gif') return await encode(videoArgs(target, info, plan));

    if (!duration) throw new UserError('The length of this file is unknown, so a size limit can’t be used. Choose “Smaller file” instead.');
    const limit = limitMb * 1e6;
    const copy = canCopy(target, info);
    if (copy.video && copy.audio && file.size * (duration / info.duration) < limit * 0.95) {
      const blob = await encode(videoArgs(target, info, plan)); // Already small enough: leave the quality alone.
      if (blob.size <= limit) return blob;
    }
    // One pass can overshoot, so measure the result and tighten if needed.
    let allowed = limit;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const blob = await encode(videoArgs(target, info, { ...plan, limit: budget(allowed, duration, info.audio.length > 0) }));
      if (blob.size <= limit) return blob;
      onStatus('A little too big, trying again');
      allowed *= (limit / blob.size) * 0.95;
    }
    throw new UserError(`This could not be made smaller than ${limitMb} MB. Raise the limit or trim it.`);
  } finally {
    ffmpeg.off('progress', report);
    await ffmpeg.deleteFile(output).catch(() => {});
    await ffmpeg.unmount('/in').catch(() => {});
  }
}

/** Decode an image the browser cannot open (TIFF, mostly) into a PNG Blob. */
export async function imageToPng(file, options) {
  let rejectOnAbort;
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => { stopEngine(); reject(new Cancelled()); };
  });
  aborted.catch(() => {});
  options.signal?.addEventListener('abort', rejectOnAbort, { once: true });
  const work = async () => {
    const { ffmpeg } = await getEngine();
    const { ext } = splitName(file.name);
    const input = `image.${ext || 'bin'}`;
    try {
      await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
      const code = await ffmpeg.exec(['-y', '-i', input, '-frames:v', '1', 'image-out.png']);
      if (code !== 0) return null;
      return new Blob([await ffmpeg.readFile('image-out.png')], { type: 'image/png' });
    } finally {
      await ffmpeg.deleteFile(input).catch(() => {});
      await ffmpeg.deleteFile('image-out.png').catch(() => {});
    }
  };
  try {
    return await Promise.race([work(), aborted]);
  } finally {
    options.signal?.removeEventListener('abort', rejectOnAbort);
  }
}
