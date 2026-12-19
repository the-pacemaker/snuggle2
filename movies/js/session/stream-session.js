/* =============================================
   SNUGGLE — Stream Session Controller (WatchSession)
   Owns the SessionView observable state machine and coordinates
   Preflight, Transport, HostFileServer, ChunkStore, PlaybackSource,
   Prefetcher, SyncGate, Subtitles, WakeLock, and Tab visibility.
   ============================================= */

import { CONFIG, PHASES, ERRORS, checkStreamSupport } from './config.js';
import { runPreflight } from './preflight.js';
import { parseSubtitleFile, srtToWebVtt } from './subtitles.js';
import { Transport } from './transport.js';
import { HostFileServer } from './host-file-server.js';
import { ChunkStore, cleanupOrphanSessions } from './chunk-store.js';
import { PlaybackSource } from './playback-source.js';
import { Prefetcher } from './prefetcher.js';
import { SyncGate } from './sync-gate.js';

function makeObservable(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get() { return value; },
    set(next) {
      value = next;
      for (const fn of listeners) {
        try { fn(value); } catch (_) {}
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      try { fn(value); } catch (_) {}
      return () => listeners.delete(fn);
    },
  };
}

function makeTransferId() {
  return (Math.floor(Math.random() * 0x7fffffff) + 1) >>> 0;
}

export class StreamSession {
  constructor({ sendWS, video, clientId, roomCode, onSubtitleData, onSubtitleOffset, onBanner }) {
    this.sendWS = sendWS;
    this._video = video || document.createElement('video');
    this.clientId = clientId;
    this.roomCode = roomCode;
    this.onSubtitleData = onSubtitleData;
    this.onSubtitleOffset = onSubtitleOffset;
    this.onBanner = onBanner;

    this._state = {
      role: 'viewer',
      phase: PHASES.IDLE,
      movie: undefined,
      me: { name: 'You' },
      other: { name: 'Your friend', present: false },
      prepareProgress: 0,
      readyAheadSec: 0,
      holdCause: undefined,
      connection: 'good',
      error: undefined,
      countdown: null,
      seekTargetSec: 0,
    };

    this._observable = makeObservable({ ...this._state });
    this.view = {
      subscribe: (fn) => this._observable.subscribe(fn),
      get: () => this._observable.get(),
    };

    this._sessionId = null;
    this._transferId = 0;
    this._hostFile = null;
    this._hostBlobUrl = null;
    this._subtitlePayload = null; // { name, vtt }
    this._pendingOffer = null;
    this._manifest = null;

    this._transport = null;
    this._fileServer = null;
    this._chunkStore = null;
    this._playbackSource = null;
    this._prefetcher = null;
    this._syncGate = null;

    this._wakeLock = null;
    this._wakePauseTimer = null;
    this._hostHiddenSince = 0;
    this._cleanedUp = false;
    this._lateAnchorApplied = false;
    this._attachingStream = false;
    this._viewerBlobUrl = null;
    this._lastPlaybackError = null;
    this._lastStreamMeta = null;
    this._mediaRecoverCount = 0;
    this._holdCheckTimer = null;
    this._holdReadySince = 0;
    this._boundCleanups = [];

    this._bindVideoAndVisibility();
    cleanupOrphanSessions().catch(() => {});
  }

  get video() {
    return this._video;
  }

  _patch(updates) {
    // Enforce monotonic prepareProgress while in preparing
    if (typeof updates.prepareProgress === 'number' && this._state.phase === PHASES.PREPARING) {
      updates.prepareProgress = Math.max(this._state.prepareProgress || 0, Math.min(1, updates.prepareProgress));
    }
    this._state = { ...this._state, ...updates };
    this._observable.set({ ...this._state });
  }

  _bindVideoAndVisibility() {
    const v = this._video;
    const on = (target, ev, fn) => {
      target.addEventListener(ev, fn);
      this._boundCleanups.push(() => target.removeEventListener(ev, fn));
    };

    on(v, 'timeupdate', () => {
      if (!this._syncGate) return;
      const readyAhead = this._computeReadyAheadSec();
      this._patch({ readyAheadSec: readyAhead });
      if (this._prefetcher) this._prefetcher.updateVideoTime(v.currentTime || 0);
      this._syncGate.updateLocalState({
        positionSec: v.currentTime || 0,
        durationSec: v.duration || (this._state.movie && this._state.movie.durationSec) || 0,
        readyAheadSec: readyAhead,
      });
    });

    on(v, 'waiting', () => {
      if (this._syncGate) this._syncGate.onLocalVideoWaiting();
    });

    on(v, 'playing', () => {
      if (this._syncGate) this._syncGate.onLocalVideoPlaying();
      this._requestWakeLock();
    });

    on(v, 'seeked', () => {
      this._onVideoSeekOrCanPlay();
      this._checkWaitingCleared();
    });
    on(v, 'canplay', () => {
      this._onVideoSeekOrCanPlay();
      this._checkWaitingCleared();
    });
    on(v, 'canplaythrough', () => this._checkWaitingCleared());
    on(v, 'progress', () => this._checkWaitingCleared());

    on(v, 'pause', () => {
      this._scheduleWakeLockPauseRelease();
    });

    on(v, 'ended', () => {
      this._releaseWakeLock();
      if (this._syncGate) this._syncGate.onLocalVideoEnded();
    });

    on(v, 'error', () => {
      if (this._attachingStream || !v.getAttribute('src')) return;
      const err = v.error;
      this._lastPlaybackError = err ? { code: err.code, message: err.message || '' } : { code: 0, message: 'unknown' };
      if (this._state.role === 'viewer') {
        const inActivePlayback =
          this._state.phase === PHASES.PLAYING ||
          this._state.phase === PHASES.HOLDING ||
          this._state.phase === PHASES.SEEKING ||
          this._state.phase === PHASES.RECONNECTING;
        if (
          inActivePlayback &&
          err &&
          err.code === 2 &&
          this._playbackSource &&
          this._chunkStore &&
          !this._chunkStore.closed &&
          this._lastStreamMeta &&
          this._mediaRecoverCount < 3
        ) {
          this._recoverViewerMedia();
          return;
        }
        if (this._state.phase === PHASES.PREPARING || inActivePlayback) {
          this.sendWS({ type: 'mv_unplayable', streamId: this._sessionId });
          this._fail(ERRORS.UNPLAYABLE_FOR_VIEWER, true);
        }
      }
    });

    on(document, 'visibilitychange', () => {
      if (this._state.role !== 'host') return;
      const active = this._state.phase === PHASES.PREPARING ||
        this._state.phase === PHASES.READY ||
        this._state.phase === PHASES.PLAYING ||
        this._state.phase === PHASES.HOLDING;
      if (!active) return;

      if (document.visibilityState === 'hidden') {
        this._hostHiddenSince = Date.now();
      } else if (document.visibilityState === 'visible' && this._hostHiddenSince > 0) {
        const awayMs = Date.now() - this._hostHiddenSince;
        this._hostHiddenSince = 0;
        if (awayMs > 1200 && this.onBanner) {
          this.onBanner('host_tab_hidden');
        }
        if (this._fileServer) this._fileServer.resume();
      }
    });
  }

  _checkWaitingCleared() {
    if (!this._syncGate || !this._syncGate.localWaiting) {
      this._holdReadySince = 0;
      return;
    }
    const v = this._video;
    if (v.seeking) return;
    const pos = v.currentTime || 0;
    const readyAhead = this._computeReadyAheadSec();
    const nearEnd = this._syncGate._isNearEnd(pos, CONFIG.RESUME_AT_SEC);
    const hasChunks = readyAhead >= CONFIG.RESUME_AT_SEC || nearEnd;
    if (!hasChunks) {
      this._holdReadySince = 0;
      return;
    }

    const bufferedEnough = this._isVideoTimeBuffered(pos, 1.5);
    const noPendingSwWaits = !this._playbackSource || !this._playbackSource.hasPendingWaits();
    if (v.readyState >= 3 || bufferedEnough || nearEnd) {
      this._holdReadySince = 0;
      this._syncGate.updateLocalState({
        positionSec: pos,
        readyAheadSec: readyAhead,
        waiting: false,
        videoReady: true,
      });
      return;
    }

    // Some browsers don't advance readyState past 2 while paused in HOLDING;
    // once chunks are ready and SW isn't waiting, release after a brief settle window.
    if (noPendingSwWaits) {
      if (!this._holdReadySince) this._holdReadySince = Date.now();
      if (Date.now() - this._holdReadySince >= 1200) {
        this._holdReadySince = 0;
        this._syncGate.updateLocalState({
          positionSec: pos,
          readyAheadSec: readyAhead,
          waiting: false,
          videoReady: v.readyState >= 2,
        });
      }
    } else {
      this._holdReadySince = 0;
    }
  }

  async _recoverViewerMedia() {
    if (this._attachingStream || !this._playbackSource || !this._chunkStore || this._chunkStore.closed || !this._lastStreamMeta) return;
    this._mediaRecoverCount += 1;
    const v = this._video;
    const resumePos = v.currentTime || (this._syncGate ? this._syncGate.localPositionSec : 0) || 0;
    if (this._syncGate && this._syncGate.phase === PHASES.PLAYING) {
      this._syncGate.onLocalVideoWaiting();
    }
    this._attachingStream = true;
    try {
      const retryUrl = await this._playbackSource.activate(this._lastStreamMeta, this._chunkStore.getCachedChunkEntries());
      v.src = `${retryUrl}&rec=${this._mediaRecoverCount}`;
      v.load();
      const ok = await this._waitForVideoMeta(v);
      if (!ok || !this._sessionId) {
        this.sendWS({ type: 'mv_unplayable', streamId: this._sessionId });
        this._fail(ERRORS.UNPLAYABLE_FOR_VIEWER, true);
        return;
      }
      if (resumePos > 0.5) {
        try { v.currentTime = resumePos; } catch (_) {}
      }
    } finally {
      this._attachingStream = false;
      this._checkWaitingCleared();
    }
  }

  _onVideoSeekOrCanPlay() {
    if (!this._syncGate) return;
    const v = this._video;
    if (v.seeking || v.readyState < 2) return;
    const readyAhead = this._computeReadyAheadSec();
    const pos = v.currentTime || 0;
    this._syncGate.updateLocalState({
      positionSec: pos,
      readyAheadSec: readyAhead,
      videoReady: true,
    });
    if (
      this._state.role === 'viewer' &&
      this._syncGate.phase === PHASES.SEEKING &&
      (readyAhead >= CONFIG.SEEK_AT_SEC || this._syncGate._isNearEnd(pos, CONFIG.SEEK_AT_SEC))
    ) {
      this._syncGate.sendSync({
        type: 'mv_seek_ready',
        readyAheadSec: readyAhead,
        positionSec: pos,
      });
    }
  }

  _isVideoTimeBuffered(sec, minAheadSec = 1.5) {
    const v = this._video;
    if (!v || !v.buffered || !v.buffered.length) return false;
    const dur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const needUntil = dur > 0 ? Math.min(dur, sec + minAheadSec) : (sec + minAheadSec);
    for (let i = 0; i < v.buffered.length; i++) {
      const start = v.buffered.start(i);
      const end = v.buffered.end(i);
      if (sec >= start - 0.1 && end >= needUntil - 0.25) {
        return true;
      }
    }
    return false;
  }

  _computeReadyAheadSec() {
    if (this._state.role === 'host') {
      const dur = (this._video && this._video.duration) || (this._state.movie && this._state.movie.durationSec) || 0;
      const cur = (this._video && this._video.currentTime) || 0;
      return Math.max(0, dur - cur);
    }
    if (this._prefetcher) {
      return this._prefetcher.readyAheadSec();
    }
    return 0;
  }

  setOtherPresent(present) {
    this._patch({
      other: { ...this._state.other, present: Boolean(present) },
    });
  }

  async prepareLocalMovie(file, subtitleFile) {
    const support = checkStreamSupport();
    if (!support.ok) {
      this._fail(ERRORS.BROWSER_UNSUPPORTED, true);
      return { ok: false, error: ERRORS.BROWSER_UNSUPPORTED };
    }

    const pre = await runPreflight(file);
    if (!pre.ok) {
      this._fail(ERRORS.UNSUPPORTED_FILE, true);
      return { ok: false, error: ERRORS.UNSUPPORTED_FILE, reason: pre.reason };
    }

    let subResult = null;
    let subtitleError = null;
    if (subtitleFile) {
      const parsed = await parseSubtitleFile(subtitleFile);
      if (parsed.ok) {
        subResult = parsed;
      } else {
        subtitleError = ERRORS.SUBTITLES_UNREADABLE;
      }
    }

    return {
      ok: true,
      movie: { ...pre.movie, hasSubtitles: Boolean(subResult) },
      subtitle: subResult,
      subtitleError,
    };
  }

  async host(file, subtitleFile, precomputed = null) {
    // Prime media element synchronously inside user gesture to help mobile autoplay
    try { this._video.load(); } catch (_) {}
    await this._teardownTransportAndMedia();
    this._cleanedUp = false;

    let movie;
    let subPayload = null;

    if (precomputed && precomputed.movie) {
      movie = precomputed.movie;
      subPayload = precomputed.subtitle || null;
    } else {
      const prep = await this.prepareLocalMovie(file, subtitleFile);
      if (!prep.ok) return;
      movie = prep.movie;
      subPayload = prep.subtitle;
      if (prep.subtitleError) {
        this._patch({ error: { code: ERRORS.SUBTITLES_UNREADABLE, fatal: false } });
      }
    }

    const sessionId = `mv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const transferId = makeTransferId();

    this._sessionId = sessionId;
    this._transferId = transferId;
    this._hostFile = file;
    this._subtitlePayload = subPayload;

    this._patch({
      role: 'host',
      phase: PHASES.OFFERING,
      movie,
      prepareProgress: 0,
      readyAheadSec: movie.durationSec,
      holdCause: undefined,
      connection: 'good',
      error: undefined,
      countdown: null,
    });

    // Attach host's own local file to the video element immediately
    this._hostBlobUrl = URL.createObjectURL(file);
    this._video.src = this._hostBlobUrl;
    this._video.load();
    await this._waitForVideoMeta(this._video);

    if (subPayload && this.onSubtitleData) {
      this.onSubtitleData({ name: subPayload.name, vtt: subPayload.vtt, source: 'local' });
    }

    this._initSyncGate('host');
    this._syncGate.updateLocalState({
      positionSec: 0,
      durationSec: movie.durationSec,
      readyAheadSec: movie.durationSec,
      waiting: false,
      videoReady: true,
    });

    // Broadcast offer to room (server persists mvOffer for late joiners too)
    this.sendWS({
      type: 'mv_offer',
      streamId: sessionId,
      transferId,
      movie: {
        title: movie.title,
        fileName: movie.fileName,
        mime: movie.mime,
        durationSec: movie.durationSec,
        sizeBytes: movie.sizeBytes,
        posterUrl: movie.posterUrl,
        hasSubtitles: movie.hasSubtitles,
      },
    });
  }

  setSubtitleText(name, text, source = 'local') {
    if (!text) return false;
    const vtt = srtToWebVtt(text);
    this._subtitlePayload = { name: name || 'Subtitles', vtt };
    if (this._state.movie) {
      this._patch({ movie: { ...this._state.movie, hasSubtitles: true } });
    }
    if (source === 'local' && this._transport && this._transport.isOpen()) {
      this._transport.sendCtl({
        t: 'subtitle',
        id: this._transferId,
        name: this._subtitlePayload.name,
        vtt,
      });
    }
    return true;
  }

  async setSubtitleDuringSession(subtitleFile) {
    const parsed = await parseSubtitleFile(subtitleFile);
    if (!parsed.ok) {
      this._patch({ error: { code: ERRORS.SUBTITLES_UNREADABLE, fatal: false } });
      return false;
    }
    this.setSubtitleText(parsed.name, parsed.vtt, 'local');
    if (this.onSubtitleData) {
      this.onSubtitleData({ name: parsed.name, vtt: parsed.vtt, source: 'local' });
    }
    return true;
  }

  async join() {
    if (!this._pendingOffer) return;
    const support = checkStreamSupport();
    if (!support.ok) {
      this._fail(ERRORS.BROWSER_UNSUPPORTED, true);
      return;
    }

    // Prime media element synchronously inside user gesture to help mobile autoplay
    try { this._video.load(); } catch (_) {}
    const offer = this._pendingOffer;
    await this._teardownTransportAndMedia();
    this._cleanedUp = false;

    this._sessionId = offer.streamId || offer.sessionId;
    this._transferId = offer.transferId >>> 0;
    this._lateAnchorApplied = false;
    const movie = offer.movie;

    try {
      sessionStorage.setItem('snuggle_mv_active_stream', this._sessionId);
    } catch (_) {}

    this._patch({
      role: 'viewer',
      phase: PHASES.PREPARING,
      movie,
      prepareProgress: 0.02,
      readyAheadSec: 0,
      holdCause: undefined,
      connection: 'good',
      error: undefined,
      countdown: null,
    });

    // Initialize OPFS ChunkStore
    this._chunkStore = new ChunkStore({
      sessionId: this._sessionId,
      transferId: this._transferId,
      sizeBytes: movie.sizeBytes,
      durationSec: movie.durationSec,
      mime: movie.mime || 'video/mp4',
    });

    let initRes;
    try {
      initRes = await this._chunkStore.init();
    } catch (_) {
      this._fail(ERRORS.STORAGE_FULL, true);
      return;
    }

    if (!initRes.ok) {
      this._fail(ERRORS.STORAGE_FULL, true);
      return;
    }

    this._chunkStore.onQuotaError = () => this._fail(ERRORS.STORAGE_FULL, true);

    // Initialize Service Worker PlaybackSource
    try {
      this._playbackSource = new PlaybackSource({
        sessionId: this._sessionId,
        onNeedChunk: async (chunk) => {
          if (this._chunkStore && this._chunkStore.has(chunk)) {
            const bytes = await this._chunkStore.readChunk(chunk);
            if (bytes && this._playbackSource && !this._chunkStore.closed) {
              this._playbackSource.notifyChunkReady(chunk, bytes);
              return;
            }
          }
          if (this._prefetcher) this._prefetcher.requestUrgent(chunk);
        },
        onCursor: (byteOffset) => {
          if (this._prefetcher) this._prefetcher.onPlaybackCursor(byteOffset);
        },
        onSlowWait: () => {
          if (this._syncGate) this._syncGate.onLocalVideoWaiting();
        },
      });
    } catch (_) {
      this._fail(ERRORS.BROWSER_UNSUPPORTED, true);
      return;
    }

    this._initSyncGate('viewer');
    this._syncGate.setPhase(PHASES.PREPARING);
    this._syncGate.start();

    this._startTransport('viewer');

    this.sendWS({
      type: 'mv_join',
      streamId: this._sessionId,
    });
  }

  declineOffer() {
    if (!this._pendingOffer) return;
    this.sendWS({ type: 'mv_decline', streamId: this._pendingOffer.streamId || this._pendingOffer.sessionId });
    this._pendingOffer = null;
    this._patch({
      role: 'viewer',
      phase: PHASES.IDLE,
      movie: undefined,
      error: undefined,
    });
  }

  _initSyncGate(role) {
    if (this._syncGate) this._syncGate.stop();
    this._syncGate = new SyncGate({
      role,
      sendSync: (msg) => {
        if (msg && typeof msg === 'object') {
          msg.streamId = msg.streamId || this._sessionId;
        }
        // Prefer DataChannel ctl when open for lower latency, fall back to WS
        if (msg.type !== 'mv_clock_ping' && msg.type !== 'mv_clock_pong' && this._transport && this._transport.isOpen()) {
          if (this._transport.sendCtl({ t: 'sync', msg })) return;
        }
        this.sendWS(msg);
      },
      onPhaseChange: (phase, holdCause) => {
        const patch = { phase, holdCause: holdCause || undefined };
        if (phase === PHASES.SEEKING) patch.seekTargetSec = this._syncGate.seekTargetSec;
        if (phase === PHASES.READY) patch.prepareProgress = 1;
        this._patch(patch);
        if (phase === PHASES.HOLDING) {
          this._holdReadySince = 0;
          if (!this._holdCheckTimer) {
            this._holdCheckTimer = setInterval(() => this._checkWaitingCleared(), 500);
          }
        } else {
          clearInterval(this._holdCheckTimer);
          this._holdCheckTimer = null;
          this._holdReadySince = 0;
        }
        if (phase === PHASES.ENDED) {
          this._wipeStorageKeepSummary();
        }
      },
      onCountdown: (countdown) => {
        this._patch({ countdown });
      },
      onApplyPlay: (posSec) => {
        const v = this._video;
        if (typeof posSec === 'number' && Math.abs((v.currentTime || 0) - posSec) > 0.6) {
          try { v.currentTime = posSec; } catch (_) {}
        }
        const p = v.play();
        if (p && typeof p.catch === 'function') {
          p.catch(() => {
            if (!v.muted) {
              v.muted = true;
              const pm = v.play();
              if (pm && typeof pm.then === 'function') {
                pm.then(() => {
                  if (this.onBanner) this.onBanner('tap_to_unmute');
                }).catch(() => {
                  if (this.onBanner) this.onBanner('tap_to_play');
                });
                return;
              }
            }
            if (this.onBanner) this.onBanner('tap_to_play');
          });
        }
        this._requestWakeLock();
      },
      onApplyPause: (posSec) => {
        const v = this._video;
        v.pause();
        if (typeof posSec === 'number' && Math.abs((v.currentTime || 0) - posSec) > 0.6) {
          try { v.currentTime = posSec; } catch (_) {}
        }
        this._scheduleWakeLockPauseRelease();
      },
      onApplySeek: (posSec) => {
        const v = this._video;
        try { v.currentTime = posSec; } catch (_) {}
        if (this._prefetcher && this._chunkStore) {
          const nearAnchor = Math.abs(posSec - this._prefetcher.anchorTimeSec) <= 60;
          const estByte = nearAnchor
            ? this._prefetcher.estimateByteForTime(posSec)
            : Math.floor(posSec * this._chunkStore.avgBytesPerSec);
          if (this._syncGate && this._syncGate.phase === PHASES.SEEKING) {
            this._prefetcher.seekTo(estByte, posSec);
          } else {
            this._prefetcher.playheadTimeSec = posSec;
            this._prefetcher.anchorTimeSec = posSec;
            this._prefetcher.anchorByte = estByte;
            this._prefetcher.playheadByte = estByte;
            this._prefetcher.cursorByte = estByte;
            this._prefetcher.cursorChunk = Math.floor(estByte / this._chunkStore.chunkBytes);
            this._prefetcher.pump();
          }
          if (this._syncGate) {
            this._syncGate.updateLocalState({
              positionSec: posSec,
              readyAheadSec: this._computeReadyAheadSec(),
            });
          }
        }
        setTimeout(() => this._onVideoSeekOrCanPlay(), 25);
      },
      onSlowConnection: () => {
        if (this.onBanner) this.onBanner('slow_connection');
      },
      onConnectionChange: (conn) => {
        if (conn === 'lost') {
          this._fail(ERRORS.CONNECTION_LOST, true);
        } else {
          this._patch({ connection: conn });
        }
      },
    });
  }

  _startTransport(role) {
    if (this._transport) this._transport.close();

    this._transport = new Transport({
      role,
      sendSignal: (signal) => {
        this.sendWS({
          type: 'mv_signal',
          streamId: this._sessionId,
          signal,
        });
      },
    });

    this._transport.onState((st) => {
      if (this._syncGate) this._syncGate.onTransportState(st);
      if (st === 'open' && this._prefetcher) {
        this._prefetcher.onTransportReconnected();
      }
      if (st === 'open' && this._fileServer) {
        this._fileServer.resume();
      }
    });

    this._transport.onOpen(() => {
      if (role === 'host') {
        this._onHostTransportOpen();
      }
    });

    this._transport.onCtl((msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'sync' && msg.msg) {
        if (this._syncGate) this._syncGate.handleMessage(msg.msg);
        return;
      }
      if (role === 'host') {
        if (this._fileServer) this._fileServer.handleMessage(msg);
      } else {
        this._handleViewerCtl(msg);
      }
    });

    if (role === 'viewer') {
      this._transport.onFrame((frame) => {
        if (this._chunkStore) {
          this._chunkStore.ingestFrame(frame);
        }
      });
    }

    this._transport.start();
  }

  _onHostTransportOpen() {
    if (!this._hostFile || !this._state.movie) return;
    if (!this._fileServer) {
      this._fileServer = new HostFileServer({
        file: this._hostFile,
        transferId: this._transferId,
        transport: this._transport,
      });
    }
    this._transport.sendCtl({
      t: 'manifest',
      id: this._transferId,
      streamId: this._sessionId,
      name: this._state.movie.fileName,
      title: this._state.movie.title,
      size: this._state.movie.sizeBytes,
      mime: this._state.movie.mime,
      durationSec: this._state.movie.durationSec,
      chunkBytes: CONFIG.CHUNK_BYTES,
      subtitleName: this._subtitlePayload ? this._subtitlePayload.name : null,
      subtitleVtt: this._subtitlePayload ? this._subtitlePayload.vtt : null,
    });
    if (this._syncGate) {
      this._syncGate.setPhase(PHASES.PREPARING);
      this._syncGate.start();
    }
  }

  async _handleViewerCtl(msg) {
    if (msg.t === 'subtitle' && msg.vtt) {
      if (this.onSubtitleData) {
        this.onSubtitleData({ name: msg.name || 'Subtitles', vtt: srtToWebVtt(msg.vtt), source: 'remote' });
      }
      if (this._state.movie) {
        this._patch({ movie: { ...this._state.movie, hasSubtitles: true } });
      }
      return;
    }

    if (msg.t !== 'manifest') return;
    this._manifest = msg;

    if (msg.subtitleVtt && this.onSubtitleData) {
      this.onSubtitleData({
        name: msg.subtitleName || 'Subtitles',
        vtt: srtToWebVtt(msg.subtitleVtt),
        source: 'remote',
      });
    }

    if (this._prefetcher) return; // Reconnect re-sent manifest

    this._prefetcher = new Prefetcher({
      transferId: this._transferId,
      chunkStore: this._chunkStore,
      transport: this._transport,
      onProgress: ({ prepareProgress, readyAheadSec }) => {
        const mapped = 0.05 + (prepareProgress * 0.95);
        this._patch({ prepareProgress: mapped, readyAheadSec });
        if (this._syncGate) {
          this._syncGate.updateLocalState({ readyAheadSec });
          if (
            this._syncGate.phase === PHASES.SEEKING &&
            !this._video.seeking &&
            this._video.readyState >= 2 &&
            (readyAheadSec >= CONFIG.SEEK_AT_SEC || this._syncGate._isNearEnd(this._video.currentTime || 0, CONFIG.SEEK_AT_SEC))
          ) {
            this._syncGate.sendSync({
              type: 'mv_seek_ready',
              readyAheadSec,
              positionSec: this._video.currentTime || 0,
            });
          }
        }
      },
      onFatalError: (code) => this._fail(code, true),
    });

    let streamAttached = false;
    let waitingBlobFallback = false;

    const finishViewerMetaReady = () => {
      if (this._syncGate) {
        this._syncGate.updateLocalState({
          durationSec: this._video.duration || msg.durationSec,
          readyAheadSec: this._prefetcher.readyAheadSec(),
          videoReady: true,
        });
      }
    };

    const tryBlobFallback = async () => {
      if (!this._chunkStore || this._chunkStore.closed) return false;
      let canFit = msg.size <= 350 * 1024 * 1024;
      try {
        const est = await this._chunkStore.storage.estimate();
        const avail = Math.max(0, (est.quota || 0) - (est.usage || 0));
        if (avail > msg.size * 1.1) canFit = true;
      } catch (_) {}
      if (!canFit) return false;

      if (this._chunkStore.presentCount < this._chunkStore.totalChunks) {
        waitingBlobFallback = true;
        this._chunkStore.effectiveTargetSec = Math.max(CONFIG.BUFFER_TARGET_SEC, (msg.durationSec || 7200) + 60);
        if (this._prefetcher) this._prefetcher.pump();
        return null; // Still downloading remaining chunks
      }
      waitingBlobFallback = false;
      const mime = (!msg.mime || msg.mime === 'video/x-m4v') ? 'video/mp4' : msg.mime;
      const blob = await this._chunkStore.assemblePlayableBlob(mime);
      if (!blob || !this._sessionId) return false;
      if (this._viewerBlobUrl) {
        try { URL.revokeObjectURL(this._viewerBlobUrl); } catch (_) {}
      }
      this._viewerBlobUrl = URL.createObjectURL(blob);
      this._video.src = this._viewerBlobUrl;
      this._video.load();
      return await this._waitForVideoMeta(this._video);
    };

    const maybeAttachStream = async () => {
      if (waitingBlobFallback) {
        if (this._attachingStream) return;
        if (this._chunkStore && this._chunkStore.presentCount >= this._chunkStore.totalChunks) {
          this._attachingStream = true;
          try {
            const ok = await tryBlobFallback();
            if (ok === true) {
              finishViewerMetaReady();
            } else if (ok === false) {
              this.sendWS({ type: 'mv_unplayable', streamId: this._sessionId });
              this._fail(ERRORS.UNPLAYABLE_FOR_VIEWER, true);
            }
          } finally {
            this._attachingStream = false;
          }
        }
        return;
      }

      if (streamAttached || !this._chunkStore || !this._playbackSource) return;
      const total = this._chunkStore.totalChunks;
      const headReady = this._chunkStore.has(0) && (total < 2 || this._chunkStore.has(1));
      const tailReady = total <= 2 || (this._chunkStore.has(total - 1) && (total < 4 || this._chunkStore.has(total - 2)));
      if (!headReady || !tailReady) return;

      streamAttached = true;
      this._attachingStream = true;
      try {
        const meta = {
          id: this._sessionId,
          size: msg.size,
          mime: (!msg.mime || msg.mime === 'video/x-m4v') ? 'video/mp4' : msg.mime,
          chunkBytes: msg.chunkBytes || CONFIG.CHUNK_BYTES,
        };
        this._lastStreamMeta = meta;
        const streamUrl = await this._playbackSource.activate(meta, this._chunkStore.getCachedChunkEntries());
        let metaOk = false;

        if (this._playbackSource.swVerified) {
          this._video.src = streamUrl;
          this._video.load();
          metaOk = await this._waitForVideoMeta(this._video);

          // Single clean retry if transient SW/range glitch occurred during initial probe
          if (!metaOk && this._state.phase === PHASES.PREPARING && this._sessionId) {
            await new Promise((r) => setTimeout(r, 250));
            if (this._playbackSource && this._chunkStore && !this._chunkStore.closed) {
              const retryUrl = await this._playbackSource.activate(meta, this._chunkStore.getCachedChunkEntries());
              this._video.src = `${retryUrl}&r=1`;
              this._video.load();
              metaOk = await this._waitForVideoMeta(this._video);
            }
          }
        } else {
          // Even if HEAD probe failed, try SW URL once before fallback if file is large
          this._video.src = streamUrl;
          this._video.load();
          metaOk = await this._waitForVideoMeta(this._video);
        }

        if (!metaOk && this._state.phase === PHASES.PREPARING) {
          const err = this._video.error;
          this._lastPlaybackError = {
            code: err ? err.code : 0,
            message: err ? (err.message || '') : 'timeout_or_no_video',
            swVerified: Boolean(this._playbackSource && this._playbackSource.swVerified),
            hasController: typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
          };
          const fb = await tryBlobFallback();
          if (fb === true) {
            metaOk = true;
          } else if (fb === null) {
            return; // wait for remaining chunks -> onChunkStored re-triggers maybeAttachStream
          }
        }

        if (!metaOk) {
          this.sendWS({ type: 'mv_unplayable', streamId: this._sessionId });
          this._fail(ERRORS.UNPLAYABLE_FOR_VIEWER, true);
          return;
        }
        finishViewerMetaReady();
      } catch (_) {
        this._fail(ERRORS.BROWSER_UNSUPPORTED, true);
      } finally {
        this._attachingStream = false;
      }
    };

    this._chunkStore.onChunkActivity = (chunk) => {
      if (this._prefetcher) this._prefetcher.onChunkActivity(chunk);
    };

    this._chunkStore.onChunkStored = (chunk, bytes) => {
      if (this._playbackSource) this._playbackSource.notifyChunkReady(chunk, bytes);
      if (this._prefetcher) this._prefetcher.onChunkStored(chunk);
      maybeAttachStream();
      this._checkWaitingCleared();
    };

    this._chunkStore.onChecksumError = (chunk) => {
      if (this._prefetcher) this._prefetcher.onChecksumError(chunk);
    };

    this._transport.sendCtl({ t: 'ready', id: this._transferId });
    this._prefetcher.start();
    maybeAttachStream();
  }

  _waitForVideoMeta(video) {
    return new Promise((resolve) => {
      if (video.readyState >= 1 && (video.videoWidth > 0 || video.videoHeight > 0)) {
        resolve(true);
        return;
      }
      let settled = false;
      let noDimTimer = null;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(noDimTimer);
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('loadeddata', onDimReady);
        video.removeEventListener('resize', onDimReady);
        video.removeEventListener('canplay', onDimReady);
        video.removeEventListener('error', onErr);
        resolve(ok);
      };
      const onDimReady = () => {
        if (video.videoWidth > 0 || video.videoHeight > 0) done(true);
      };
      const onMeta = () => {
        if (video.videoWidth > 0 || video.videoHeight > 0) {
          done(true);
          return;
        }
        // Some Android/tablet decoders populate videoWidth/Height only on loadeddata/resize
        clearTimeout(noDimTimer);
        noDimTimer = setTimeout(() => done(video.videoWidth > 0 || video.videoHeight > 0), 3000);
      };
      const onErr = () => done(false);
      const timer = setTimeout(() => done(false), 20000);
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('loadeddata', onDimReady);
      video.addEventListener('resize', onDimReady);
      video.addEventListener('canplay', onDimReady);
      video.addEventListener('error', onErr);
    });
  }

  handleWSMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'mv_offer':
      case 'mv_offer_snapshot': {
        const offer = msg.type === 'mv_offer_snapshot' ? msg.offer : msg;
        const sid = offer && (offer.streamId || offer.sessionId);
        if (!offer || !sid || !offer.movie) return;
        this._pendingOffer = offer;
        if (this._state.phase === PHASES.IDLE || this._state.phase === PHASES.ENDED || this._state.phase === PHASES.FAILED) {
          this._patch({
            role: 'viewer',
            phase: PHASES.OFFERING,
            movie: offer.movie,
            error: undefined,
            prepareProgress: 0,
            readyAheadSec: 0,
          });
        }
        break;
      }

      case 'mv_offer_clear':
        if (this._state.role === 'viewer' && this._state.phase === PHASES.OFFERING) {
          this._pendingOffer = null;
          this._patch({ phase: PHASES.IDLE, movie: undefined });
        }
        break;

      case 'mv_join':
        if (this._state.role === 'host' && this._sessionId === (msg.streamId || msg.sessionId)) {
          this.setOtherPresent(true);
          if (this._state.phase === PHASES.OFFERING) {
            this._patch({ phase: PHASES.PREPARING, prepareProgress: 0.05 });
          } else {
            this._patch({ connection: 'good' });
          }
          this._startTransport('host');
        }
        break;

      case 'mv_decline':
        if (this._state.role === 'host' && this._sessionId === (msg.streamId || msg.sessionId)) {
          this._fail(ERRORS.PERSON_LEFT, true);
        }
        break;

      case 'mv_signal':
        if (this._transport && (!(msg.streamId) || msg.streamId === this._sessionId)) {
          this._transport.handleSignal(msg.signal);
        }
        break;

      case 'mv_unplayable':
        if (this._sessionId === (msg.streamId || msg.sessionId)) {
          this._fail(ERRORS.UNPLAYABLE_FOR_VIEWER, true);
        }
        break;

      case 'mv_end':
      case 'mv_leave':
        if (this._sessionId && (!(msg.streamId) || msg.streamId === this._sessionId)) {
          if (msg.type === 'mv_end' && (this._state.phase === PHASES.PLAYING || this._state.phase === PHASES.PAUSED)) {
            if (this._syncGate) this._syncGate.onLocalVideoEnded();
          } else {
            this._fail(ERRORS.PERSON_LEFT, true);
          }
        }
        break;

      case 'mv_sub_offset':
        if (typeof msg.offset === 'number' && this.onSubtitleOffset) {
          this.onSubtitleOffset(msg.offset);
        }
        break;

      case 'mv_heartbeat':
        if (this._state.role === 'host' && this._state.phase === PHASES.PREPARING && typeof msg.readyAheadSec === 'number') {
          const prog = Math.min(1, 0.05 + (Math.min(1, msg.readyAheadSec / CONFIG.START_AT_SEC) * 0.95));
          this._patch({ prepareProgress: prog });
        }
        if (
          this._state.role === 'viewer' &&
          this._state.phase === PHASES.PREPARING &&
          !this._lateAnchorApplied &&
          this._prefetcher &&
          this._chunkStore &&
          (msg.phase === PHASES.PLAYING || msg.phase === PHASES.PAUSED) &&
          typeof msg.positionSec === 'number' &&
          msg.positionSec > 2
        ) {
          this._lateAnchorApplied = true;
          const targetByte = Math.floor(msg.positionSec * this._chunkStore.avgBytesPerSec);
          this._prefetcher.seekTo(targetByte, msg.positionSec);
        }
        if (this._syncGate) this._syncGate.handleMessage(msg);
        break;

      case 'mv_clock_ping':
      case 'mv_clock_pong':
      case 'mv_play':
      case 'mv_pause':
      case 'mv_hold':
      case 'mv_release':
      case 'mv_seek':
      case 'mv_seek_ready':
        if (this._syncGate) this._syncGate.handleMessage(msg);
        break;
    }
  }

  play() {
    if (this._syncGate) this._syncGate.requestPlay();
  }

  pause() {
    if (this._syncGate) this._syncGate.requestPause();
  }

  seek(sec) {
    if (!this._syncGate) return;
    let insideReady = false;
    if (this._state.role === 'host') {
      const cur = this._video.currentTime || 0;
      const remoteAhead = this._syncGate.remote.readyAheadSec || 0;
      const minBack = Math.max(0, cur - Math.max(0, CONFIG.KEEP_BEHIND_SEC - 10));
      const maxAhead = cur + Math.max(0, remoteAhead - CONFIG.SEEK_AT_SEC);
      insideReady = sec >= minBack && sec <= maxAhead;
    } else if (this._chunkStore) {
      const targetByte = this._prefetcher
        ? this._prefetcher.estimateByteForTime(sec)
        : Math.floor(sec * this._chunkStore.avgBytesPerSec);
      insideReady = this._isVideoTimeBuffered(sec, CONFIG.SEEK_AT_SEC) ||
        this._chunkStore.readyAheadSec(targetByte) >= CONFIG.SEEK_AT_SEC;
    }
    this._syncGate.requestSeek(sec, insideReady);
  }

  sendSubtitleOffset(offset) {
    this.sendWS({ type: 'mv_sub_offset', streamId: this._sessionId, offset });
  }

  dismissNonFatalError() {
    if (this._state.error && !this._state.error.fatal) {
      this._patch({ error: undefined });
    }
  }

  hasPendingOffer() {
    return Boolean(this._pendingOffer);
  }

  getDebugInfo() {
    return {
      role: this._state.role,
      phase: this._state.phase,
      sessionId: this._sessionId,
      readyAheadSec: Number((this._state.readyAheadSec || 0).toFixed(2)),
      prepareProgress: Number((this._state.prepareProgress || 0).toFixed(3)),
      clockOffsetMs: this._syncGate ? Math.round(this._syncGate.clockOffsetMs) : 0,
      transport: this._transport ? this._transport.getDebugStats() : null,
      store: this._chunkStore ? {
        presentChunks: this._chunkStore.presentCount,
        totalChunks: this._chunkStore.totalChunks,
        effectiveTargetSec: this._chunkStore.effectiveTargetSec,
      } : null,
      prefetchInFlight: this._prefetcher ? this._prefetcher.inFlight.size : 0,
      hostServedChunks: this._fileServer ? this._fileServer.servedChunks : 0,
      swVerified: this._playbackSource ? this._playbackSource.swVerified : null,
      lastPlaybackError: this._lastPlaybackError,
    };
  }

  async _fail(code, fatal = true) {
    this._patch({
      phase: fatal ? PHASES.FAILED : this._state.phase,
      error: { code, fatal },
      countdown: null,
    });
    if (fatal) {
      await this._teardownTransportAndMedia();
    }
  }

  async _wipeStorageKeepSummary() {
    this._releaseWakeLock();
    clearInterval(this._holdCheckTimer);
    this._holdCheckTimer = null;
    this._holdReadySince = 0;
    if (this._prefetcher) {
      this._prefetcher.stop();
      this._prefetcher = null;
    }
    if (this._fileServer) {
      this._fileServer.stop();
      this._fileServer = null;
    }
    if (this._playbackSource) {
      await this._playbackSource.destroy();
      this._playbackSource = null;
    }
    if (this._chunkStore) {
      await this._chunkStore.wipe();
      this._chunkStore = null;
    }
    try {
      sessionStorage.removeItem('snuggle_mv_active_stream');
    } catch (_) {}
  }

  async _teardownTransportAndMedia() {
    this._releaseWakeLock();
    clearInterval(this._holdCheckTimer);
    this._holdCheckTimer = null;
    this._holdReadySince = 0;
    this._lastStreamMeta = null;
    this._mediaRecoverCount = 0;
    if (this._syncGate) {
      this._syncGate.stop();
      this._syncGate = null;
    }
    if (this._prefetcher) {
      this._prefetcher.stop();
      this._prefetcher = null;
    }
    if (this._fileServer) {
      this._fileServer.stop();
      this._fileServer = null;
    }
    if (this._transport) {
      this._transport.close();
      this._transport = null;
    }
    if (this._playbackSource) {
      await this._playbackSource.destroy();
      this._playbackSource = null;
    }
    if (this._chunkStore) {
      await this._chunkStore.wipe();
      this._chunkStore = null;
    }
    if (this._hostBlobUrl) {
      try { URL.revokeObjectURL(this._hostBlobUrl); } catch (_) {}
      this._hostBlobUrl = null;
    }
    if (this._viewerBlobUrl) {
      try { URL.revokeObjectURL(this._viewerBlobUrl); } catch (_) {}
      this._viewerBlobUrl = null;
    }
    this._attachingStream = false;
    try {
      this._video.pause();
      this._video.removeAttribute('src');
      this._video.load();
    } catch (_) {}
  }

  async leave(notifyPeer = true) {
    if (notifyPeer && this._sessionId) {
      const type = this._state.phase === PHASES.OFFERING && this._state.role === 'host'
        ? 'mv_offer_clear'
        : 'mv_leave';
      this.sendWS({ type, streamId: this._sessionId });
    }
    try {
      sessionStorage.removeItem('snuggle_mv_active_stream');
    } catch (_) {}

    await this._teardownTransportAndMedia();
    this._sessionId = null;
    this._hostFile = null;
    this._pendingOffer = null;
    this._manifest = null;
    this._patch({
      role: 'viewer',
      phase: PHASES.IDLE,
      movie: undefined,
      prepareProgress: 0,
      readyAheadSec: 0,
      holdCause: undefined,
      connection: 'good',
      error: undefined,
      countdown: null,
    });
  }

  async destroy() {
    if (this._cleanedUp) return;
    this._cleanedUp = true;
    await this.leave(false);
    for (const fn of this._boundCleanups) {
      try { fn(); } catch (_) {}
    }
    this._boundCleanups = [];
  }

  async _requestWakeLock() {
    clearTimeout(this._wakePauseTimer);
    this._wakePauseTimer = null;
    try {
      if (navigator.wakeLock && !this._wakeLock && document.visibilityState === 'visible') {
        this._wakeLock = await navigator.wakeLock.request('screen');
        this._wakeLock.addEventListener('release', () => { this._wakeLock = null; });
      }
    } catch (_) {}
  }

  _scheduleWakeLockPauseRelease() {
    if (!this._wakeLock || this._wakePauseTimer) return;
    this._wakePauseTimer = setTimeout(() => {
      this._wakePauseTimer = null;
      this._releaseWakeLock();
    }, CONFIG.WAKELOCK_PAUSE_RELEASE_MS);
  }

  async _releaseWakeLock() {
    clearTimeout(this._wakePauseTimer);
    this._wakePauseTimer = null;
    try {
      if (this._wakeLock) {
        await this._wakeLock.release();
        this._wakeLock = null;
      }
    } catch (_) {}
  }
}
