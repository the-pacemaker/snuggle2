import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

import {
  CONFIG,
  PHASES,
  ERRORS,
  MODE_COPY,
  WAITING_COPY,
  BANNERS,
  PRESENCE_LABELS,
  getDataNote,
  getErrorCopy,
  getPhaseCopy,
  findBannedTerm,
  formatRuntime,
  formatClockTime,
} from '../movies/js/session/index.js';
import { crc32 } from '../movies/js/session/crc32.js';
import { packFrame, unpackFrame } from '../movies/js/session/transport.js';
import { HostFileServer } from '../movies/js/session/host-file-server.js';
import {
  ChunkStore,
  createMemoryStorageAdapter,
  cleanupOrphanSessions,
} from '../movies/js/session/chunk-store.js';
import { Prefetcher } from '../movies/js/session/prefetcher.js';
import { decodeSubtitleBytes, hasReadableCues, srtToWebVtt } from '../movies/js/session/subtitles.js';
import { tidyMovieTitle } from '../movies/js/session/preflight.js';
import { SyncGate } from '../movies/js/session/sync-gate.js';

const { WebSocket } = require('ws');
const { setupWebSocket, teardownWebSocket } = require('../server/sync.js');

test('No vibration API calls exist anywhere in movies/', () => {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|html|css)$/i.test(entry.name)) {
        const src = fs.readFileSync(full, 'utf8');
        assert.equal(/vibrate/i.test(src), false, `Found vibrate reference in ${full}`);
      }
    }
  };
  walk(path.join(ROOT, 'movies'));
});

test('UI boundary: stream-ui.js and room.js only import from ./session/index.js', () => {
  const uiFiles = [
    path.join(ROOT, 'movies/js/stream-ui.js'),
    path.join(ROOT, 'movies/js/room.js'),
  ];
  for (const f of uiFiles) {
    const src = fs.readFileSync(f, 'utf8');
    const imports = Array.from(src.matchAll(/from\s+['"]([^'"]+)['"]/g)).map((m) => m[1]);
    for (const imp of imports) {
      if (imp.includes('session/')) {
        assert.equal(imp, './session/index.js', `Disallowed session import ${imp} in ${f}`);
      }
    }
  }
});

test('Vocabulary check: zero banned technical terms appear in copy module or movies/index.html', () => {
  const sampleMovie = { title: 'Test Movie', durationSec: 5400, sizeBytes: 1_400_000_000 };
  const strings = [
    ...Object.values(MODE_COPY),
    ...Object.values(WAITING_COPY),
    ...Object.values(BANNERS),
    ...Object.values(PRESENCE_LABELS),
    getDataNote('host', sampleMovie),
    getDataNote('viewer', sampleMovie),
  ];

  for (const role of ['host', 'viewer']) {
    for (const code of Object.values(ERRORS)) {
      const c = getErrorCopy(code, role);
      strings.push(c.headline, c.support, c.actionLabel);
    }
    for (const phase of Object.values(PHASES)) {
      for (const holdCause of ['me', 'other']) {
        for (const countdown of [null, 3]) {
          const c = getPhaseCopy({ role, phase, movie: sampleMovie, holdCause }, { countdown, seekTargetSec: 3675 });
          strings.push(c.headline, c.support, c.primaryLabel, c.secondaryLabel);
        }
      }
    }
  }

  for (const s of strings) {
    if (!s) continue;
    const hit = findBannedTerm(s);
    assert.equal(hit, null, `Banned term "${hit}" found in copy string: "${s}"`);
  }

  const html = fs.readFileSync(path.join(ROOT, 'movies/index.html'), 'utf8')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  const hitHtml = findBannedTerm(html);
  assert.equal(hitHtml, null, `Banned term "${hitHtml}" found in movies/index.html visible text`);
});

test('CRC32 and binary frame pack/unpack round-trip', () => {
  const payload = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 255]);
  const sum = crc32(payload);
  assert.equal(typeof sum, 'number');
  assert.ok(sum > 0);

  const packet = packFrame({ id: 42, chunk: 7, frameIdx: 2, frameCount: 3, crc: sum, payload });
  const unpacked = unpackFrame(packet.buffer);
  assert.equal(unpacked.id, 42);
  assert.equal(unpacked.chunk, 7);
  assert.equal(unpacked.frameIdx, 2);
  assert.equal(unpacked.frameCount, 3);
  assert.equal(unpacked.crc, sum);
  assert.deepEqual(Array.from(unpacked.payload), Array.from(payload));
});

test('HostFileServer -> ChunkStore transfers multi-chunk file with urgent priority, SHA-256 match, and clean wipe', async () => {
  const totalBytes = 2 * CONFIG.CHUNK_BYTES + 12345;
  const sourceBytes = crypto.randomBytes(totalBytes);
  const expectedSha = crypto.createHash('sha256').update(sourceBytes).digest('hex');

  const mockFile = {
    size: totalBytes,
    slice(start, end) {
      const sub = sourceBytes.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
  };

  const storage = createMemoryStorageAdapter(64 * 1024 * 1024);
  const store = new ChunkStore({
    sessionId: 'sess_test_1',
    transferId: 99,
    sizeBytes: totalBytes,
    durationSec: 120,
    storage,
  });
  const initRes = await store.init();
  assert.equal(initRes.ok, true);

  const sentFrames = [];
  const servedOrder = [];
  const fakeTransport = {
    isOpen: () => true,
    async waitForBackpressure() { return true; },
    sendFrame(bytes) {
      const u = unpackFrame(bytes.buffer);
      sentFrames.push(u);
      if (u.frameIdx === 0) servedOrder.push(u.chunk);
      return true;
    },
  };

  const server = new HostFileServer({
    file: mockFile,
    transferId: 99,
    transport: fakeTransport,
  });

  // Start chunk 0, then while chunk 0 is mid-flight enqueue prefetch chunk 1 then urgent chunk 2.
  // Urgent chunk 2 must overtake queued prefetch chunk 1.
  server.handleMessage({ t: 'get', id: 99, chunk: 0, urgent: false });
  server.handleMessage({ t: 'get', id: 99, chunk: 1, urgent: false });
  server.handleMessage({ t: 'get', id: 99, chunk: 2, urgent: true });

  for (let i = 0; i < 40 && server.servedChunks < 3; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(server.servedChunks, 3);
  assert.deepEqual(servedOrder, [0, 2, 1], 'Urgent chunk 2 should overtake queued prefetch chunk 1');

  for (const frame of sentFrames) {
    await store.ingestFrame(frame);
  }
  assert.equal(store.presentCount, 3);

  const reassembled = Buffer.concat([
    Buffer.from(await store.readChunk(0)),
    Buffer.from(await store.readChunk(1)),
    Buffer.from(await store.readChunk(2)),
  ]);
  const actualSha = crypto.createHash('sha256').update(reassembled).digest('hex');
  assert.equal(actualSha, expectedSha);

  await store.wipe();
  const afterWipe = await storage.estimate();
  assert.equal(afterWipe.usage, 0);
});

test('HostFileServer aborts active non-urgent chunk on cancel, and Prefetcher.seekTo re-anchors on close cursor', async () => {
  const totalBytes = 6 * CONFIG.CHUNK_BYTES;
  const sourceBytes = crypto.randomBytes(totalBytes);
  const mockFile = {
    size: totalBytes,
    slice(start, end) {
      const sub = sourceBytes.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
  };

  let frameCountSent = 0;
  let releaseBackpressure = null;
  const fakeTransport = {
    isOpen: () => true,
    waitForBackpressure() {
      frameCountSent += 1;
      if (frameCountSent === 2) {
        return new Promise((res) => { releaseBackpressure = res; });
      }
      return Promise.resolve(true);
    },
    sendFrame() { return true; },
  };

  const server = new HostFileServer({
    file: mockFile,
    transferId: 88,
    transport: fakeTransport,
  });

  server.handleMessage({ t: 'get', id: 88, chunk: 0, urgent: false });
  server.handleMessage({ t: 'get', id: 88, chunk: 1, urgent: false });
  await new Promise((r) => setTimeout(r, 15));
  server.handleMessage({ t: 'cancel', id: 88 });
  if (releaseBackpressure) releaseBackpressure(true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(server.servedChunks, 0, 'Cancelled non-urgent chunk should abort before completing');

  const storage = createMemoryStorageAdapter(32 * 1024 * 1024);
  const store = new ChunkStore({
    sessionId: 'seek_test',
    transferId: 89,
    sizeBytes: totalBytes,
    durationSec: 60,
    storage,
  });
  await store.init();
  const ctlSent = [];
  const pf = new Prefetcher({
    transferId: 89,
    chunkStore: store,
    transport: { isOpen: () => true, sendCtl: (m) => { ctlSent.push(m); return true; } },
  });
  pf.start();
  ctlSent.length = 0;
  pf.seekTo(3 * CONFIG.CHUNK_BYTES);
  assert.equal(ctlSent[0].t, 'cancel');
  ctlSent.length = 0;
  // Even within 1 chunk of estimated position, seekTo triggers one exact reanchor on sw_cursor
  pf.onPlaybackCursor(4 * CONFIG.CHUNK_BYTES);
  assert.equal(ctlSent[0].t, 'cancel');
  pf.stop();
  await store.wipe();
});

test('ChunkStore detects checksum mismatch, enforces quota, and cleans up >24h orphans', async () => {
  const storage = createMemoryStorageAdapter(8 * 1024 * 1024);

  const root = await storage.getRootDir();
  const appDir = await root.getDirectoryHandle(CONFIG.OPFS_ROOT_DIR, { create: true });
  const oldDir = await appDir.getDirectoryHandle('old_sess', { create: true });
  const oldMeta = await oldDir.getFileHandle('meta.json', { create: true });
  const ow = await oldMeta.createWritable();
  await ow.write(JSON.stringify({ id: 'old_sess', updatedAt: Date.now() - CONFIG.ORPHAN_MAX_AGE_MS - 10000 }));
  await ow.close();

  const freshDir = await appDir.getDirectoryHandle('fresh_sess', { create: true });
  const freshMeta = await freshDir.getFileHandle('meta.json', { create: true });
  const fw = await freshMeta.createWritable();
  await fw.write(JSON.stringify({ id: 'fresh_sess', updatedAt: Date.now() }));
  await fw.close();

  const removed = await cleanupOrphanSessions(storage);
  assert.equal(removed, 1);

  const bigStore = new ChunkStore({
    sessionId: 'too_big',
    transferId: 1,
    sizeBytes: 2_000_000_000,
    durationSec: 100,
    storage,
  });
  const res = await bigStore.init();
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'storage_full');

  const smallStore = new ChunkStore({
    sessionId: 'crc_test',
    transferId: 7,
    sizeBytes: 100,
    durationSec: 10,
    storage,
  });
  await smallStore.init();
  let badReason = null;
  smallStore.onChecksumError = (_c, reason) => { badReason = reason; };
  await smallStore.ingestFrame({
    id: 7,
    chunk: 0,
    frameIdx: 0,
    frameCount: 1,
    crc: 0xdeadbeef,
    payload: new Uint8Array(100),
  });
  assert.equal(badReason, 'crc_mismatch');
  await smallStore.wipe();
});

test('Prefetcher prioritizes head/tail, drops to quiet concurrency at 60s, and cancels on jump', async () => {
  const storage = createMemoryStorageAdapter(100 * 1024 * 1024);
  const totalChunks = 20;
  const sizeBytes = totalChunks * CONFIG.CHUNK_BYTES;
  const store = new ChunkStore({
    sessionId: 'pf_test',
    transferId: 55,
    sizeBytes,
    durationSec: totalChunks * 15,
    storage,
  });
  await store.init();

  const sentCtl = [];
  const transport = {
    isOpen: () => true,
    sendCtl(m) { sentCtl.push(m); return true; },
  };

  let fatal = null;
  const prefetcher = new Prefetcher({
    transferId: 55,
    chunkStore: store,
    transport,
    onFatalError: (e) => { fatal = e; },
  });

  prefetcher.start();
  const urgentChunks = sentCtl.filter((m) => m.t === 'get' && m.urgent).map((m) => m.chunk);
  assert.deepEqual(urgentChunks.slice(0, 4), [0, 1, 18, 19]);

  for (let c = 0; c < 5; c++) {
    await store.writeChunk(c, new Uint8Array(CONFIG.CHUNK_BYTES));
    prefetcher.onChunkStored(c);
  }
  assert.ok(prefetcher.readyAheadSec() >= CONFIG.QUIET_AFTER_SEC);

  sentCtl.length = 0;
  // Tail probe within 2 MiB of EOF (e.g. MP4 moov atom) must not cancel head buffering
  prefetcher.onPlaybackCursor(16 * CONFIG.CHUNK_BYTES);
  assert.equal(sentCtl.some((m) => m.t === 'cancel'), false, 'Tail probe must not cancel head prefetch');

  sentCtl.length = 0;
  prefetcher.onPlaybackCursor(10 * CONFIG.CHUNK_BYTES);
  assert.equal(sentCtl[0].t, 'cancel');
  assert.ok(sentCtl.some((m) => m.t === 'get' && m.chunk === 10));

  prefetcher.onChecksumError(10);
  assert.equal(fatal, null);
  prefetcher.onChecksumError(10);
  assert.equal(fatal, null);
  prefetcher.onChecksumError(10);
  assert.equal(fatal, null);
  prefetcher.onChecksumError(10);
  assert.equal(fatal, ERRORS.CONNECTION_LOST);

  prefetcher.stop();
  await store.wipe();
});

test('ChunkStore rejects incomplete 0-byte OPFS chunks and assembles complete fallback Blob', async () => {
  const storage = createMemoryStorageAdapter(10 * 1024 * 1024);
  const store = new ChunkStore({
    sessionId: 'blob_fb_test',
    transferId: 77,
    sizeBytes: CONFIG.CHUNK_BYTES + 123,
    durationSec: 20,
    storage,
  });
  await store.init();

  // Simulate open createWritable() 0-byte file in OPFS before flush
  const zeroFh = await store.chunksDir.getFileHandle('0', { create: true });
  const w = await zeroFh.createWritable();
  await w.close();
  store.presence[0] = 1;
  assert.equal(await store.readChunk(0), null, '0-byte chunk must be rejected as incomplete');

  const c0 = new Uint8Array(CONFIG.CHUNK_BYTES).fill(7);
  const c1 = new Uint8Array(123).fill(9);
  await store.writeChunk(0, c0);
  await store.writeChunk(1, c1);

  const blob = await store.assemblePlayableBlob('video/mp4');
  assert.ok(blob);
  assert.equal(blob.type, 'video/mp4');
  assert.equal(blob.size, CONFIG.CHUNK_BYTES + 123);
  await store.wipe();
});

test('Subtitles decode UTF-8, BOM, UTF-16LE, Windows-1252 and convert SRT to WebVTT', () => {
  const srtUtf8 = '\uFEFF1\r\n00:00:01,000 --> 00:00:03,500\r\nHello world\r\n';
  const decUtf8 = decodeSubtitleBytes(new TextEncoder().encode(srtUtf8));
  assert.equal(hasReadableCues(decUtf8), true);
  const vtt = srtToWebVtt(decUtf8);
  assert.ok(vtt.startsWith('WEBVTT\n\n'));
  assert.ok(vtt.includes('00:00:01.000 --> 00:00:03.500'));

  const w1252 = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nCaf\xe9\n', 'latin1');
  const decWin = decodeSubtitleBytes(new Uint8Array(w1252));
  assert.ok(decWin.includes('Café'));

  assert.equal(hasReadableCues('not a subtitle file at all'), false);
});

test('Preflight tidyMovieTitle & time formatting helpers', () => {
  assert.equal(tidyMovieTitle('The.Grand.Hotel.2024.1080p.WEB-DL.x264.mp4'), 'The Grand Hotel 2024');
  assert.equal(tidyMovieTitle('Spirited_Away_(2001)_BluRay.mp4'), 'Spirited Away (2001)');
  assert.equal(formatRuntime(6420), '1h 47m');
  assert.equal(formatClockTime(4350), '1:12:30');
});

test('SyncGate coordinates preparing->ready, 300ms stall debounce, hold/release, slow note, and jump', () => {
  const sent = [];
  const phases = [];
  let slowCount = 0;

  const gate = new SyncGate({
    role: 'host',
    sendSync: (m) => sent.push(m),
    onPhaseChange: (p, cause) => phases.push({ p, cause }),
    onSlowConnection: () => { slowCount += 1; },
  });

  gate.setPhase(PHASES.PREPARING);
  gate.updateLocalState({ durationSec: 300, readyAheadSec: 300, videoReady: true });
  gate.handleMessage({ type: 'mv_heartbeat', phase: PHASES.PREPARING, positionSec: 0, readyAheadSec: 16, waiting: false, videoReady: true });
  assert.equal(gate.phase, PHASES.READY);

  gate.setPhase(PHASES.PLAYING);
  gate.suppressWaitUntil = Date.now() + 500;
  gate.onLocalVideoWaiting();
  assert.equal(gate.phase, PHASES.PLAYING, 'Waiting inside 300ms debounce must be ignored');

  gate.suppressWaitUntil = 0;
  gate.onLocalVideoWaiting();
  assert.equal(gate.phase, PHASES.HOLDING);
  assert.equal(gate.holdCause, 'me');

  gate.updateLocalState({ waiting: false, readyAheadSec: 30 });
  gate.handleMessage({ type: 'mv_heartbeat', phase: PHASES.HOLDING, positionSec: 10, readyAheadSec: 25, waiting: false, videoReady: true });
  assert.ok(sent.some((m) => m.type === 'mv_release'));

  gate.setPhase(PHASES.PLAYING);
  gate.onLocalVideoWaiting();
  gate.setPhase(PHASES.PLAYING);
  gate.onLocalVideoWaiting();
  assert.equal(slowCount, 1);

  gate.requestSeek(180, false);
  assert.equal(gate.phase, PHASES.SEEKING);
  assert.ok(sent.some((m) => m.type === 'mv_seek' && m.buffering === true));

  // Verify mv_seek_ready immediately releases host from SEEKING silently (no countdown)
  sent.length = 0;
  gate.updateLocalState({ readyAheadSec: 10, videoReady: true });
  gate.handleMessage({ type: 'mv_seek_ready', readyAheadSec: 10 });
  assert.ok(sent.some((m) => m.type === 'mv_release' && m.silent === true));

  // Verify seeking back into buffered video while HOLDING clears localWaiting and releases
  gate.setPhase(PHASES.PLAYING);
  gate.updateLocalState({ positionSec: 60, readyAheadSec: 0, waiting: false, videoReady: true });
  gate.onLocalVideoWaiting();
  assert.equal(gate.phase, PHASES.HOLDING);
  assert.equal(gate.localWaiting, true);
  sent.length = 0;
  gate.updateLocalState({ readyAheadSec: 20 });
  gate.handleMessage({ type: 'mv_heartbeat', phase: PHASES.HOLDING, positionSec: 60, readyAheadSec: 20, waiting: false, videoReady: true });
  gate.requestSeek(50, true);
  assert.equal(gate.localWaiting, false);
  assert.ok(sent.some((m) => m.type === 'mv_seek' && m.positionSec === 50 && m.buffering === false));
  assert.ok(sent.some((m) => m.type === 'mv_release'));

  gate.stop();
});

test('Prefetcher recovers lost/stalled chunks, avoids thrashing VBR cursor, and keeps 30s+ watched buffer', async () => {
  const storage = createMemoryStorageAdapter(100 * 1024 * 1024);
  const totalChunks = 40;
  const sizeBytes = totalChunks * CONFIG.CHUNK_BYTES;
  // 5s per chunk -> 200s movie
  const store = new ChunkStore({
    sessionId: 'stall_vbr_test',
    transferId: 66,
    sizeBytes,
    durationSec: totalChunks * 5,
    storage,
  });
  await store.init();

  const sentCtl = [];
  const transport = {
    isOpen: () => true,
    sendCtl(m) { sentCtl.push(m); return true; },
  };

  const prefetcher = new Prefetcher({
    transferId: 66,
    chunkStore: store,
    transport,
  });
  prefetcher.start();

  // Simulate chunks 0, 1, 2, 4 arriving while chunk 3 was lost
  for (const c of [0, 1, 2, 4]) {
    await store.writeChunk(c, new Uint8Array(CONFIG.CHUNK_BYTES));
    prefetcher.onChunkStored(c);
  }
  prefetcher.requestChunk(3, false);
  const info3 = prefetcher.inFlight.get(3);
  assert.ok(info3);
  // Active chunk receiving frames is NOT retried prematurely
  prefetcher.onChunkActivity(3);
  assert.deepEqual(prefetcher._checkStalls(Date.now()), []);

  // Once idle beyond CHUNK_STALL_GAP_MS with chunk 4 present ahead, chunk 3 is retried urgently
  sentCtl.length = 0;
  const retried = prefetcher._checkStalls(info3.lastActivityAt + CONFIG.CHUNK_STALL_GAP_MS + 100);
  assert.deepEqual(retried, [3]);
  assert.equal(sentCtl.some((m) => m.t === 'get' && m.chunk === 3 && m.urgent === true), true);

  // Stale urgent chunk requested via requestUrgent(3) is re-requested when idle >= 1500ms
  sentCtl.length = 0;
  prefetcher.inFlight.get(3).lastActivityAt = Date.now() - 2000;
  prefetcher.requestUrgent(3);
  assert.equal(sentCtl.some((m) => m.t === 'get' && m.chunk === 3 && m.urgent === true), true);

  // VBR cursor landmark: actual byte cursor is 5 chunks ahead of linear t * avgBytesPerSec.
  // updateVideoTime must NOT overwrite cursorByte back and cause cancel thrashing.
  await store.writeChunk(3, new Uint8Array(CONFIG.CHUNK_BYTES));
  prefetcher.onChunkStored(3);
  prefetcher.playheadTimeSec = 20; // linear = chunk 4
  prefetcher.onPlaybackCursor(10 * CONFIG.CHUNK_BYTES); // actual VBR offset = chunk 10
  sentCtl.length = 0;
  prefetcher.updateVideoTime(21);
  assert.ok(prefetcher.cursorByte >= 10 * CONFIG.CHUNK_BYTES, 'cursorByte must stay anchored to sw_cursor');
  prefetcher.onPlaybackCursor(11 * CONFIG.CHUNK_BYTES);
  assert.equal(sentCtl.some((m) => m.t === 'cancel'), false, 'VBR advance must not thrash cancel/reanchor');

  // Watched rewind buffer retention: at playhead chunk 15 (75s), KEEP_BEHIND_SEC (>=30s) retains recent watched chunks
  for (let c = 5; c <= 16; c++) {
    await store.writeChunk(c, new Uint8Array(CONFIG.CHUNK_BYTES));
    prefetcher.onChunkStored(c);
  }
  prefetcher.playheadByte = 15 * CONFIG.CHUNK_BYTES;
  await store.evictBehind(prefetcher.playheadByte);
  // 45s behind chunk 15 (5s/chunk) = 9 chunks -> chunks 6..15 must remain present (>30s rewind!)
  for (let c = 9; c <= 15; c++) {
    assert.equal(store.has(c), true, `Chunk ${c} within 30s rewind window must remain stored`);
  }
  assert.equal(store.has(0), true, 'Header chunk 0 must remain');
  assert.equal(store.has(1), true, 'Header chunk 1 must remain');

  prefetcher.stop();
  await store.wipe();
});

test('HostFileServer re-queues chunk when sendFrame fails or aborted chunk is re-requested', async () => {
  const totalBytes = 2 * CONFIG.CHUNK_BYTES;
  const sourceBytes = crypto.randomBytes(totalBytes);
  const mockFile = {
    size: totalBytes,
    slice(start, end) {
      const sub = sourceBytes.subarray(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
  };

  let failSend = true;
  let open = true;
  let framesOk = 0;
  const fakeTransport = {
    isOpen: () => open,
    waitForBackpressure: async () => true,
    sendFrame() {
      if (failSend) {
        open = false;
        return false;
      }
      framesOk += 1;
      return true;
    },
  };

  const server = new HostFileServer({
    file: mockFile,
    transferId: 101,
    transport: fakeTransport,
  });

  server.handleMessage({ t: 'get', id: 101, chunk: 0, urgent: true });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(server.servedChunks, 0, 'Failed sendFrame must not mark chunk served');
  assert.equal(server.urgentQueue.includes(0), true, 'Failed chunk must stay queued for resume');

  failSend = false;
  open = true;
  server.resume();
  for (let i = 0; i < 30 && server.servedChunks < 1; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(server.servedChunks, 1);
  assert.ok(framesOk > 0);

  // If an active chunk is marked activeAbort while pumping, enqueue must re-queue it rather than ignoring it
  server.activeChunk = 1;
  server.activeAbort = true;
  server.pumping = true;
  server.enqueue(1, false);
  assert.equal(server.prefetchQueue.includes(1), true);
  server.pumping = false;
  server.activeChunk = -1;
  server.activeAbort = false;
  server.resume();
  for (let i = 0; i < 30 && server.servedChunks < 2; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(server.servedChunks, 2);
  server.stop();
});

test('Server sync relays mv_* messages, replays mv_offer_snapshot to late joiners, and clears on host leave', async () => {
  const srv = http.createServer();
  setupWebSocket(srv);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const url = `ws://127.0.0.1:${port}`;

  const connectClient = () => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const msgs = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });

  const waitForMsg = (msgs, pred, timeoutMs = 2000) => new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const found = msgs.find(pred);
      if (found) return resolve(found);
      if (Date.now() - start > timeoutMs) return reject(new Error('Timeout waiting for WS message'));
      setTimeout(tick, 15);
    };
    tick();
  });

  const host = await connectClient();
  host.ws.send(JSON.stringify({ type: 'create_room', sessionId: 'usr_host', from: 'usr_host' }));
  const created = await waitForMsg(host.msgs, (m) => m.type === 'room_created');
  const code = created.code;

  host.ws.send(JSON.stringify({
    type: 'mv_offer',
    sessionId: 'usr_host',
    from: 'usr_host',
    movie: { title: 'Test Film', durationSec: 120, sizeBytes: 100000000 },
  }));
  await new Promise((r) => setTimeout(r, 50));

  const viewer = await connectClient();
  viewer.ws.send(JSON.stringify({ type: 'join_room', code, sessionId: 'usr_viewer', from: 'usr_viewer' }));
  const snap = await waitForMsg(viewer.msgs, (m) => m.type === 'mv_offer_snapshot');
  assert.equal(snap.offer.movie.title, 'Test Film');

  viewer.ws.send(JSON.stringify({ type: 'mv_signal', sessionId: 'usr_viewer', from: 'usr_viewer', signal: { kind: 'ice', candidate: 'c1' } }));
  const sig = await waitForMsg(host.msgs, (m) => m.type === 'mv_signal');
  assert.equal(sig.signal.candidate, 'c1');

  host.ws.send(JSON.stringify({ type: 'leave_room', sessionId: 'usr_host', from: 'usr_host' }));
  await new Promise((r) => setTimeout(r, 50));

  const viewer2 = await connectClient();
  viewer2.ws.send(JSON.stringify({ type: 'join_room', code, sessionId: 'usr_viewer2', from: 'usr_viewer2' }));
  await waitForMsg(viewer2.msgs, (m) => m.type === 'room_joined');
  assert.equal(viewer2.msgs.some((m) => m.type === 'mv_offer_snapshot'), false);

  viewer.ws.send(JSON.stringify({ type: 'leave_room', sessionId: 'usr_viewer', from: 'usr_viewer' }));
  viewer2.ws.send(JSON.stringify({ type: 'leave_room', sessionId: 'usr_viewer2', from: 'usr_viewer2' }));
  await new Promise((r) => setTimeout(r, 40));

  host.ws.close();
  viewer.ws.close();
  viewer2.ws.close();
  teardownWebSocket();
  await new Promise((r) => srv.close(r));
});
