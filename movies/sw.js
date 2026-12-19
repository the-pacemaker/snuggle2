/* =============================================
   SNUGGLE — Local Stream Playback Service Worker
   Answers HTTP Range requests for /movies/stream/<id>.mp4
   directly from OPFS chunks, waking the page for missing pieces.
   Stateless across worker restarts (rebuilds from OPFS meta.json).
   ============================================= */

const OPFS_ROOT_DIR = 'snuggle-stream';
const MAX_RANGE_BYTES = 2 * 1024 * 1024; // 2 MiB cap per 206 response
const MAX_MEM_CHUNKS = 32; // ~8 MiB hot chunk RAM cache for zero-disk-wait playback & seeks
const CHUNK_WAIT_TIMEOUT_MS = 45000;
const CHUNK_NEED_REMIND_MS = 3000;

const sessionMetaCache = new Map();
const chunkWaiters = new Map(); // `${sessionId}:${chunk}` -> Set<{ resolve, reject, timer }>
const chunkMemCache = new Map(); // `${sessionId}:${chunk}` -> Uint8Array

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.t === 'sw_claim') {
    event.waitUntil(
      self.clients.claim().then(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ ok: true });
        }
      }).catch(() => {
        if (event.ports && event.ports[0]) {
          event.ports[0].postMessage({ ok: false });
        }
      })
    );
    return;
  }

  if (msg.t === 'sw_register_session' && msg.meta && msg.meta.id) {
    sessionMetaCache.set(msg.meta.id, msg.meta);
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
    return;
  }

  if (msg.t === 'sw_have' && msg.sessionId != null && msg.chunk != null) {
    if (msg.data) {
      cacheChunkBytes(msg.sessionId, msg.chunk, msg.data);
    }
    wakeChunkWaiters(msg.sessionId, msg.chunk);
    if (event.ports && event.ports[0]) {
      event.ports[0].postMessage({ ok: true });
    }
    return;
  }

  if (msg.t === 'sw_clear_session' && msg.sessionId) {
    sessionMetaCache.delete(msg.sessionId);
    const prefix = `${msg.sessionId}:`;
    for (const key of chunkMemCache.keys()) {
      if (key.startsWith(prefix)) chunkMemCache.delete(key);
    }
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

function cacheChunkBytes(sessionId, chunkIndex, raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const key = `${sessionId}:${chunkIndex}`;
  if (chunkMemCache.has(key)) chunkMemCache.delete(key);
  chunkMemCache.set(key, bytes);
  while (chunkMemCache.size > MAX_MEM_CHUNKS) {
    const oldest = chunkMemCache.keys().next().value;
    chunkMemCache.delete(oldest);
  }
}

function expectedChunkSize(meta, chunkIndex) {
  if (!meta || !meta.size) return 0;
  const chunkBytes = meta.chunkBytes || (1024 * 1024);
  const total = Math.ceil(meta.size / chunkBytes);
  if (chunkIndex < 0 || chunkIndex >= total) return 0;
  if (chunkIndex === total - 1) {
    const rem = meta.size % chunkBytes;
    return rem === 0 ? chunkBytes : rem;
  }
  return chunkBytes;
}

function normalizeVideoMime(mime) {
  const m = String(mime || '').toLowerCase().trim();
  if (!m || m === 'video/x-m4v' || m === 'video/mp4v-es' || m === 'application/octet-stream') {
    return 'video/mp4';
  }
  return m;
}

async function readChunkFromOpfs(sessionId, chunkIndex, expectedSize = 0) {
  try {
    const dir = await getSessionDir(sessionId);
    const chunksDir = await dir.getDirectoryHandle('chunks');
    const fh = await chunksDir.getFileHandle(String(chunkIndex));
    const file = await fh.getFile();
    // Ignore 0-byte or partially-committed files while OPFS createWritable() is still open
    if (!file || file.size === 0 || (expectedSize > 0 && file.size !== expectedSize)) {
      return null;
    }
    return file;
  } catch (_) {
    return null;
  }
}

async function readChunkSource(sessionId, chunkIndex, meta = null) {
  const expectedSize = meta ? expectedChunkSize(meta, chunkIndex) : 0;
  const key = `${sessionId}:${chunkIndex}`;
  const mem = chunkMemCache.get(key);
  if (mem && (expectedSize <= 0 || mem.byteLength === expectedSize)) {
    return {
      size: mem.byteLength,
      slice(s, e) {
        const sub = mem.subarray(s, e);
        return {
          async arrayBuffer() {
            return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
          },
        };
      },
    };
  }
  return readChunkFromOpfs(sessionId, chunkIndex, expectedSize);
}

async function notifyClients(payload) {
  try {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      c.postMessage(payload);
    }
  } catch (_) {}
}

function waitForChunk(sessionId, chunkIndex, meta = null) {
  const key = `${sessionId}:${chunkIndex}`;
  return new Promise((resolve, reject) => {
    let set = chunkWaiters.get(key);
    if (!set) {
      set = new Set();
      chunkWaiters.set(key, set);
    }
    let lastRemindAt = Date.now();
    const cleanup = () => {
      clearInterval(poll);
      clearTimeout(entry.timer);
    };
    const entry = {
      resolve: () => {
        cleanup();
        resolve();
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      timer: null,
    };
    // Safety poll in case a postMessage happened during SW restart, plus periodic sw_need reminders
    const poll = setInterval(async () => {
      const f = await readChunkSource(sessionId, chunkIndex, meta);
      if (f) {
        set.delete(entry);
        if (set.size === 0) chunkWaiters.delete(key);
        cleanup();
        resolve();
        return;
      }
      if (Date.now() - lastRemindAt >= CHUNK_NEED_REMIND_MS) {
        lastRemindAt = Date.now();
        notifyClients({ t: 'sw_need', sessionId, chunk: chunkIndex, urgent: true });
      }
    }, 250);

    entry.timer = setTimeout(() => {
      set.delete(entry);
      if (set.size === 0) chunkWaiters.delete(key);
      cleanup();
      reject(new Error(`Timeout waiting for chunk ${chunkIndex}`));
    }, CHUNK_WAIT_TIMEOUT_MS);

    set.add(entry);
  });
}

async function ensureChunkFile(sessionId, chunkIndex, meta = null) {
  let file = await readChunkSource(sessionId, chunkIndex, meta);
  if (file) return file;

  await notifyClients({ t: 'sw_need', sessionId, chunk: chunkIndex, urgent: true });
  await waitForChunk(sessionId, chunkIndex, meta);
  file = await readChunkSource(sessionId, chunkIndex, meta);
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
    return new Response('Stream unavailable', { status: 404, headers: { 'X-Snuggle-SW': '1' } });
  }

  const totalSize = meta.size;
  const chunkBytes = meta.chunkBytes || (1024 * 1024);
  const contentType = normalizeVideoMime(meta.mime);
  const rangeHeader = request.headers.get('Range');

  if (method === 'HEAD') {
    if (rangeHeader) {
      const parsed = parseRangeHeader(rangeHeader, totalSize);
      if (parsed && parsed.invalid) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}`, 'X-Snuggle-SW': '1' } });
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
          'X-Snuggle-SW': '1',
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
        'X-Snuggle-SW': '1',
      },
    });
  }

  const parsed = parseRangeHeader(rangeHeader, totalSize);
  if (parsed && parsed.invalid) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${totalSize}`, 'X-Snuggle-SW': '1' } });
  }

  const start = parsed ? parsed.start : 0;
  let requestedEnd = parsed ? parsed.end : Math.min(totalSize - 1, MAX_RANGE_BYTES - 1);
  requestedEnd = Math.min(requestedEnd, totalSize - 1, start + MAX_RANGE_BYTES - 1);

  notifyClients({ t: 'sw_cursor', sessionId, start, end: requestedEnd });

  const firstChunk = Math.floor(start / chunkBytes);
  const maxChunk = Math.floor(requestedEnd / chunkBytes);

  try {
    // Ensure the starting chunk is present before answering
    const firstFile = await ensureChunkFile(sessionId, firstChunk, meta);
    const parts = [];

    const firstOffsetInChunk = start - (firstChunk * chunkBytes);
    const firstChunkEndByte = Math.min(requestedEnd, (firstChunk + 1) * chunkBytes - 1);
    const firstSliceLen = firstChunkEndByte - start + 1;
    const firstBuf = await firstFile.slice(firstOffsetInChunk, firstOffsetInChunk + firstSliceLen).arrayBuffer();
    if (firstBuf.byteLength !== firstSliceLen) {
      throw new Error(`Incomplete chunk ${firstChunk} (${firstBuf.byteLength}/${firstSliceLen})`);
    }
    parts.push(firstBuf);

    let actualEnd = firstChunkEndByte;

    // For open-ended requests (bytes=start-), append any contiguous chunks already ready
    // without blocking on future chunks; for explicit short ranges (e.g. moov probe), gather all requested chunks.
    const mustGatherAll = (parsed && parsed.explicitEnd && (requestedEnd - start) <= MAX_RANGE_BYTES) ||
      (!parsed && totalSize <= MAX_RANGE_BYTES);

    for (let c = firstChunk + 1; c <= maxChunk; c++) {
      const f = mustGatherAll
        ? await ensureChunkFile(sessionId, c, meta)
        : await readChunkSource(sessionId, c, meta);
      if (!f) break;
      const chunkEndByte = Math.min(requestedEnd, (c + 1) * chunkBytes - 1);
      const len = chunkEndByte - (c * chunkBytes) + 1;
      const buf = await f.slice(0, len).arrayBuffer();
      if (buf.byteLength !== len) break;
      parts.push(buf);
      actualEnd = chunkEndByte;
    }

    const totalLen = actualEnd - start + 1;
    const body = new Blob(parts, { type: contentType });
    const sendFullOk = !parsed && start === 0 && actualEnd === totalSize - 1;

    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(totalLen),
      'Cache-Control': 'no-store',
      'X-Snuggle-SW': '1',
    };
    if (!sendFullOk) {
      headers['Content-Range'] = `bytes ${start}-${actualEnd}/${totalSize}`;
    }

    return new Response(body, {
      status: sendFullOk ? 200 : 206,
      statusText: sendFullOk ? 'OK' : 'Partial Content',
      headers,
    });
  } catch (err) {
    return new Response(err && err.message ? err.message : 'Stream interrupted', {
      status: 504,
      headers: { 'X-Snuggle-SW': '1' },
    });
  }
}
