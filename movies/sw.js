/* =============================================
   SNUGGLE — Local Stream Playback Service Worker
   Answers HTTP Range requests for /movies/stream/<id>.mp4
   directly from OPFS chunks, waking the page for missing pieces.
   Stateless across worker restarts (rebuilds from OPFS meta.json).
   ============================================= */

const OPFS_ROOT_DIR = 'snuggle-stream';
const MAX_RANGE_BYTES = 4 * 1024 * 1024; // 4 MiB cap per 206 response
const CHUNK_WAIT_TIMEOUT_MS = 25000;

const sessionMetaCache = new Map();
const chunkWaiters = new Map(); // `${sessionId}:${chunk}` -> Set<{ resolve, reject, timer }>

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.t === 'sw_register_session' && msg.meta && msg.meta.id) {
    sessionMetaCache.set(msg.meta.id, msg.meta);
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
    return;
  }

  if (msg.t === 'sw_have' && msg.sessionId != null && msg.chunk != null) {
    wakeChunkWaiters(msg.sessionId, msg.chunk);
    return;
  }

  if (msg.t === 'sw_clear_session' && msg.sessionId) {
    sessionMetaCache.delete(msg.sessionId);
    const prefix = `${msg.sessionId}:`;
    for (const [key, set] of chunkWaiters.entries()) {
      if (key.startsWith(prefix)) {
        for (const w of set) {
          clearTimeout(w.timer);
          w.reject(new Error('Session cleared'));
        }
        chunkWaiters.delete(key);
      }
    }
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const match = url.pathname.match(/\/movies\/stream\/([^/]+)\.mp4$/);
  if (!match) return;

  const sessionId = decodeURIComponent(match[1]);
  const method = event.request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return;

  event.respondWith(handleStreamRequest(event.request, sessionId, method));
});

function wakeChunkWaiters(sessionId, chunk) {
  const key = `${sessionId}:${chunk}`;
  const set = chunkWaiters.get(key);
  if (!set) return;
  chunkWaiters.delete(key);
  for (const w of set) {
    clearTimeout(w.timer);
    w.resolve();
  }
}

async function getSessionDir(sessionId) {
  const root = await navigator.storage.getDirectory();
  const appDir = await root.getDirectoryHandle(OPFS_ROOT_DIR);
  return appDir.getDirectoryHandle(sessionId);
}

async function getSessionMeta(sessionId) {
  if (sessionMetaCache.has(sessionId)) {
    return sessionMetaCache.get(sessionId);
  }
  try {
    const dir = await getSessionDir(sessionId);
    const fh = await dir.getFileHandle('meta.json');
    const file = await fh.getFile();
    const meta = JSON.parse(await file.text());
    if (meta && meta.id) {
      sessionMetaCache.set(sessionId, meta);
      return meta;
    }
  } catch (_) {}
  return null;
}

async function readChunkFromOpfs(sessionId, chunkIndex) {
  try {
    const dir = await getSessionDir(sessionId);
    const chunksDir = await dir.getDirectoryHandle('chunks');
    const fh = await chunksDir.getFileHandle(String(chunkIndex));
    return await fh.getFile();
  } catch (_) {
    return null;
  }
}

async function notifyClients(payload) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      c.postMessage(payload);
    }
  } catch (_) {}
}

function waitForChunk(sessionId, chunkIndex) {
  const key = `${sessionId}:${chunkIndex}`;
  return new Promise((resolve, reject) => {
    let set = chunkWaiters.get(key);
    if (!set) {
      set = new Set();
      chunkWaiters.set(key, set);
    }
    const entry = {
      resolve: () => {
        clearInterval(poll);
        resolve();
      },
      reject: (err) => {
        clearInterval(poll);
        reject(err);
      },
      timer: null,
    };
    // Safety poll in case a postMessage happened during SW restart
    const poll = setInterval(async () => {
      const f = await readChunkFromOpfs(sessionId, chunkIndex);
      if (f) {
        set.delete(entry);
        if (set.size === 0) chunkWaiters.delete(key);
        clearTimeout(entry.timer);
        clearInterval(poll);
        resolve();
      }
    }, 350);

    entry.timer = setTimeout(() => {
      set.delete(entry);
      if (set.size === 0) chunkWaiters.delete(key);
      clearInterval(poll);
      reject(new Error(`Timeout waiting for chunk ${chunkIndex}`));
    }, CHUNK_WAIT_TIMEOUT_MS);

    set.add(entry);
  });
}

async function ensureChunkFile(sessionId, chunkIndex) {
  let file = await readChunkFromOpfs(sessionId, chunkIndex);
  if (file) return file;

  await notifyClients({ t: 'sw_need', sessionId, chunk: chunkIndex, urgent: true });
  await waitForChunk(sessionId, chunkIndex);
  file = await readChunkFromOpfs(sessionId, chunkIndex);
  if (!file) throw new Error(`Chunk ${chunkIndex} missing after notification`);
  return file;
}

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return { invalid: true };

  let start;
  let end;
  if (m[1] === '' && m[2] === '') {
    return { invalid: true };
  }
  if (m[1] === '') {
    // Suffix range: bytes=-N
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(m[1]);
    end = m[2] !== '' ? Number(m[2]) : totalSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return { invalid: true };
  }
  return {
    invalid: false,
    explicitEnd: m[2] !== '',
    start,
    end: Math.min(end, totalSize - 1),
  };
}

async function handleStreamRequest(request, sessionId, method) {
  const meta = await getSessionMeta(sessionId);
  if (!meta || !meta.size) {
    return new Response('Stream unavailable', { status: 404 });
  }

  const totalSize = meta.size;
  const chunkBytes = meta.chunkBytes || (1024 * 1024);
  const contentType = meta.mime || 'video/mp4';
  const rangeHeader = request.headers.get('Range');

  if (method === 'HEAD') {
    if (rangeHeader) {
      const parsed = parseRangeHeader(rangeHeader, totalSize);
      if (parsed && parsed.invalid) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` } });
      }
      const end = Math.min(parsed.end, parsed.start + MAX_RANGE_BYTES - 1);
      return new Response(null, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${parsed.start}-${end}/${totalSize}`,
          'Content-Length': String(end - parsed.start + 1),
          'Cache-Control': 'no-store',
        },
      });
    }
    return new Response(null, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalSize),
        'Cache-Control': 'no-store',
      },
    });
  }

  const parsed = parseRangeHeader(rangeHeader, totalSize);
  if (parsed && parsed.invalid) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` } });
  }

  const start = parsed ? parsed.start : 0;
  let requestedEnd = parsed ? parsed.end : Math.min(totalSize - 1, MAX_RANGE_BYTES - 1);
  requestedEnd = Math.min(requestedEnd, totalSize - 1, start + MAX_RANGE_BYTES - 1);

  notifyClients({ t: 'sw_cursor', sessionId, start, end: requestedEnd });

  const firstChunk = Math.floor(start / chunkBytes);
  const maxChunk = Math.floor(requestedEnd / chunkBytes);

  try {
    // Ensure the starting chunk is present before answering
    const firstFile = await ensureChunkFile(sessionId, firstChunk);
    const parts = [];

    const firstOffsetInChunk = start - (firstChunk * chunkBytes);
    const firstChunkEndByte = Math.min(requestedEnd, (firstChunk + 1) * chunkBytes - 1);
    const firstSliceLen = firstChunkEndByte - start + 1;
    parts.push(await firstFile.slice(firstOffsetInChunk, firstOffsetInChunk + firstSliceLen).arrayBuffer());

    let actualEnd = firstChunkEndByte;

    // For open-ended requests (bytes=start-), append any contiguous chunks already in OPFS
    // without blocking on future chunks; for explicit short ranges (e.g. moov probe), gather all requested chunks.
    const mustGatherAll = parsed && parsed.explicitEnd && (requestedEnd - start) <= MAX_RANGE_BYTES;

    for (let c = firstChunk + 1; c <= maxChunk; c++) {
      const f = mustGatherAll
        ? await ensureChunkFile(sessionId, c)
        : await readChunkFromOpfs(sessionId, c);
      if (!f) break;
      const chunkEndByte = Math.min(requestedEnd, (c + 1) * chunkBytes - 1);
      const len = chunkEndByte - (c * chunkBytes) + 1;
      parts.push(await f.slice(0, len).arrayBuffer());
      actualEnd = chunkEndByte;
    }

    const totalLen = actualEnd - start + 1;
    const body = new Blob(parts, { type: contentType });

    return new Response(body, {
      status: 206,
      statusText: 'Partial Content',
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${actualEnd}/${totalSize}`,
        'Content-Length': String(totalLen),
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    return new Response(err && err.message ? err.message : 'Stream interrupted', { status: 504 });
  }
}
