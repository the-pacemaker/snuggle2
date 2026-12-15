/* =============================================
   SNUGGLE — Scripted FakeSession (?demo=1)
   Implements WatchSession cleanly so every phase, role,
   hold, jump, reconnect, and error state can be exercised
   in the browser without a second device.
   ============================================= */

import { PHASES, ERRORS } from './config.js';

export class FakeSession {
  constructor({ video, role = 'host' } = {}) {
    this._video = video || document.createElement('video');
    this._state = {
      role,
      phase: PHASES.IDLE,
      movie: {
        title: 'Midnight Rain',
        durationSec: 6420,
        sizeBytes: 1_540_000_000,
        posterUrl: FakeSession.makeSamplePoster(),
        hasSubtitles: true,
      },
      me: { name: 'You' },
      other: { name: 'Your friend', present: true },
      prepareProgress: 0,
      readyAheadSec: 0,
      holdCause: undefined,
      connection: 'good',
      error: undefined,
      countdown: null,
      seekTargetSec: 4350,
    };

    this._listeners = new Set();
    this.view = {
      get: () => ({ ...this._state }),
      subscribe: (fn) => {
        this._listeners.add(fn);
        fn({ ...this._state });
        return () => this._listeners.delete(fn);
      },
    };
  }

  static makeSamplePoster() {
    try {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 360;
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, 640, 360);
      g.addColorStop(0, '#4f3514');
      g.addColorStop(0.6, '#876a4b');
      g.addColorStop(1, '#3c280d');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 640, 360);
      ctx.fillStyle = 'rgba(244, 162, 97, 0.25)';
      ctx.beginPath();
      ctx.arc(470, 110, 95, 0, Math.PI * 2);
      ctx.fill();
      return c.toDataURL('image/jpeg', 0.8);
    } catch (_) {
      return '';
    }
  }

  get video() { return this._video; }

  _emit(patch) {
    this._state = { ...this._state, ...patch };
    const snap = { ...this._state };
    for (const fn of this._listeners) fn(snap);
  }

  setScenario(patch) {
    this._emit(patch);
  }

  async host() {
    this._emit({ role: 'host', phase: PHASES.OFFERING, error: undefined });
  }

  async join() {
    this._emit({ role: 'viewer', phase: PHASES.PREPARING, prepareProgress: 0.45, error: undefined });
  }

  play() {
    this._emit({ phase: PHASES.PLAYING, countdown: null, holdCause: undefined });
  }

  pause() {
    this._emit({ phase: PHASES.PAUSED });
  }

  seek(sec) {
    this._emit({ phase: PHASES.SEEKING, seekTargetSec: sec });
  }

  dismissNonFatalError() {
    this._emit({ error: undefined });
  }

  hasPendingOffer() {
    return this._state.role === 'viewer' && this._state.phase === PHASES.OFFERING;
  }

  getDebugInfo() {
    return { demo: true, phase: this._state.phase, role: this._state.role };
  }

  async leave() {
    this._emit({ phase: PHASES.IDLE, error: undefined, countdown: null });
  }

  async destroy() {
    this._listeners.clear();
  }
}

export const DEMO_STATES = [
  { label: 'Host · Offering', patch: { role: 'host', phase: PHASES.OFFERING, error: undefined, countdown: null } },
  { label: 'Viewer · Invitation', patch: { role: 'viewer', phase: PHASES.OFFERING, error: undefined, countdown: null } },
  { label: 'Host · Preparing (62%)', patch: { role: 'host', phase: PHASES.PREPARING, prepareProgress: 0.62, error: undefined, countdown: null } },
  { label: 'Viewer · Preparing (62%)', patch: { role: 'viewer', phase: PHASES.PREPARING, prepareProgress: 0.62, error: undefined, countdown: null } },
  { label: 'Host · Ready', patch: { role: 'host', phase: PHASES.READY, prepareProgress: 1, countdown: null, error: undefined } },
  { label: 'Viewer · Ready', patch: { role: 'viewer', phase: PHASES.READY, prepareProgress: 1, countdown: null, error: undefined } },
  { label: 'Countdown (3)', patch: { role: 'host', phase: PHASES.READY, countdown: 3, error: undefined } },
  { label: 'Holding (Other)', patch: { role: 'host', phase: PHASES.HOLDING, holdCause: 'other', countdown: null, error: undefined } },
  { label: 'Holding (Me)', patch: { role: 'viewer', phase: PHASES.HOLDING, holdCause: 'me', countdown: null, error: undefined } },
  { label: 'Jumping', patch: { role: 'viewer', phase: PHASES.SEEKING, seekTargetSec: 4350, countdown: null, error: undefined } },
  { label: 'Reconnecting', patch: { role: 'viewer', phase: PHASES.RECONNECTING, connection: 'reconnecting', error: undefined } },
  { label: 'Ended', patch: { role: 'host', phase: PHASES.ENDED, error: undefined } },
  { label: 'Error · Storage Full', patch: { role: 'viewer', phase: PHASES.FAILED, error: { code: ERRORS.STORAGE_FULL, fatal: true } } },
  { label: 'Error · Unsupported File', patch: { role: 'host', phase: PHASES.FAILED, error: { code: ERRORS.UNSUPPORTED_FILE, fatal: true } } },
];
