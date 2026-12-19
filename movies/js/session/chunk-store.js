/* =============================================
   SNUGGLE — Viewer Chunk Store (OPFS)
   Stores incoming 1 MiB chunks in OPFS one file per chunk,
   verifies CRC32 integrity, rebuilds presence map on reload,
   evicts old chunks behind playhead, and cleans up orphans (>24h).
   ============================================= */

import { CONFIG } from './config.js';
import { crc32 } from './crc32.js';

export function createOpfsStorageAdapter() {
  return {
    async estimate() {
      if (navigator.storage && typeof navigator.storage.estimate === 'function') {
        return navigator.storage.estimate();
      }
      return { quota: Number.MAX_SAFE_INTEGER, usage: 0 };
    },
    async getRootDir() {
      return navigator.storage.getDirectory();
    },
  };
}

export function createMemoryStorageAdapter(quotaBytes = 256 * 1024 * 1024) {
  const tree = new Map();
  let usedBytes = 0;

  function makeDir(map) {
    return {
      async getDirectoryHandle(name, opts) {
        let entry = map.get(name);
        if (!entry) {
          if (opts && opts.create) {
            entry = { kind: 'directory', children: new Map() };
            map.set(name, entry);
          } else {
            throw new Error(`Directory not found: ${name}`);
          }
        }
        return makeDir(entry.children);
      },
      async getFileHandle(name, opts) {
        let entry = map.get(name);
        if (!entry) {
          if (opts && opts.create) {
            entry = { kind: 'file', data: new Uint8Array(0) };
            map.set(name, entry);
          } else {
            throw new Error(`File not found: ${name}`);
          }
        }
        return {
          async getFile() {
            const bytes = entry.data;
            return {
              size: bytes.byteLength,
              async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); },
              async text() { return new TextDecoder().decode(bytes); },
              slice(s, e) {
                const sub = bytes.slice(s, e);
                return {
                  async arrayBuffer() { return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength); },
                };
              },
            };
          },
          async createWritable() {
            const chunks = [];
            return {
              async write(data) {
                const b = typeof data === 'string'
                  ? new TextEncoder().encode(data)
                  : data instanceof Uint8Array
                    ? new Uint8Array(data)
                    : new Uint8Array(data);
                chunks.push(b);
              },
              async close() {
                const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
                if (usedBytes - entry.data.byteLength + total > quotaBytes) {
                  const err = new Error('Quota exceeded');
                  err.name = 'QuotaExceededError';
                  throw err;
                }
                const merged = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
                usedBytes = usedBytes - entry.data.byteLength + total;
                entry.data = merged;
              },
            };
          },
        };
      },
      async removeEntry(name) {
        const entry = map.get(name);
        if (!entry) return;
        const subtractTree = (node) => {
          if (node.kind === 'file') usedBytes -= node.data.byteLength;
          else if (node.kind === 'directory') {
            for (const [, child] of node.children) subtractTree(child);
          }
        };
        subtractTree(entry);
        map.delete(name);
      },
      async *entries() {
        for (const [k, v] of map.entries()) {
          yield [k, v];
        }
      },
    };
  }

  return {
    async estimate() {
      return { quota: quotaBytes, usage: usedBytes };
    },
    async getRootDir() {
      return makeDir(tree);
    },
  };
}

export async function cleanupOrphanSessions(storage = createOpfsStorageAdapter(), now = Date.now()) {
  try {
    const root = await storage.getRootDir();
    let appDir;
    try {
      appDir = await root.getDirectoryHandle(CONFIG.OPFS_ROOT_DIR);
    } catch (_) {
      return 0;
    }

    let removed = 0;
    const toDelete = [];
    for await (const [name, handle] of appDir.entries()) {
      if (handle && handle.kind === 'file') continue;
      let stale = true;
      try {
        const sDir = await appDir.getDirectoryHandle(name);
        const mf = await sDir.getFileHandle('meta.json');
        const meta = JSON.parse(await (await mf.getFile()).text());
        const age = now - (meta.updatedAt || meta.createdAt || 0);
        stale = age > CONFIG.ORPHAN_MAX_AGE_MS;
      } catch (_) {
        stale = true;
      }
      if (stale) toDelete.push(name);
    }

    for (const name of toDelete) {
      try {
        await appDir.removeEntry(name, { recursive: true });
        removed += 1;
      } catch (_) {}
    }
    return removed;
  } catch (_) {
    return 0;
  }
}

export class ChunkStore {
  constructor({ sessionId, transferId, sizeBytes, durationSec, mime = 'video/mp4', chunkBytes = CONFIG.CHUNK_BYTES, storage = createOpfsStorageAdapter() }) {
    this.sessionId = sessionId;
    this.transferId = transferId >>> 0;
    this.sizeBytes = sizeBytes;
    this.durationSec = durationSec;
    this.mime = mime;
    this.chunkBytes = chunkBytes;
    this.storage = storage;

    this.totalChunks = Math.ceil(sizeBytes / chunkBytes);
    this.presence = new Uint8Array(this.totalChunks);
    this.presentCount = 0;

    this.avgBytesPerSec = durationSec > 0 ? (sizeBytes / durationSec) : (500 * 1024);
    this.effectiveTargetSec = CONFIG.BUFFER_TARGET_SEC;

    this.appDir = null;
    this.sessionDir = null;
    this.chunksDir = null;
    this.assemblies = new Map(); // chunk -> { buf, receivedFrames, frameCount, expectedCrc, receivedBytes }
    this.pinnedChunks = new Map(); // head/tail chunks kept pinned in RAM for instant probes
    this.hotChunks = new Map();  // chunk -> Uint8Array (bounded RAM fast-path)
    this._pendingWrites = new Set();
    this.waiters = new Map();    // chunk -> Set<{ resolve, reject }>
    this.closed = false;

    this.onChunkStored = null;
    this.onChunkActivity = null;
    this.onChecksumError = null;
    this.onQuotaError = null;
  }

  expectedChunkSize(chunk) {
    if (chunk < 0 || chunk >= this.totalChunks) return 0;
    if (chunk === this.totalChunks - 1) {
      const rem = this.sizeBytes % this.chunkBytes;
      return rem === 0 ? this.chunkBytes : rem;
    }
    return this.chunkBytes;
  }

  async init() {
    const est = await this.storage.estimate();
    const available = Math.max(0, (est.quota || 0) - (est.usage || 0));
    const minNeededBytes = Math.min(this.sizeBytes, Math.ceil(CONFIG.START_AT_SEC * this.avgBytesPerSec) + (4 * this.chunkBytes));
    if (available > 0 && available < minNeededBytes) {
      return { ok: false, reason: 'storage_full' };
    }

    const desiredTargetBytes = Math.ceil(CONFIG.BUFFER_TARGET_SEC * this.avgBytesPerSec);
    if (available > 0 && available < desiredTargetBytes + (4 * this.chunkBytes)) {
      const usableSec = Math.floor(Math.max(0, available - (4 * this.chunkBytes)) / this.avgBytesPerSec);
      this.effectiveTargetSec = Math.max(CONFIG.RESUME_AT_SEC, usableSec);
    }

    const root = await this.storage.getRootDir();
    this.appDir = await root.getDirectoryHandle(CONFIG.OPFS_ROOT_DIR, { create: true });
    this.sessionDir = await this.appDir.getDirectoryHandle(this.sessionId, { create: true });
    this.chunksDir = await this.sessionDir.getDirectoryHandle('chunks', { create: true });

    await this.writeMeta();

    // Rebuild presence map from OPFS directory listing (supports reload recovery)
    for await (const [name] of this.chunksDir.entries()) {
      const idx = Number(name);
      if (Number.isInteger(idx) && idx >= 0 && idx < this.totalChunks) {
        try {
          const fh = await this.chunksDir.getFileHandle(name);
          const f = await fh.getFile();
          if (f.size === this.expectedChunkSize(idx)) {
            if (!this.presence[idx]) {
              this.presence[idx] = 1;
              this.presentCount += 1;
            }
          } else {
            await this.chunksDir.removeEntry(name);
          }
        } catch (_) {}
      }
    }

    return { ok: true, effectiveTargetSec: this.effectiveTargetSec };
  }

  async writeMeta() {
    if (!this.sessionDir || this.closed) return;
    const meta = {
      id: this.sessionId,
      transferId: this.transferId,
      size: this.sizeBytes,
      durationSec: this.durationSec,
      mime: this.mime,
      chunkBytes: this.chunkBytes,
      createdAt: this.createdAt || (this.createdAt = Date.now()),
      updatedAt: Date.now(),
    };
    const fh = await this.sessionDir.getFileHandle('meta.json', { create: true });
    const w = await fh.createWritable();
    await w.write(JSON.stringify(meta));
    await w.close();
  }

  has(chunk) {
    return chunk >= 0 && chunk < this.totalChunks && this.presence[chunk] === 1;
  }

  getContiguousChunksFrom(startChunk) {
    let count = 0;
    for (let c = Math.max(0, startChunk); c < this.totalChunks; c++) {
      if (!this.presence[c]) break;
      count += 1;
    }
    return count;
  }

  readyAheadBytes(cursorByte) {
    if (cursorByte < 0) cursorByte = 0;
    if (cursorByte >= this.sizeBytes) return 0;
    const startChunk = Math.floor(cursorByte / this.chunkBytes);
    if (!this.presence[startChunk]) return 0;

    let bytes = ((startChunk + 1) * this.chunkBytes) - cursorByte;
    bytes = Math.min(bytes, Math.max(0, this.sizeBytes - cursorByte));

    for (let c = startChunk + 1; c < this.totalChunks; c++) {
      if (!this.presence[c]) break;
      bytes += this.expectedChunkSize(c);
    }
    return Math.min(bytes, this.sizeBytes - cursorByte);
  }

  readyAheadSec(cursorByte) {
    if (this.avgBytesPerSec <= 0) return 0;
    const aheadBytes = this.readyAheadBytes(cursorByte);
    // If the rest of the movie to the end is completely stored, return remaining duration
    const remainingBytes = Math.max(0, this.sizeBytes - cursorByte);
    if (aheadBytes >= remainingBytes && remainingBytes > 0) {
      return Math.max(aheadBytes / this.avgBytesPerSec, CONFIG.BUFFER_TARGET_SEC);
    }
    return aheadBytes / this.avgBytesPerSec;
  }

  async ingestFrame(frame) {
    if (this.closed) return;
    if ((frame.id >>> 0) !== this.transferId) return;
    const { chunk, frameIdx, frameCount, crc, payload } = frame;
    if (chunk < 0 || chunk >= this.totalChunks) return;
    if (this.has(chunk)) return;

    const expectedLen = this.expectedChunkSize(chunk);
    let asm = this.assemblies.get(chunk);
    if (!asm || asm.frameCount !== frameCount) {
      asm = {
        buf: new Uint8Array(expectedLen),
        receivedFrames: new Set(),
        frameCount,
        expectedCrc: 0,
        receivedBytes: 0,
      };
      this.assemblies.set(chunk, asm);
    }

    if (asm.receivedFrames.has(frameIdx)) return;

    const offset = frameIdx * CONFIG.FRAME_BYTES;
    if (offset + payload.byteLength > expectedLen) {
      this.assemblies.delete(chunk);
      if (this.onChecksumError) this.onChecksumError(chunk, 'length_overflow');
      return;
    }

    asm.buf.set(payload, offset);
    asm.receivedFrames.add(frameIdx);
    asm.receivedBytes += payload.byteLength;
    if (frameIdx === frameCount - 1) {
      asm.expectedCrc = crc >>> 0;
    }

    if (asm.receivedFrames.size < frameCount) {
      if (this.onChunkActivity) this.onChunkActivity(chunk);
      return;
    }

    // Complete chunk assembled: drop in-memory assembly immediately after verifying
    this.assemblies.delete(chunk);

    if (asm.receivedBytes !== expectedLen) {
      if (this.onChecksumError) this.onChecksumError(chunk, 'length_mismatch');
      return;
    }

    const actualCrc = crc32(asm.buf);
    if (actualCrc !== asm.expectedCrc) {
      if (this.onChecksumError) this.onChecksumError(chunk, 'crc_mismatch');
      return;
    }

    // Wake Service Worker & Prefetcher immediately from RAM; persist to OPFS in background
    this._markChunkReady(chunk, asm.buf);
    const writePromise = this._persistChunkToOpfs(chunk, asm.buf)
      .catch((err) => {
        if (this.closed) return;
        if (err && err.name === 'QuotaExceededError') {
          if (this.onQuotaError) this.onQuotaError(err);
        } else if (this.onChecksumError) {
          this.onChecksumError(chunk, 'write_failed');
        }
      })
      .finally(() => {
        this._pendingWrites.delete(writePromise);
      });
    this._pendingWrites.add(writePromise);
  }

  dropAssembly(chunk) {
    this.assemblies.delete(chunk);
  }

  _cacheHotChunk(chunk, bytes) {
    if (chunk < 4 || chunk >= Math.max(0, this.totalChunks - 4)) {
      this.pinnedChunks.set(chunk, bytes);
      return;
    }
    if (this.hotChunks.has(chunk)) this.hotChunks.delete(chunk);
    this.hotChunks.set(chunk, bytes);
    while (this.hotChunks.size > 32) {
      const oldest = this.hotChunks.keys().next().value;
      this.hotChunks.delete(oldest);
    }
  }

  getCachedChunkEntries() {
    const out = [];
    for (const [chunk, bytes] of this.pinnedChunks.entries()) {
      out.push({ chunk, bytes });
    }
    for (const [chunk, bytes] of this.hotChunks.entries()) {
      if (!this.pinnedChunks.has(chunk)) out.push({ chunk, bytes });
    }
    return out;
  }

  _markChunkReady(chunk, bytes) {
    if (this.closed) return;
    this._cacheHotChunk(chunk, bytes);
    if (!this.presence[chunk]) {
      this.presence[chunk] = 1;
      this.presentCount += 1;
    }
    this._wakeWaiters(chunk);
    if (this.onChunkStored) this.onChunkStored(chunk, bytes);
  }

  async _persistChunkToOpfs(chunk, bytes) {
    if (this.closed || !this.chunksDir) return;
    const fh = await this.chunksDir.getFileHandle(String(chunk), { create: true });
    const w = await fh.createWritable();
    await w.write(bytes);
    await w.close();
  }

  async writeChunk(chunk, bytes) {
    if (this.closed || !this.chunksDir) return;
    await this._persistChunkToOpfs(chunk, bytes);
    this._markChunkReady(chunk, bytes);
  }

  async readChunk(chunk) {
    if (!this.has(chunk)) return null;
    const pinned = this.pinnedChunks.get(chunk);
    if (pinned) return pinned;
    const cached = this.hotChunks.get(chunk);
    if (cached) return cached;
    if (!this.chunksDir) return null;
    try {
      const fh = await this.chunksDir.getFileHandle(String(chunk));
      const file = await fh.getFile();
      const exp = this.expectedChunkSize(chunk);
      if (!file || (exp > 0 && file.size !== exp)) return null;
      return new Uint8Array(await file.arrayBuffer());
    } catch (_) {
      return null;
    }
  }

  waitForChunk(chunk, timeoutMs = 25000) {
    if (this.has(chunk)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let set = this.waiters.get(chunk);
      if (!set) {
        set = new Set();
        this.waiters.set(chunk, set);
      }
      const entry = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      const timer = setTimeout(() => {
        set.delete(entry);
        if (set.size === 0) this.waiters.delete(chunk);
        reject(new Error(`Timed out waiting for chunk ${chunk}`));
      }, timeoutMs);
      set.add(entry);
    });
  }

  _wakeWaiters(chunk) {
    const set = this.waiters.get(chunk);
    if (!set) return;
    this.waiters.delete(chunk);
    for (const w of set) w.resolve();
  }

  async evictBehind(cursorByte) {
    if (this.closed || !this.chunksDir) return 0;
    const keepBehindBytes = CONFIG.KEEP_BEHIND_SEC * this.avgBytesPerSec;
    const safeCutoffByte = Math.max(0, cursorByte - keepBehindBytes);
    const evictBeforeChunk = Math.floor(safeCutoffByte / this.chunkBytes);
    // Keep chunks 0 & 1 and tail chunks so container header / seek index stay intact
    let evicted = 0;
    const maxEvict = Math.max(2, Math.min(evictBeforeChunk, this.totalChunks - 2));
    for (let c = 2; c < maxEvict; c++) {
      this.hotChunks.delete(c);
      if (this.presence[c]) {
        this.presence[c] = 0;
        this.presentCount = Math.max(0, this.presentCount - 1);
        try {
          await this.chunksDir.removeEntry(String(c));
          evicted += 1;
        } catch (_) {}
      }
    }
    return evicted;
  }

  async assemblePlayableBlob(mime = 'video/mp4') {
    if (this.closed) return null;
    if (this._pendingWrites.size > 0) {
      await Promise.allSettled(Array.from(this._pendingWrites));
    }
    const parts = [];
    for (let c = 0; c < this.totalChunks; c++) {
      if (!this.has(c)) return null;
      const exp = this.expectedChunkSize(c);
      let part = null;
      if (this.chunksDir) {
        try {
          const fh = await this.chunksDir.getFileHandle(String(c));
          const file = await fh.getFile();
          if (file && file.size === exp) {
            part = (typeof Blob !== 'undefined' && file instanceof Blob)
              ? file
              : await file.arrayBuffer();
          }
        } catch (_) {}
      }
      if (!part) {
        part = this.pinnedChunks.get(c) || this.hotChunks.get(c) || null;
      }
      if (!part) return null;
      parts.push(part);
    }
    return new Blob(parts, { type: mime || 'video/mp4' });
  }

  async wipe() {
    this.closed = true;
    this.assemblies.clear();
    this.pinnedChunks.clear();
    this.hotChunks.clear();
    for (const [, set] of this.waiters) {
      for (const w of set) w.reject(new Error('Store wiped'));
    }
    this.waiters.clear();
    this.presence.fill(0);
    this.presentCount = 0;

    if (this._pendingWrites.size > 0) {
      await Promise.allSettled(Array.from(this._pendingWrites));
      this._pendingWrites.clear();
    }

    if (this.appDir && this.sessionId) {
      try {
        await this.appDir.removeEntry(this.sessionId, { recursive: true });
      } catch (_) {}
    }
  }
}
