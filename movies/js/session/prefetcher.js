/* =============================================
   SNUGGLE — Viewer Prefetcher
   Tracks cursor, fetches header & tail urgently on start,
   keeps target buffered ahead, drops to quiet concurrency
   once 60s are ready, and re-anchors on jumps.
   ============================================= */

import { CONFIG, ERRORS } from './config.js';

export class Prefetcher {
  constructor({ transferId, chunkStore, transport, onProgress, onFatalError }) {
    this.transferId = transferId >>> 0;
    this.store = chunkStore;
    this.transport = transport;
    this.onProgress = onProgress;
    this.onFatalError = onFatalError;

    this.cursorByte = 0;
    this.cursorChunk = 0;
    this.inFlight = new Map(); // chunk -> { urgent, retries, requestedAt }
    this.retries = new Map();  // chunk -> count
    this.stopped = false;
    this.started = false;
    this.awaitingSeekCursor = false;
    this.evictTimer = null;
    this.maxProgress = 0;
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;

    const total = this.store.totalChunks;
    // Fetch first 2 chunks and last 2 chunks urgently to cover MP4 moov at start or end
    const priority = [];
    if (total > 0) priority.push(0);
    if (total > 1) priority.push(1);
    if (total > 3) priority.push(total - 2);
    if (total > 2) priority.push(total - 1);

    for (const c of priority) {
      if (!this.store.has(c)) {
        this.requestChunk(c, true);
      }
    }

    this.evictTimer = setInterval(() => {
      if (!this.stopped && this.store.effectiveTargetSec <= CONFIG.BUFFER_TARGET_SEC) {
        this.store.evictBehind(this.cursorByte);
      }
    }, 10000);

    this.pump();
  }

  updateVideoTime(currentTimeSec) {
    if (this.stopped || !Number.isFinite(currentTimeSec) || currentTimeSec < 0) return;
    const estByte = Math.min(
      Math.max(0, this.store.sizeBytes - 1),
      Math.floor(currentTimeSec * this.store.avgBytesPerSec)
    );
    this.cursorByte = estByte;
    this.cursorChunk = Math.floor(estByte / this.store.chunkBytes);
    this.pump();
  }

  seekTo(targetByte) {
    if (this.stopped) return;
    this.awaitingSeekCursor = true;
    this.reanchor(targetByte);
  }

  _isTailProbeChunk(chunk) {
    const total = this.store.totalChunks;
    const tailWindow = Math.max(2, Math.min(8, Math.floor((2 * 1024 * 1024) / this.store.chunkBytes)));
    return !this.awaitingSeekCursor &&
      total > 4 &&
      chunk >= total - tailWindow &&
      this.cursorChunk < Math.min(4, Math.floor(total / 3));
  }

  onPlaybackCursor(byteOffset) {
    if (this.stopped || !Number.isFinite(byteOffset)) return;
    const clamped = Math.max(0, Math.min(this.store.sizeBytes - 1, byteOffset));
    const newChunk = Math.floor(clamped / this.store.chunkBytes);

    // Ignore trailing moov probe near the end of the file when playback hasn't jumped there intentionally
    const isTailProbe = this._isTailProbeChunk(newChunk);
    if (!isTailProbe) {
      if (this.awaitingSeekCursor || Math.abs(newChunk - this.cursorChunk) > 3) {
        this.awaitingSeekCursor = false;
        this.reanchor(clamped);
      } else {
        this.cursorByte = clamped;
        this.cursorChunk = newChunk;
        this.pump();
      }
    }
  }

  reanchor(targetByte) {
    if (this.stopped) return;
    this.cursorByte = Math.max(0, Math.min(this.store.sizeBytes - 1, targetByte));
    this.cursorChunk = Math.floor(this.cursorByte / this.store.chunkBytes);
    this.transport.sendCtl({ t: 'cancel', id: this.transferId });

    for (const [c, info] of this.inFlight.entries()) {
      if (!info.urgent) {
        this.inFlight.delete(c);
      }
    }
    if (!this.store.has(this.cursorChunk)) {
      this.requestChunk(this.cursorChunk, true);
    }
    this.pump();
  }

  requestUrgent(chunk) {
    if (this.stopped || chunk < 0 || chunk >= this.store.totalChunks) return;
    const isTailProbe = this._isTailProbeChunk(chunk);
    if (!isTailProbe && (this.awaitingSeekCursor || Math.abs(chunk - this.cursorChunk) > 4)) {
      this.awaitingSeekCursor = false;
      this.reanchor(chunk * this.store.chunkBytes);
    }
    if (!this.store.has(chunk)) {
      this.requestChunk(chunk, true);
    }
    if (chunk + 1 < this.store.totalChunks && !this.store.has(chunk + 1)) {
      this.requestChunk(chunk + 1, false);
    }
  }

  requestChunk(chunk, urgent) {
    if (this.stopped || this.store.has(chunk)) return false;
    const existing = this.inFlight.get(chunk);
    if (existing && (!urgent || existing.urgent)) return false;

    this.inFlight.set(chunk, {
      urgent: Boolean(urgent),
      requestedAt: Date.now(),
    });
    this.transport.sendCtl({
      t: 'get',
      id: this.transferId,
      chunk,
      urgent: Boolean(urgent),
    });
    return true;
  }

  onChunkStored(chunk) {
    this.inFlight.delete(chunk);
    this.retries.delete(chunk);
    this._emitProgress();
    this.pump();
  }

  onChecksumError(chunk) {
    this.inFlight.delete(chunk);
    const tries = (this.retries.get(chunk) || 0) + 1;
    this.retries.set(chunk, tries);
    if (tries <= 1 && !this.stopped) {
      this.requestChunk(chunk, true);
    } else if (this.onFatalError) {
      this.onFatalError(ERRORS.CONNECTION_LOST);
    }
  }

  onTransportReconnected() {
    if (this.stopped) return;
    // Re-request any in-flight chunks after a transport drop/restart
    const pending = Array.from(this.inFlight.entries());
    this.inFlight.clear();
    for (const [chunk, info] of pending) {
      this.requestChunk(chunk, info.urgent);
    }
    this.pump();
  }

  readyAheadSec() {
    return this.store.readyAheadSec(this.cursorByte);
  }

  _emitProgress() {
    if (!this.onProgress) return;
    const ready = this.readyAheadSec();
    const raw = Math.min(1, ready / CONFIG.START_AT_SEC);
    if (raw > this.maxProgress) this.maxProgress = raw;
    this.onProgress({
      prepareProgress: this.maxProgress,
      readyAheadSec: ready,
    });
  }

  pump() {
    if (this.stopped || !this.transport.isOpen()) return;

    const ready = this.readyAheadSec();
    const targetSec = this.store.effectiveTargetSec;
    if (ready >= targetSec) {
      this._emitProgress();
      return;
    }

    const limit = ready >= CONFIG.QUIET_AFTER_SEC
      ? CONFIG.MAX_INFLIGHT_QUIET
      : CONFIG.MAX_INFLIGHT;

    let activePrefetch = 0;
    for (const info of this.inFlight.values()) {
      if (!info.urgent) activePrefetch += 1;
    }

    const maxLookaheadChunks = Math.ceil((targetSec * this.store.avgBytesPerSec) / this.store.chunkBytes) + 2;
    const endLimit = Math.min(this.store.totalChunks - 1, this.cursorChunk + maxLookaheadChunks);

    for (let c = this.cursorChunk; c <= endLimit && activePrefetch < limit; c++) {
      if (this.store.has(c) || this.inFlight.has(c)) continue;
      if (this.requestChunk(c, false)) {
        activePrefetch += 1;
      }
    }

    this._emitProgress();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.evictTimer);
    this.evictTimer = null;
    this.inFlight.clear();
  }
}
