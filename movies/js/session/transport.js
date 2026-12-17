/* =============================================
   SNUGGLE — WebRTC DataChannel Transport
   Two reliable ordered channels:
     - ctl  : JSON control messages
     - data : binary frames [u32 id][u32 chunk][u32 frameIdx][u32 frameCount][u32 crc32][payload]
   Uses isolated mv_signal messages so room-shell video call WebRTC never collides.
   ============================================= */

import { CONFIG } from './config.js';

export const FRAME_HEADER_BYTES = 20;

const FALLBACK_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

export function packFrame({ id, chunk, frameIdx, frameCount, crc, payload }) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const out = new Uint8Array(FRAME_HEADER_BYTES + bytes.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, id >>> 0);
  view.setUint32(4, chunk >>> 0);
  view.setUint32(8, frameIdx >>> 0);
  view.setUint32(12, frameCount >>> 0);
  view.setUint32(16, crc >>> 0);
  out.set(bytes, FRAME_HEADER_BYTES);
  return out;
}

export function unpackFrame(buffer) {
  if (!buffer || buffer.byteLength < FRAME_HEADER_BYTES) {
    throw new Error('Malformed binary frame');
  }
  const view = new DataView(buffer);
  const id = view.getUint32(0);
  const chunk = view.getUint32(4);
  const frameIdx = view.getUint32(8);
  const frameCount = view.getUint32(12);
  const crc = view.getUint32(16);
  const payload = new Uint8Array(buffer, FRAME_HEADER_BYTES);
  return { id, chunk, frameIdx, frameCount, crc, payload };
}

export class Transport {
  constructor({ role, sendSignal }) {
    this.role = role; // 'host' | 'viewer'
    this.isPolite = role === 'viewer';
    this.sendSignal = sendSignal;

    this.pc = null;
    this.ctl = null;
    this.data = null;
    this.iceServers = FALLBACK_ICE_SERVERS;

    this.makingOffer = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.iceQueue = [];
    this.closed = false;
    this.restartTimer = null;
    this._startPromise = null;
    this._signalChain = Promise.resolve();

    this._ctlListeners = new Set();
    this._frameListeners = new Set();
    this._stateListeners = new Set();
    this._openListeners = new Set();
    this._openNotified = false;

    this.stats = {
      bytesSent: 0,
      bytesReceived: 0,
      framesSent: 0,
      framesReceived: 0,
      restarts: 0,
      lastState: 'idle',
    };
  }

  onCtl(fn) { this._ctlListeners.add(fn); return () => this._ctlListeners.delete(fn); }
  onFrame(fn) { this._frameListeners.add(fn); return () => this._frameListeners.delete(fn); }
  onState(fn) { this._stateListeners.add(fn); return () => this._stateListeners.delete(fn); }
  onOpen(fn) { this._openListeners.add(fn); return () => this._openListeners.delete(fn); }

  _emitState(state) {
    if (this.stats.lastState === state) return;
    this.stats.lastState = state;
    for (const fn of this._stateListeners) {
      try { fn(state); } catch (_) {}
    }
  }

  _checkOpen() {
    const bothOpen =
      this.ctl && this.ctl.readyState === 'open' &&
      this.data && this.data.readyState === 'open';
    if (bothOpen && !this._openNotified) {
      this._openNotified = true;
      this._emitState('open');
      for (const fn of this._openListeners) {
        try { fn(); } catch (_) {}
      }
    }
  }

  async start() {
    if (this.closed) return;
    if (this._startPromise) return this._startPromise;
    this._startPromise = (async () => {
      try {
        const res = await fetch('/api/ice-servers');
        if (res.ok) {
          const json = await res.json();
          if (Array.isArray(json && json.iceServers) && json.iceServers.length > 0) {
            this.iceServers = json.iceServers;
          }
        }
      } catch (_) {}

      if (this.closed) return;
      if (!this.pc) this._createPeerConnection();

      if (this.role === 'host') {
        const ctl = this.pc.createDataChannel('ctl', { ordered: true });
        const data = this.pc.createDataChannel('data', { ordered: true });
        this._attachCtl(ctl);
        this._attachData(data);
        await this._makeOffer(false);
      }
    })();
    return this._startPromise;
  }

  _createPeerConnection() {
    if (this.pc) {
      try { this.pc.close(); } catch (_) {}
    }
    this._openNotified = false;
    this.iceQueue = [];
    this.makingOffer = false;
    this.ignoreOffer = false;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    this.pc = pc;
    this._emitState('connecting');

    pc.onicecandidate = (e) => {
      if (e.candidate && !this.closed) {
        this.sendSignal({ kind: 'ice', candidate: e.candidate });
      }
    };

    pc.onnegotiationneeded = async () => {
      if (this.role !== 'host' || this.closed) return;
      await this._makeOffer(false);
    };

    pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        if (this._openNotified) this._emitState('open');
      } else if (st === 'disconnected') {
        this._emitState('reconnecting');
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
          if (!this.closed && pc.iceConnectionState === 'disconnected') {
            this.restartIce();
          }
        }, 2500);
      } else if (st === 'failed') {
        this._emitState('reconnecting');
        this.restartIce();
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (pc.connectionState === 'failed') {
        this._emitState('reconnecting');
        this.restartIce();
      }
    };

    pc.ondatachannel = (event) => {
      const ch = event.channel;
      if (!ch) return;
      if (ch.label === 'ctl') this._attachCtl(ch);
      else if (ch.label === 'data') this._attachData(ch);
    };
  }

  _attachCtl(ch) {
    this.ctl = ch;
    ch.onopen = () => this._checkOpen();
    ch.onclose = () => {
      this._openNotified = false;
      if (!this.closed) this._emitState('reconnecting');
    };
    ch.onerror = () => {
      if (!this.closed) this._emitState('reconnecting');
    };
    ch.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch (_) { return; }
      for (const fn of this._ctlListeners) {
        try { fn(msg); } catch (_) {}
      }
    };
    this._checkOpen();
  }

  _attachData(ch) {
    this.data = ch;
    ch.binaryType = 'arraybuffer';
    try {
      ch.bufferedAmountLowThreshold = Math.floor(CONFIG.BACKPRESSURE_BYTES / 2);
    } catch (_) {}
    ch.onopen = () => this._checkOpen();
    ch.onclose = () => {
      this._openNotified = false;
      if (!this.closed) this._emitState('reconnecting');
    };
    ch.onerror = () => {
      if (!this.closed) this._emitState('reconnecting');
    };
    ch.onmessage = (event) => {
      let buf = event.data;
      if (buf instanceof ArrayBuffer) {
        this._handleBinaryMessage(buf);
      } else if (buf && typeof buf.arrayBuffer === 'function') {
        buf.arrayBuffer().then((ab) => this._handleBinaryMessage(ab)).catch(() => {});
      }
    };
    this._checkOpen();
  }

  _handleBinaryMessage(buf) {
    let frame;
    try {
      frame = unpackFrame(buf);
    } catch (_) {
      return;
    }
    this.stats.bytesReceived += buf.byteLength;
    this.stats.framesReceived += 1;
    for (const fn of this._frameListeners) {
      try { fn(frame); } catch (_) {}
    }
  }

  async _makeOffer(iceRestart) {
    if (!this.pc || this.closed) return;
    try {
      this.makingOffer = true;
      const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      if (this.closed || !this.pc) return;
      await this.pc.setLocalDescription(offer);
      this.sendSignal({ kind: 'offer', description: this.pc.localDescription });
    } catch (_) {
    } finally {
      this.makingOffer = false;
    }
  }

  async restartIce() {
    if (this.closed) return;
    this.stats.restarts += 1;
    if (this.role === 'host') {
      await this._makeOffer(true);
    } else {
      this.sendSignal({ kind: 'restart' });
    }
  }

  handleSignal(msg) {
    if (this.closed || !msg) return Promise.resolve();
    this._signalChain = this._signalChain
      .then(() => this._processSignal(msg))
      .catch(() => {});
    return this._signalChain;
  }

  async _processSignal(msg) {
    if (this.closed || !msg) return;
    if (this._startPromise) {
      try { await this._startPromise; } catch (_) {}
      if (this.closed) return;
    }
    if (!this.pc) this._createPeerConnection();

    if (msg.kind === 'restart') {
      if (this.role === 'host') await this._makeOffer(true);
      return;
    }

    if (msg.kind === 'ice' && msg.candidate) {
      try {
        if (!this.pc.remoteDescription || !this.pc.remoteDescription.type) {
          this.iceQueue.push(msg.candidate);
        } else {
          await this.pc.addIceCandidate(msg.candidate);
        }
      } catch (_) {}
      return;
    }

    if ((msg.kind === 'offer' || msg.kind === 'answer') && msg.description) {
      const desc = msg.description;
      const readyForOffer =
        !this.makingOffer &&
        (this.pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
      const offerCollision = desc.type === 'offer' && !readyForOffer;

      this.ignoreOffer = !this.isPolite && offerCollision;
      if (this.ignoreOffer) return;

      try {
        this.isSettingRemoteAnswerPending = desc.type === 'answer';
        await this.pc.setRemoteDescription(desc);
        this.isSettingRemoteAnswerPending = false;

        while (this.iceQueue.length > 0) {
          const cand = this.iceQueue.shift();
          try { await this.pc.addIceCandidate(cand); } catch (_) {}
        }

        if (desc.type === 'offer') {
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.sendSignal({ kind: 'answer', description: this.pc.localDescription });
        }
      } catch (_) {
        this.isSettingRemoteAnswerPending = false;
      }
    }
  }

  isOpen() {
    return Boolean(
      this.ctl && this.ctl.readyState === 'open' &&
      this.data && this.data.readyState === 'open'
    );
  }

  sendCtl(payload) {
    if (!this.ctl || this.ctl.readyState !== 'open') return false;
    try {
      this.ctl.send(JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  sendFrame(bytes) {
    if (!this.data || this.data.readyState !== 'open') return false;
    try {
      this.data.send(bytes);
      this.stats.bytesSent += bytes.byteLength;
      this.stats.framesSent += 1;
      return true;
    } catch (_) {
      return false;
    }
  }

  async waitForBackpressure() {
    const dc = this.data;
    if (!dc || dc.readyState !== 'open') return false;
    if (dc.bufferedAmount <= CONFIG.BACKPRESSURE_BYTES) return true;

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timeout);
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onClose);
        resolve(ok);
      };
      const onLow = () => done(dc.readyState === 'open');
      const onClose = () => done(false);
      const poll = setInterval(() => {
        if (this.closed || dc.readyState !== 'open') done(false);
        else if (dc.bufferedAmount <= CONFIG.BACKPRESSURE_BYTES / 2) done(true);
      }, 40);
      const timeout = setTimeout(() => done(dc.readyState === 'open'), 15000);
      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onClose);
    });
  }

  getDebugStats() {
    return {
      ...this.stats,
      pcState: this.pc ? this.pc.connectionState : 'none',
      iceState: this.pc ? this.pc.iceConnectionState : 'none',
      ctlState: this.ctl ? this.ctl.readyState : 'none',
      dataState: this.data ? this.data.readyState : 'none',
      bufferedAmount: this.data ? this.data.bufferedAmount : 0,
    };
  }

  close() {
    this.closed = true;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    try { if (this.ctl) this.ctl.close(); } catch (_) {}
    try { if (this.data) this.data.close(); } catch (_) {}
    try { if (this.pc) this.pc.close(); } catch (_) {}
    this.ctl = null;
    this.data = null;
    this.pc = null;
    this._ctlListeners.clear();
    this._frameListeners.clear();
    this._stateListeners.clear();
    this._openListeners.clear();
  }
}
