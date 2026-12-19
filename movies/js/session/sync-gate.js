/* =============================================
   SNUGGLE — Sync Gate
   Turns readiness + playback events into coordinated
   play, pause, hold, release, seek, and reconnect decisions.
   ============================================= */

import { CONFIG, PHASES } from './config.js';

export class SyncGate {
  constructor({ role, autoStart = true, sendSync, onPhaseChange, onCountdown, onApplyPlay, onApplyPause, onApplySeek, onSlowConnection, onConnectionChange, onAuthoritativeState }) {
    this.role = role;
    this.autoStart = autoStart;
    this.sendSync = sendSync;
    this.onPhaseChange = onPhaseChange;
    this.onCountdown = onCountdown;
    this.onApplyPlay = onApplyPlay;
    this.onApplyPause = onApplyPause;
    this.onApplySeek = onApplySeek;
    this.onSlowConnection = onSlowConnection;
    this.onConnectionChange = onConnectionChange;
    this.onAuthoritativeState = onAuthoritativeState;

    this.phase = PHASES.IDLE;
    this.holdCause = null;
    this.connection = 'good';

    this.localPositionSec = 0;
    this.localDurationSec = 0;
    this.localReadyAheadSec = 0;
    this.localWaiting = false;
    this.localVideoReady = false;

    this.remote = {
      phase: PHASES.IDLE,
      positionSec: 0,
      readyAheadSec: 0,
      waiting: false,
      videoReady: false,
      lastHeardAt: 0,
      holdCause: null,
    };

    this.clockOffsetMs = 0; // remoteNow - localNow
    this.clockSamples = [];
    this.seq = 0;
    this.lastSeqSeen = -1;

    this.suppressWaitUntil = 0;
    this.holdStartedAt = 0;
    this.holdTimestamps = [];
    this.slowNotified = false;
    this.seekTargetSec = 0;

    this.heartbeatTimer = null;
    this.clockTimer = null;
    this.countdownTimer = null;
    this.connectionWatchTimer = null;
    this.reconnectStartAt = 0;
    this.stopped = false;
  }

  start() {
    this.stopped = false;
    this.remote.lastHeardAt = Date.now();

    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => this._sendHeartbeat(), CONFIG.HEARTBEAT_MS);

    clearInterval(this.clockTimer);
    this._pingClock();
    this.clockTimer = setInterval(() => this._pingClock(), 15000);

    clearInterval(this.connectionWatchTimer);
    this.connectionWatchTimer = setInterval(() => this._checkConnectionWatchdog(), 1000);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeatTimer);
    clearInterval(this.clockTimer);
    clearInterval(this.connectionWatchTimer);
    clearInterval(this.countdownTimer);
    this.heartbeatTimer = null;
    this.clockTimer = null;
    this.connectionWatchTimer = null;
    this.countdownTimer = null;
  }

  setPhase(nextPhase, holdCause = null) {
    const changed = this.phase !== nextPhase || this.holdCause !== holdCause;
    if (nextPhase === PHASES.PLAYING || nextPhase === PHASES.PAUSED || nextPhase === PHASES.ENDED || nextPhase === PHASES.FAILED || nextPhase === PHASES.IDLE) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.phase = nextPhase;
    this.holdCause = holdCause;
    if (changed) {
      this._sendHeartbeat();
      if (this.onPhaseChange) this.onPhaseChange(this.phase, this.holdCause);
    }
  }

  _setConnection(nextConn) {
    if (this.connection === nextConn) return;
    this.connection = nextConn;
    if (this.onConnectionChange) this.onConnectionChange(nextConn);
  }

  _pingClock() {
    if (this.stopped) return;
    this.sendSync({ type: 'mv_clock_ping', t0: Date.now() });
  }

  _sendHeartbeat() {
    if (this.stopped) return;
    this.sendSync({
      type: 'mv_heartbeat',
      phase: this.phase,
      positionSec: this.localPositionSec,
      readyAheadSec: this.localReadyAheadSec,
      waiting: this.localWaiting,
      videoReady: this.localVideoReady,
      ts: Date.now(),
    });
  }

  updateLocalState({ positionSec, durationSec, readyAheadSec, waiting, videoReady }) {
    let urgentChange = false;
    if (positionSec != null && Number.isFinite(positionSec)) this.localPositionSec = positionSec;
    if (durationSec != null && Number.isFinite(durationSec)) this.localDurationSec = durationSec;
    if (readyAheadSec != null && Number.isFinite(readyAheadSec)) this.localReadyAheadSec = readyAheadSec;
    if (videoReady != null) {
      if (this.localVideoReady !== Boolean(videoReady)) urgentChange = true;
      this.localVideoReady = Boolean(videoReady);
    }
    if (waiting != null) {
      const nextWait = Boolean(waiting);
      if (nextWait !== this.localWaiting) urgentChange = true;
      this.localWaiting = nextWait;
    }

    if (urgentChange) this._sendHeartbeat();
    this._evaluateState();
  }

  onLocalVideoWaiting() {
    if (this.stopped) return;
    if (Date.now() < this.suppressWaitUntil) return; // 300ms debounce after seek/resume
    if (this.phase !== PHASES.PLAYING) return;
    this.localWaiting = true;
    this._enterLocalHold();
  }

  onLocalVideoPlaying() {
    if (this.stopped) return;
    if (this.localWaiting) {
      this.localWaiting = false;
      this._sendHeartbeat();
    }
    this._evaluateState();
  }

  onLocalVideoEnded() {
    if (this.stopped) return;
    clearInterval(this.countdownTimer);
    this.countdownTimer = null;
    if (this.onCountdown) this.onCountdown(null);
    this.setPhase(PHASES.ENDED);
  }

  onTransportState(state) {
    if (this.stopped) return;
    if (state === 'reconnecting') {
      if (!this.reconnectStartAt) this.reconnectStartAt = Date.now();
      this._setConnection('reconnecting');
    } else if (state === 'open') {
      this.reconnectStartAt = 0;
      this.remote.lastHeardAt = Date.now();
      this._setConnection(this.slowNotified ? 'slow' : 'good');
    }
  }

  _checkConnectionWatchdog() {
    if (this.stopped) return;
    if (this.phase === PHASES.IDLE || this.phase === PHASES.OFFERING || this.phase === PHASES.ENDED || this.phase === PHASES.FAILED) {
      return;
    }
    const silentMs = Date.now() - (this.remote.lastHeardAt || Date.now());
    if (silentMs >= CONFIG.RECONNECT_GRACE_MS) {
      if (!this.reconnectStartAt) this.reconnectStartAt = Date.now();
      this._setConnection('reconnecting');
      if (this.phase === PHASES.PREPARING || this.phase === PHASES.SEEKING) {
        this.setPhase(PHASES.RECONNECTING);
      }
      if (Date.now() - this.reconnectStartAt >= CONFIG.RECONNECT_FAIL_MS) {
        if (this.onConnectionChange) this.onConnectionChange('lost');
      }
    }
  }

  _isNearEnd(posSec, thresholdSec) {
    return this.localDurationSec > 0 && (this.localDurationSec - posSec) <= thresholdSec;
  }

  _hasEnoughReady(readySec, posSec, minSec) {
    return readySec >= minSec || this._isNearEnd(posSec, minSec);
  }

  _canBothStart() {
    if (!this.localVideoReady || !this.remote.videoReady) return false;
    const localOk = this._hasEnoughReady(this.localReadyAheadSec, this.localPositionSec, CONFIG.START_AT_SEC);
    const remoteOk = this._hasEnoughReady(this.remote.readyAheadSec, this.remote.positionSec, CONFIG.START_AT_SEC);
    return localOk && remoteOk;
  }

  _canBothResume() {
    if (this.localWaiting || this.remote.waiting) return false;
    const localOk = this._hasEnoughReady(this.localReadyAheadSec, this.localPositionSec, CONFIG.RESUME_AT_SEC);
    const remoteOk = this._hasEnoughReady(this.remote.readyAheadSec, this.remote.positionSec, CONFIG.RESUME_AT_SEC);
    return localOk && remoteOk;
  }

  _evaluateState() {
    if (this.stopped) return;

    // Preparing -> Ready (or catch up to active playback for late joiner/reloader, or auto-start)
    if (this.phase === PHASES.PREPARING && this._canBothStart()) {
      if (this.role === 'viewer' && (this.remote.phase === PHASES.PLAYING || this.remote.phase === PHASES.PAUSED)) {
        const target = this.remote.positionSec || 0;
        this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
        if (this.onApplySeek) this.onApplySeek(target);
        this.setPhase(this.remote.phase);
        if (this.remote.phase === PHASES.PLAYING && this.onApplyPlay) {
          this.onApplyPlay(target);
        }
        return;
      }
      this.setPhase(PHASES.READY);
      if (this.role === 'host' && this.autoStart && !this.countdownTimer) {
        this.requestPlay(true);
      }
      return;
    }

    // Seeking -> Ready to resume immediately when target has >= SEEK_AT_SEC ready
    if (this.phase === PHASES.SEEKING && this.role === 'host') {
      const seekMin = CONFIG.SEEK_AT_SEC || CONFIG.START_AT_SEC;
      const localOk = this._hasEnoughReady(this.localReadyAheadSec, this.seekTargetSec, seekMin);
      const remoteOk = this._hasEnoughReady(this.remote.readyAheadSec, this.seekTargetSec, seekMin);
      if (localOk && remoteOk && this.localVideoReady && this.remote.videoReady && !this.countdownTimer) {
        this._broadcastRelease(this.seekTargetSec, true);
      }
      return;
    }

    // Playing -> Hold if local device runs below HOLD_BELOW_SEC
    if (this.phase === PHASES.PLAYING) {
      if (this.role === 'viewer' && !this._hasEnoughReady(this.localReadyAheadSec, this.localPositionSec, CONFIG.HOLD_BELOW_SEC)) {
        this._enterLocalHold();
        return;
      }
    }

    // Holding -> Release when both devices recover to RESUME_AT_SEC
    if (this.phase === PHASES.HOLDING) {
      // Double hold tracking: if local is still low, keep cause as 'me'
      const localLagging = this.localWaiting ||
        (this.role === 'viewer' && !this._hasEnoughReady(this.localReadyAheadSec, this.localPositionSec, CONFIG.RESUME_AT_SEC));
      if (localLagging && this.holdCause !== 'me') {
        this.holdCause = 'me';
        if (this.onPhaseChange) this.onPhaseChange(this.phase, this.holdCause);
      }

      if (this.role === 'host' && this._canBothResume() && !this.countdownTimer) {
        const elapsed = Date.now() - this.holdStartedAt;
        const silent = elapsed < CONFIG.SILENT_HOLD_MAX_MS;
        this._broadcastRelease(this.localPositionSec, silent);
      }
    }
  }

  _recordHoldEvent() {
    const now = Date.now();
    this.holdTimestamps = this.holdTimestamps.filter((t) => (now - t) <= CONFIG.SLOW_HOLD_WINDOW_MS);
    this.holdTimestamps.push(now);
    if (!this.slowNotified && this.holdTimestamps.length >= CONFIG.SLOW_HOLD_COUNT) {
      this.slowNotified = true;
      if (this.connection !== 'reconnecting') this._setConnection('slow');
      if (this.onSlowConnection) this.onSlowConnection();
    }
  }

  _enterLocalHold() {
    if (this.phase === PHASES.HOLDING) return;
    clearInterval(this.countdownTimer);
    this.countdownTimer = null;
    this.holdStartedAt = Date.now();
    this._recordHoldEvent();
    this.setPhase(PHASES.HOLDING, 'me');
    if (this.onApplyPause) this.onApplyPause(this.localPositionSec);
    this.sendSync({
      type: 'mv_hold',
      cause: 'me',
      positionSec: this.localPositionSec,
      seq: ++this.seq,
    });
  }

  // User actions (allowed by either host or viewer when playing/paused)
  requestPlay(auto = false) {
    if (this.stopped) return;
    if (this.phase === PHASES.READY) {
      if (this.role !== 'host' || !this._canBothStart()) return;
      const withCountdown = !auto && CONFIG.COUNTDOWN_SEC > 0;
      const leadMs = withCountdown ? (CONFIG.COUNTDOWN_SEC * 1000) : 250;
      const targetTimeMs = Date.now() + leadMs;
      const seq = ++this.seq;
      this.sendSync({ type: 'mv_play', targetTimeMs, positionSec: 0, seq, withCountdown });
      this._schedulePlayAt(targetTimeMs, 0, withCountdown);
      return;
    }
    if (this.phase === PHASES.PAUSED) {
      const targetTimeMs = Date.now() + 250;
      const seq = ++this.seq;
      this.sendSync({ type: 'mv_play', targetTimeMs, positionSec: this.localPositionSec, seq, withCountdown: false });
      this._schedulePlayAt(targetTimeMs, this.localPositionSec, false);
    }
  }

  requestPause() {
    if (this.stopped) return;
    if (this.phase !== PHASES.PLAYING && this.phase !== PHASES.HOLDING) return;
    clearInterval(this.countdownTimer);
    this.countdownTimer = null;
    if (this.onCountdown) this.onCountdown(null);
    this.setPhase(PHASES.PAUSED);
    if (this.onApplyPause) this.onApplyPause(this.localPositionSec);
    this.sendSync({ type: 'mv_pause', positionSec: this.localPositionSec, seq: ++this.seq });
  }

  requestSeek(targetSec, isInsideReady) {
    if (this.stopped) return;
    const clamped = Math.max(0, this.localDurationSec ? Math.min(this.localDurationSec, targetSec) : targetSec);
    this.seekTargetSec = clamped;
    this.localWaiting = false;

    if (isInsideReady) {
      this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
      this.localPositionSec = clamped;
      if (this.onApplySeek) this.onApplySeek(clamped);
      this.sendSync({ type: 'mv_seek', positionSec: clamped, buffering: false, seq: ++this.seq });
      if (this.phase === PHASES.HOLDING) {
        this._evaluateState();
      }
    } else {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
      if (this.onCountdown) this.onCountdown(null);
      this.localVideoReady = false;
      this.remote.videoReady = false;
      this.localPositionSec = clamped;
      this.setPhase(PHASES.SEEKING);
      if (this.onApplyPause) this.onApplyPause(clamped);
      if (this.onApplySeek) this.onApplySeek(clamped);
      this.sendSync({ type: 'mv_seek', positionSec: clamped, buffering: true, seq: ++this.seq });
    }
  }

  _broadcastRelease(positionSec, silent) {
    const useCountdown = !silent && CONFIG.COUNTDOWN_SEC > 0;
    const delayMs = useCountdown ? (CONFIG.COUNTDOWN_SEC * 1000) : 200;
    const targetTimeMs = Date.now() + delayMs;
    const seq = ++this.seq;
    this.sendSync({ type: 'mv_release', targetTimeMs, positionSec, silent: !useCountdown, seq });
    this._scheduleReleaseAt(targetTimeMs, positionSec, !useCountdown);
  }

  _schedulePlayAt(localTargetMs, positionSec, withCountdown) {
    clearInterval(this.countdownTimer);
    this.countdownTimer = null;

    const tick = () => {
      if (this.stopped) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        return;
      }
      const remMs = localTargetMs - Date.now();
      if (remMs <= 20) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        if (this.onCountdown) this.onCountdown(null);
        this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
        this.setPhase(PHASES.PLAYING);
        if (this.onApplyPlay) this.onApplyPlay(positionSec);
      } else if (withCountdown && this.onCountdown) {
        this.onCountdown(Math.ceil(remMs / 1000));
      }
    };

    tick();
    this.countdownTimer = setInterval(tick, 100);
  }

  _scheduleReleaseAt(localTargetMs, positionSec, silent) {
    clearInterval(this.countdownTimer);
    this.countdownTimer = null;

    const tick = () => {
      if (this.stopped) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        return;
      }
      const remMs = localTargetMs - Date.now();
      if (remMs <= 20) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        if (this.onCountdown) this.onCountdown(null);
        this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
        this.setPhase(PHASES.PLAYING);
        if (this.onApplyPlay) this.onApplyPlay(positionSec);
      } else if (!silent && this.onCountdown) {
        this.onCountdown(Math.ceil(remMs / 1000));
      }
    };

    tick();
    this.countdownTimer = setInterval(tick, 100);
  }

  _toLocalTimeMs(remoteTargetMs) {
    const rawLocal = remoteTargetMs - this.clockOffsetMs;
    const diff = rawLocal - Date.now();
    // Clamp reasonable bounds so sudden clock drift never hangs
    if (diff < 150) return Date.now() + 200;
    if (diff > 4500) return Date.now() + 3000;
    return rawLocal;
  }

  handleMessage(msg) {
    if (this.stopped || !msg || typeof msg !== 'object') return;
    this.remote.lastHeardAt = Date.now();

    if (this.connection === 'reconnecting') {
      this.reconnectStartAt = 0;
      this._setConnection(this.slowNotified ? 'slow' : 'good');
      if (this.onAuthoritativeState) {
        this.onAuthoritativeState({
          phase: this.phase,
          positionSec: this.localPositionSec,
        });
      }
    }

    switch (msg.type) {
      case 'mv_clock_ping':
        this.sendSync({ type: 'mv_clock_pong', t0: msg.t0, t1: Date.now() });
        break;

      case 'mv_clock_pong': {
        const rtt = Math.max(0, Date.now() - (msg.t0 || Date.now()));
        if (rtt < 4000 && typeof msg.t1 === 'number') {
          const sample = msg.t1 - (msg.t0 + rtt / 2);
          this.clockSamples.push(sample);
          if (this.clockSamples.length > 5) this.clockSamples.shift();
          const sorted = [...this.clockSamples].sort((a, b) => a - b);
          this.clockOffsetMs = sorted[Math.floor(sorted.length / 2)];
        }
        break;
      }

      case 'mv_heartbeat': {
        this.remote.phase = msg.phase || this.remote.phase;
        if (typeof msg.positionSec === 'number') this.remote.positionSec = msg.positionSec;
        if (typeof msg.readyAheadSec === 'number') this.remote.readyAheadSec = msg.readyAheadSec;
        if (typeof msg.waiting === 'boolean') this.remote.waiting = msg.waiting;
        if (typeof msg.videoReady === 'boolean') this.remote.videoReady = msg.videoReady;

        // Reconnect realignment: if host is playing/paused while viewer returned in preparing/reconnecting
        if (this.phase === PHASES.RECONNECTING && (this.remote.phase === PHASES.PLAYING || this.remote.phase === PHASES.PAUSED)) {
          if (this.onApplySeek) this.onApplySeek(this.remote.positionSec);
          this.setPhase(this.remote.phase);
          if (this.remote.phase === PHASES.PLAYING && this.onApplyPlay) this.onApplyPlay(this.remote.positionSec);
          break;
        }

        // Gentle drift correction while both are playing
        if (
          this.role === 'viewer' &&
          this.phase === PHASES.PLAYING &&
          this.remote.phase === PHASES.PLAYING &&
          Date.now() >= this.suppressWaitUntil &&
          Math.abs(this.localPositionSec - this.remote.positionSec) > CONFIG.DRIFT_CORRECTION_SEC
        ) {
          this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
          if (this.onApplySeek) this.onApplySeek(this.remote.positionSec);
        }

        this._evaluateState();
        break;
      }

      case 'mv_play': {
        const localTargetMs = this._toLocalTimeMs(msg.targetTimeMs || (Date.now() + 3000));
        this._schedulePlayAt(localTargetMs, msg.positionSec || 0, Boolean(msg.withCountdown));
        break;
      }

      case 'mv_pause': {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
        if (this.onCountdown) this.onCountdown(null);
        this.setPhase(PHASES.PAUSED);
        if (this.onApplyPause) this.onApplyPause(msg.positionSec);
        break;
      }

      case 'mv_hold': {
        this.holdStartedAt = Date.now();
        this._recordHoldEvent();
        const cause = this.localWaiting ? 'me' : 'other';
        this.setPhase(PHASES.HOLDING, cause);
        if (this.onApplyPause) this.onApplyPause(msg.positionSec);
        break;
      }

      case 'mv_release': {
        const localTargetMs = this._toLocalTimeMs(msg.targetTimeMs || (Date.now() + 1000));
        this._scheduleReleaseAt(localTargetMs, msg.positionSec || this.localPositionSec, Boolean(msg.silent));
        break;
      }

      case 'mv_seek': {
        const pos = typeof msg.positionSec === 'number' ? msg.positionSec : 0;
        this.seekTargetSec = pos;
        this.suppressWaitUntil = Date.now() + CONFIG.STALL_DEBOUNCE_MS;
        this.localWaiting = false;
        if (msg.buffering) {
          clearInterval(this.countdownTimer);
          this.countdownTimer = null;
          if (this.onCountdown) this.onCountdown(null);
          this.localVideoReady = false;
          this.remote.videoReady = false;
          this.localPositionSec = pos;
          this.setPhase(PHASES.SEEKING);
          if (this.onApplyPause) this.onApplyPause(pos);
          if (this.onApplySeek) this.onApplySeek(pos);
        } else {
          this.localPositionSec = pos;
          if (this.onApplySeek) this.onApplySeek(pos);
          if (this.phase === PHASES.HOLDING) {
            this._evaluateState();
          }
        }
        break;
      }

      case 'mv_seek_ready': {
        if (typeof msg.readyAheadSec === 'number') this.remote.readyAheadSec = msg.readyAheadSec;
        this.remote.videoReady = true;
        if (this.phase === PHASES.SEEKING && this.role === 'host') {
          this._evaluateState();
        }
        break;
      }

      case 'mv_end': {
        this.onLocalVideoEnded();
        break;
      }
    }
  }
}
