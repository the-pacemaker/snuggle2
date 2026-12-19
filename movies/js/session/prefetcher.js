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
    this.playheadByte = 0;
    this.playheadTimeSec = 0;
    this.anchorTimeSec = 0;
    this.anchorByte = 0;
    this.hasActualCursor = false;
    this.inFlight = new Map(); // chunk -> { urgent, requestedAt, lastActivityAt, stalls }
    this.retries = new Map();  // chunk -> checksum/error count
    this.lastAnyFrameAt = Date.now();
    this.stopped = false;
    this.started = false;
    this.awaitingSeekCursor = false;
    this.evictTimer = null;
    this.watchdogTimer = null;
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
        this.store.evictBehind(this.playheadByte);
      }
    }, 10000);
    if (this.evictTimer && typeof this.evictTimer.unref === 'function') this.evictTimer.unref();

    this.watchdogTimer = setInterval(() => {
      this._checkStalls();
    }, 1000);
    if (this.watchdogTimer && typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();

    this.pump();
  }

  estimateByteForTime(timeSec) {
    if (!Number.isFinite(timeSec) || timeSec <= 0) return 0;
    const base = this.hasActualCursor ? this.anchorByte : 0;
    const originTime = this.hasActualCursor ? this.anchorTimeSec : 0;
    const raw = base + ((timeSec - originTime) * this.store.avgBytesPerSec);
    return Math.max(0, Math.min(Math.max(0, this.store.sizeBytes - 1), Math.floor(raw)));
  }

  updateVideoTime(currentTimeSec) {
    if (this.stopped || !Number.isFinite(currentTimeSec) || currentTimeSec < 0) return;
    this.playheadTimeSec = currentTimeSec;

    // Anchor playhead estimation on the latest sw_cursor landmark so VBR movies
    // don't fight onPlaybackCursor with linear bitrate guesses.
    const deltaSec = currentTimeSec - this.anchorTimeSec;
    const estPlayheadByte = Math.min(
      Math.max(0, this.store.sizeBytes - 1),
      Math.max(0, Math.floor(this.anchorByte + (deltaSec * this.store.avgBytesPerSec)))
    );
    this.playheadByte = estPlayheadByte;

    if (!this.hasActualCursor || estPlayheadByte > this.cursorByte) {
      this.cursorByte = estPlayheadByte;
      this.cursorChunk = Math.floor(this.cursorByte / this.store.chunkBytes);
    }
    this.pump();
  }

  seekTo(targetByte, targetTimeSec = null) {
    if (this.stopped) return;
    this.awaitingSeekCursor = true;
    if (Number.isFinite(targetTimeSec) && targetTimeSec >= 0) {
      this.playheadTimeSec = targetTimeSec;
      this.anchorTimeSec = targetTimeSec;
    }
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

  _isHeaderProbeChunk(chunk) {
    return !this.awaitingSeekCursor &&
      chunk <= 1 &&
      this.cursorChunk > 6 &&
      this.playheadTimeSec > 3;
  }

  onPlaybackCursor(byteOffset) {
    if (this.stopped || !Number.isFinite(byteOffset)) return;
    const clamped = Math.max(0, Math.min(this.store.sizeBytes - 1, byteOffset));
    const newChunk = Math.floor(clamped / this.store.chunkBytes);

    // Ignore trailing moov probe or mid-movie header re-reads when playback hasn't jumped there
    const isProbe = this._isTailProbeChunk(newChunk) || this._isHeaderProbeChunk(newChunk);
    if (!isProbe) {
      this.hasActualCursor = true;
      this.anchorTimeSec = this.playheadTimeSec;
      this.anchorByte = clamped;
      this.playheadByte = clamped;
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
    this.hasActualCursor = true;
    this.anchorByte = this.cursorByte;
    this.playheadByte = this.cursorByte;
    this.transport.sendCtl({ t: 'cancel', id: this.transferId });

    const total = this.store.totalChunks;
    for (const [c, info] of this.inFlight.entries()) {
      const isEdge = c <= 1 || (total > 2 && c >= total - 2);
      if (!info.urgent || (!isEdge && Math.abs(c - this.cursorChunk) > 4)) {
        this.inFlight.delete(c);
      }
    }
    if (!this.store.has(this.cursorChunk)) {
      this.requestChunk(this.cursorChunk, true, { force: true });
    }
    this.pump();
  }

  requestUrgent(chunk) {
    if (this.stopped || chunk < 0 || chunk >= this.store.totalChunks) return;
    const isProbe = this._isTailProbeChunk(chunk) || this._isHeaderProbeChunk(chunk);
    if (!isProbe && (this.awaitingSeekCursor || Math.abs(chunk - this.cursorChunk) > 4)) {
      this.awaitingSeekCursor = false;
      this.reanchor(chunk * this.store.chunkBytes);
    }
    if (!this.store.has(chunk)) {
      const existing = this.inFlight.get(chunk);
      const stale = existing && (Date.now() - existing.lastActivityAt >= 1500);
      this.requestChunk(chunk, true, { force: Boolean(stale) });
    }
    if (chunk + 1 < this.store.totalChunks && !this.store.has(chunk + 1)) {
      this.requestChunk(chunk + 1, false);
    }
  }

  requestChunk(chunk, urgent, { force = false } = {}) {
    if (this.stopped || this.store.has(chunk)) return false;
    const existing = this.inFlight.get(chunk);
    if (!force && existing && (!urgent || existing.urgent)) return false;

    const sent = this.transport.sendCtl({
      t: 'get',
      id: this.transferId,
      chunk,
      urgent: Boolean(urgent),
    });
    if (sent === false) return false;

    const now = Date.now();
    this.inFlight.set(chunk, {
      urgent: Boolean(urgent) || Boolean(existing && existing.urgent),
      requestedAt: existing ? existing.requestedAt : now,
      lastActivityAt: now,
      stalls: existing ? (existing.stalls + (force ? 1 : 0)) : 0,
    });
    return true;
  }

  onChunkActivity(chunk) {
    const now = Date.now();
    this.lastAnyFrameAt = now;
    const info = this.inFlight.get(chunk);
    if (info) info.lastActivityAt = now;
  }

  onChunkStored(chunk) {
    this.lastAnyFrameAt = Date.now();
    this.inFlight.delete(chunk);
    this.retries.delete(chunk);
    this._emitProgress();
    this.pump();
  }

  onChecksumError(chunk) {
    this.inFlight.delete(chunk);
    if (typeof this.store.dropAssembly === 'function') {
      this.store.dropAssembly(chunk);
    }
    const tries = (this.retries.get(chunk) || 0) + 1;
    this.retries.set(chunk, tries);
    if (tries <= 3 && !this.stopped) {
      this.requestChunk(chunk, true, { force: true });
    } else if (this.onFatalError) {
      this.onFatalError(ERRORS.CONNECTION_LOST);
    }
  }

  onTransportReconnected() {
    if (this.stopped) return;
    this.lastAnyFrameAt = Date.now();
    // Re-request any in-flight chunks after a transport drop/restart
    const pending = Array.from(this.inFlight.entries());
    this.inFlight.clear();
    for (const [chunk, info] of pending) {
      if (typeof this.store.dropAssembly === 'function') {
        this.store.dropAssembly(chunk);
      }
      this.requestChunk(chunk, info.urgent, { force: true });
    }
    this.pump();
  }

  _checkStalls(now = Date.now()) {
    if (this.stopped || !this.transport.isOpen() || this.inFlight.size === 0) return [];

    const targetSec = this.store.effectiveTargetSec;
    const maxLookaheadChunks = Math.ceil((targetSec * this.store.avgBytesPerSec) / this.store.chunkBytes) + 2;
    const scanEnd = Math.min(this.store.totalChunks - 1, this.cursorChunk + maxLookaheadChunks);
    let highestPresentAhead = -1;
    for (let c = scanEnd; c >= this.cursorChunk; c--) {
      if (this.store.has(c)) {
        highestPresentAhead = c;
        break;
      }
    }

    const retried = [];
    for (const [chunk, info] of this.inFlight.entries()) {
      if (this.store.has(chunk)) {
        this.inFlight.delete(chunk);
        continue;
      }

      const idleMs = now - info.lastActivityAt;
      const isCritical = info.urgent || chunk <= this.cursorChunk + 2;
      const isGap = highestPresentAhead > chunk;

      let shouldRetry = false;
      let promoteUrgent = info.urgent;

      if (isGap && idleMs >= CONFIG.CHUNK_STALL_GAP_MS) {
        shouldRetry = true;
        if (chunk <= this.cursorChunk + 4) promoteUrgent = true;
      } else if (isCritical && idleMs >= CONFIG.CHUNK_STALL_URGENT_MS) {
        shouldRetry = true;
        promoteUrgent = true;
      } else if (idleMs >= CONFIG.CHUNK_STALL_PREFETCH_MS && (now - this.lastAnyFrameAt) >= 3500) {
        shouldRetry = true;
      }

      if (shouldRetry) {
        if (info.stalls >= 1 && typeof this.store.dropAssembly === 'function') {
          this.store.dropAssembly(chunk);
        }
        if (this.requestChunk(chunk, promoteUrgent, { force: true })) {
          retried.push(chunk);
        }
      }
    }

    if (retried.length > 0) {
      this.pump();
    }
    return retried;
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
    clearInterval(this.watchdogTimer);
    this.evictTimer = null;
    this.watchdogTimer = null;
    this.inFlight.clear();
  }
}
