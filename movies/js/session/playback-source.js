/* =============================================
   SNUGGLE — Viewer Playback Source (Service Worker Bridge)
   Registers /movies/sw.js, keeps it updated on session metadata,
   wakes it as chunks arrive, and reports slow reads / playback cursor.
   ============================================= */

import { CONFIG } from './config.js';

export async function ensureServiceWorkerReady(timeoutMs = 3500) {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new Error('Service workers unavailable');
  }
  const registration = await navigator.serviceWorker.register('/movies/sw.js', { scope: '/movies/' });
  try { await registration.update(); } catch (_) {}
  await navigator.serviceWorker.ready;

  if (!navigator.serviceWorker.controller) {
    const activeSw = registration.active || navigator.serviceWorker.controller;
    if (activeSw) {
      try { activeSw.postMessage({ t: 'sw_claim' }); } catch (_) {}
    }
    await new Promise((resolve) => {
      if (navigator.serviceWorker.controller) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        navigator.serviceWorker.removeEventListener('controllerchange', onCtrl);
        resolve();
      };
      const onCtrl = () => {
        if (navigator.serviceWorker.controller) finish();
      };
      const poll = setInterval(() => {
        if (navigator.serviceWorker.controller) finish();
      }, 45);
      const timer = setTimeout(finish, timeoutMs);
      navigator.serviceWorker.addEventListener('controllerchange', onCtrl);
    });
  }
  return registration;
}

export class PlaybackSource {
  constructor({ sessionId, onNeedChunk, onCursor, onSlowWait }) {
    this.sessionId = sessionId;
    this.onNeedChunk = onNeedChunk;
    this.onCursor = onCursor;
    this.onSlowWait = onSlowWait;

    this.registration = null;
    this.swListener = null;
    this.waitTimers = new Map();
    this.pendingChunks = new Set();
    this.closed = false;
    this.swVerified = false;
  }

  async activate(meta, initialChunks = []) {
    this.registration = await ensureServiceWorkerReady(3500);
    this._bindMessages();

    await this._postToSwWithAck({ t: 'sw_register_session', meta });
    if (Array.isArray(initialChunks) && initialChunks.length > 0) {
      await Promise.all(initialChunks.map(({ chunk, bytes }) => {
        if (!bytes || !bytes.byteLength) return Promise.resolve();
        const copy = bytes.slice();
        return this._postToSwWithAck(
          { t: 'sw_have', sessionId: this.sessionId, chunk, data: copy.buffer },
          [copy.buffer]
        );
      }));
    }

    const url = `/movies/stream/${encodeURIComponent(this.sessionId)}.mp4?t=${Date.now()}`;
    this.swVerified = await this._probeSwInterception(url);
    if (!this.swVerified && this.registration && this.registration.active) {
      await this._postToSwWithAck({ t: 'sw_claim' }, undefined, 800);
      await this._postToSwWithAck({ t: 'sw_register_session', meta }, undefined, 800);
      this.swVerified = await this._probeSwInterception(url);
    }

    return url;
  }

  async _probeSwInterception(url) {
    try {
      const res = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      return res.headers.get('x-snuggle-sw') === '1' && res.ok;
    } catch (_) {
      return false;
    }
  }

  _bindMessages() {
    if (this.swListener) return;
    this.swListener = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.sessionId !== this.sessionId) return;

      if (msg.t === 'sw_need' && Number.isInteger(msg.chunk)) {
        const chunk = msg.chunk;
        this.pendingChunks.add(chunk);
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

  hasPendingWaits() {
    return this.pendingChunks.size > 0 || this.waitTimers.size > 0;
  }

  notifyChunkReady(chunk, bytes = null) {
    this.pendingChunks.delete(chunk);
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

  async _postToSwWithAck(payload, transfer = undefined, timeoutMs = 1500) {
    const target = navigator.serviceWorker.controller ||
      (this.registration && (this.registration.active || this.registration.waiting || this.registration.installing));
    if (!target) return false;
    if (typeof MessageChannel !== 'function') {
      await this._postToSw(payload, transfer);
      return true;
    }
    return new Promise((resolve) => {
      let done = false;
      const mc = new MessageChannel();
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { mc.port1.close(); } catch (_) {}
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      mc.port1.onmessage = () => finish(true);
      try {
        const list = Array.isArray(transfer) ? [...transfer, mc.port2] : [mc.port2];
        target.postMessage(payload, list);
      } catch (_) {
        finish(false);
      }
    });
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
    this.pendingChunks.clear();
    if (this.swListener && 'serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('message', this.swListener);
      this.swListener = null;
    }
    await this._postToSw({ t: 'sw_clear_session', sessionId: this.sessionId });
  }
}
