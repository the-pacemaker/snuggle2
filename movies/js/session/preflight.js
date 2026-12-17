/* =============================================
   SNUGGLE — Host Preflight
   Confirms playability in a hidden video element,
   captures poster frame at ~10% runtime, and tidies title.
   ============================================= */

const NOISE_TAG_RE = /\b(2160p|1080p|720p|480p|4k|uhd|hdr|web[-_. ]?dl|webrip|bluray|bdrip|brrip|h\.?264|x264|h\.?265|x265|hevc|aac|ac3|dts|10bit|remux|proper|repack|extended|unrated)\b/i;

export function tidyMovieTitle(filename) {
  if (!filename || typeof filename !== 'string') return 'Movie';
  const base = filename.replace(/\.[^/.]+$/, '');
  const spaced = base
    .replace(/[\._]+/g, ' ')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, (m) => {
      const inner = m.slice(1, -1).trim();
      return /^(19\d\d|20\d\d)$/.test(inner) ? ` (${inner})` : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();

  const words = spaced.split(' ');
  const kept = [];
  for (const w of words) {
    if (NOISE_TAG_RE.test(w)) break;
    kept.push(w);
  }
  const clean = kept.join(' ').replace(/[-–—]+$/, '').trim();
  return clean || spaced || 'Movie';
}

export async function runPreflight(file) {
  if (!file || !file.size) {
    return { ok: false, reason: 'empty_file' };
  }
  // Matroska files cannot reliably stream via Service Worker byte-ranges across Safari/iOS
  if (/\.(mkv|mk3d|mka)$/i.test(file.name) || /matroska/i.test(file.type || '')) {
    return { ok: false, reason: 'mkv_not_supported' };
  }

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.style.position = 'fixed';
  video.style.width = '1px';
  video.style.height = '1px';
  video.style.opacity = '0';
  video.style.pointerEvents = 'none';

  const cleanup = () => {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
      video.remove();
    } catch (_) {}
    try { URL.revokeObjectURL(url); } catch (_) {}
  };

  try {
    const metaOk = await new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('error', onErr);
        resolve(ok);
      };
      const onMeta = () => {
        const playable = (video.videoWidth > 0 || video.videoHeight > 0) &&
          Number.isFinite(video.duration) && video.duration > 0;
        done(playable);
      };
      const onErr = () => done(false);
      const timer = setTimeout(() => done(false), 15000);
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('error', onErr);
      video.src = url;
      video.load();
    });

    if (!metaOk) {
      cleanup();
      return { ok: false, reason: 'unplayable' };
    }

    const durationSec = video.duration;
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;

    // Seek to ~10% (clamped to <= 30 s so large files respond quickly) for poster frame
    const posterTime = Math.min(Math.max(durationSec * 0.1, 0.5), 30, Math.max(0, durationSec - 0.5));
    const posterUrl = await capturePosterFrame(video, posterTime, width, height);

    cleanup();
    return {
      ok: true,
      movie: {
        title: tidyMovieTitle(file.name),
        fileName: file.name || 'movie.mp4',
        mime: inferVideoMime(file),
        durationSec,
        sizeBytes: file.size,
        posterUrl,
        hasSubtitles: false,
      },
    };
  } catch (_) {
    cleanup();
    return { ok: false, reason: 'unplayable' };
  }
}

function inferVideoMime(file) {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.webm')) return 'video/webm';
  if (name.endsWith('.mov')) return 'video/quicktime';
  if (name.endsWith('.mp4') || name.endsWith('.m4v')) return 'video/mp4';
  const rawType = String(file.type || '').toLowerCase().trim();
  if (rawType === 'video/x-m4v' || rawType === 'video/mp4v-es') return 'video/mp4';
  if (/^video\//i.test(rawType)) return rawType;
  return 'video/mp4';
}

async function capturePosterFrame(video, targetTime, vw, vh) {
  try {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        video.removeEventListener('seeked', done);
        video.removeEventListener('loadeddata', done);
        resolve();
      };
      const timer = setTimeout(done, 2500);
      video.addEventListener('seeked', done, { once: true });
      video.addEventListener('loadeddata', done, { once: true });
      try {
        video.currentTime = targetTime;
      } catch (_) {
        done();
      }
    });

    const maxW = 640;
    const scale = vw > maxW ? (maxW / vw) : 1;
    const cw = Math.max(160, Math.round(vw * scale));
    const ch = Math.max(90, Math.round(vh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return '';
    ctx.drawImage(video, 0, 0, cw, ch);
    return canvas.toDataURL('image/jpeg', 0.76);
  } catch (_) {
    return '';
  }
}
