/* =============================================
   SNUGGLE — Subtitle Decoding & WebVTT Conversion
   Strict UTF-8 with Windows-1252 fallback + BOM strip.
   Converts SRT to WebVTT and validates readable cues.
   ============================================= */

const TS_LINE_RE = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/g;
const SRT_TS_RE = /(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g;

export function stripBom(text) {
  return text.replace(/^\uFEFF/, '');
}

export function decodeSubtitleBytes(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Invalid subtitle bytes');
  }
  let text = '';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    text = new TextDecoder('utf-16le').decode(bytes);
  } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    text = new TextDecoder('utf-16be').decode(bytes);
  } else {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_) {
      text = new TextDecoder('windows-1252').decode(bytes);
    }
  }
  return stripBom(text).replace(/\r\n?/g, '\n');
}

export function hasReadableCues(text) {
  if (!text || typeof text !== 'string') return false;
  TS_LINE_RE.lastIndex = 0;
  if (TS_LINE_RE.test(text)) return true;
  if (/\[events\]/i.test(text) && /^\s*dialogue:/im.test(text)) return true;
  return false;
}

export function srtToWebVtt(text) {
  const clean = stripBom(String(text || '')).replace(/\r\n?/g, '\n').trim();
  if (!clean) return '';
  if (/^WEBVTT\b/i.test(clean)) {
    return clean;
  }
  // ASS/SSA passes through cleanly for GesturePlayer, or keep plain VTT if SRT
  if (/\[events\]/i.test(clean) && /^\s*dialogue:/im.test(clean)) {
    return clean;
  }
  const converted = clean.replace(SRT_TS_RE, '$1.$2');
  return `WEBVTT\n\n${converted}\n`;
}

export async function parseSubtitleFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    return { ok: false, reason: 'invalid_file' };
  }
  if (file.size > 4 * 1024 * 1024) {
    return { ok: false, reason: 'too_large' };
  }
  try {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const decoded = decodeSubtitleBytes(bytes);
    if (!hasReadableCues(decoded)) {
      return { ok: false, reason: 'no_cues' };
    }
    const vtt = srtToWebVtt(decoded);
    return {
      ok: true,
      name: file.name || 'Subtitles',
      vtt,
    };
  } catch (_) {
    return { ok: false, reason: 'decode_error' };
  }
}

export function createSubtitleBlobUrl(vttText) {
  if (!vttText || typeof URL === 'undefined' || typeof Blob === 'undefined') return null;
  const normalized = /^WEBVTT\b/i.test(vttText) ? vttText : srtToWebVtt(vttText);
  return URL.createObjectURL(new Blob([normalized], { type: 'text/vtt;charset=utf-8' }));
}
