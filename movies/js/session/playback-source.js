/* =============================================
   SNUGGLE — Viewer Playback Source (Service Worker Bridge)
   Registers /movies/sw.js, keeps it updated on session metadata,
   wakes it as chunks arrive, and reports slow reads / playback cursor.
   ============================================= */

import { CONFIG } from './config.js';

export class PlaybackSource {
  constructor({ sessionId, onNeedChunk, onCursor, onSlowWait }) {
    this.sessionId = sessionId;
    this.onNeedChunk = onNeedChunk;
    this.onCursor = onCursor;
    this.onSlowWait = onSlowWait;

    this.registration = null;
    this.swListener = null;
    this.waitTimers = new Map();
    this.closed = false;
  }

  async activate(meta) {
    if (!('serviceWorker' in navigator)) {
      throw new Error('Service workers unavailable');
    }

    this.registration = await navigator.serviceWorker.register('/movies/sw.js', { scope: '/movies/' });
    await navigator.serviceWorker.ready;

    // Wait briefly for controller if this is first registration on this origin
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          navigator.serviceWorker.removeEventListener('controllerchange', finish);
          resolve();
        };
        const timer = setTimeout(finish, 3000);
        navigator.serviceWorker.addEventListener('controllerchange', finish);
        if (this.registration.active) {
          // clients.claim() may already have taken effect right after ready
          setTimeout(finish, 200);
        }
      });
    }

    this._bindMessages();
    await this._postToSw({ t: 'sw_register_session', meta });

    return `/movies/stream/${encodeURIComponent(this.sessionId)}.mp4?t=${Date.now()}`;
  }

  _bindMessages() {
    if (this.swListener) return;
    this.swListener = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.sessionId !== this.sessionId) return;

      if (msg.t === 'sw_need' && Number.isInteger(msg.chunk)) {
        const chunk = msg.chunk;
        if (!this.waitTimers.has(chunk)) {
          const t = setTimeout(() => {
            this.waitTimers.delete(chunk);
            if (!this.closed && this.onSlowWait) this.onSlowWait(chunk);
          }, CONFIG.SW_WAIT_HOLD_MS);
          this.waitTimers.set(chunk, t);
        }
        if (this.onNeedChunk) this.onNeedChunk(chunk);
      } else if (msg.t === 'sw_cursor' && Number.isFinite(msg.start)) {
        if (this.onCursor) this.onCursor(msg.start);
      }
    };
    navigator.serviceWorker.addEventListener('message', this.swListener);
  }

  notifyChunkReady(chunk, bytes = null) {
    const timer = this.waitTimers.get(chunk);
    if (timer) {
      clearTimeout(timer);
      this.waitTimers.delete(chunk);
    }
    if (bytes && bytes.byteLength > 0) {
      const copy = bytes.slice();
      this._postToSw({ t: 'sw_have', sessionId: this.sessionId, chunk, data: copy.buffer }, [copy.buffer]);
    } else {
      this._postToSw({ t: 'sw_have', sessionId: this.sessionId, chunk });
    }
  }

  async _postToSw(payload, transfer = undefined) {
    const target = navigator.serviceWorker.controller ||
      (this.registration && (this.registration.active || this.registration.waiting || this.registration.installing));
    if (!target) return;
    try {
      if (transfer && transfer.length) target.postMessage(payload, transfer);
      else target.postMessage(payload);
    } catch (_) {}
  }

  async destroy() {
    this.closed = true;
    for (const t of this.waitTimers.values()) clearTimeout(t);
    this.waitTimers.clear();
    if (this.swListener && 'serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('message', this.swListener);
      this.swListener = null;
    }
    await this._postToSw({ t: 'sw_clear_session', sessionId: this.sessionId });
  }
}
