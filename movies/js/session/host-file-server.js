/* =============================================
   SNUGGLE — Host File Server
   Reads requested chunks lazily via file.slice(),
   prioritizes urgent requests over prefetch requests,
   and respects DataChannel backpressure.
   ============================================= */

import { CONFIG } from './config.js';
import { crc32 } from './crc32.js';
import { packFrame } from './transport.js';

export class HostFileServer {
  constructor({ file, transferId, transport, chunkBytes = CONFIG.CHUNK_BYTES, frameBytes = CONFIG.FRAME_BYTES }) {
    this.file = file;
    this.transferId = transferId >>> 0;
    this.transport = transport;
    this.chunkBytes = chunkBytes;
    this.frameBytes = frameBytes;
    this.totalChunks = Math.ceil(file.size / chunkBytes);

    this.urgentQueue = [];
    this.prefetchQueue = [];
    this.pumping = false;
    this.stopped = false;
    this.activeChunk = -1;
    this.activeUrgent = false;
    this.activeAbort = false;
    this.servedChunks = 0;
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if ((msg.id >>> 0) !== this.transferId) return;

    if (msg.t === 'get') {
      const chunk = Number(msg.chunk);
      if (!Number.isInteger(chunk) || chunk < 0 || chunk >= this.totalChunks) return;
      this.enqueue(chunk, Boolean(msg.urgent));
    } else if (msg.t === 'cancel') {
      if (msg.chunk != null) {
        const target = Number(msg.chunk);
        this.prefetchQueue = this.prefetchQueue.filter((c) => c !== target);
        if (this.activeChunk === target && !this.activeUrgent) {
          this.activeAbort = true;
        }
      } else {
        this.prefetchQueue.length = 0;
        if (this.activeChunk >= 0 && !this.activeUrgent) {
          this.activeAbort = true;
        }
      }
    }
  }

  enqueue(chunk, urgent) {
    if (this.activeChunk === chunk && !this.activeAbort) {
      if (urgent) {
        this.activeUrgent = true;
      }
      return;
    }
    if (urgent) {
      // Remove from prefetch queue if already queued there, promote to urgent
      const pIdx = this.prefetchQueue.indexOf(chunk);
      if (pIdx !== -1) this.prefetchQueue.splice(pIdx, 1);
      if (!this.urgentQueue.includes(chunk)) {
        this.urgentQueue.push(chunk);
      }
    } else {
      if (!this.urgentQueue.includes(chunk) && !this.prefetchQueue.includes(chunk)) {
        this.prefetchQueue.push(chunk);
      }
    }
    this._pump();
  }

  async _pump() {
    if (this.pumping || this.stopped) return;
    this.pumping = true;

    try {
      while (!this.stopped) {
        if (!this.transport.isOpen()) break;

        let chunk = null;
        let urgent = false;
        if (this.urgentQueue.length > 0) {
          chunk = this.urgentQueue.shift();
          urgent = true;
        } else if (this.prefetchQueue.length > 0) {
          chunk = this.prefetchQueue.shift();
        } else {
          break;
        }

        await this._sendChunk(chunk, urgent);
      }
    } finally {
      this.pumping = false;
      if (!this.stopped && this.transport.isOpen() && (this.urgentQueue.length > 0 || this.prefetchQueue.length > 0)) {
        this._pump();
      }
    }
  }

  resume() {
    if (!this.stopped && (this.urgentQueue.length > 0 || this.prefetchQueue.length > 0)) {
      this._pump();
    }
  }

  async _sendChunk(chunk, urgent = false) {
    this.activeChunk = chunk;
    this.activeUrgent = urgent;
    this.activeAbort = false;

    try {
      const start = chunk * this.chunkBytes;
      const end = Math.min(this.file.size, start + this.chunkBytes);
      const slice = this.file.slice(start, end);
      const buf = await slice.arrayBuffer();
      if (this.stopped || this.activeAbort) return;

      const bytes = new Uint8Array(buf);
      const chunkCrc = crc32(bytes);
      const frameCount = Math.max(1, Math.ceil(bytes.byteLength / this.frameBytes));

      for (let frameIdx = 0; frameIdx < frameCount; frameIdx++) {
        if (this.stopped || this.activeAbort) return;
        const canSend = await this.transport.waitForBackpressure();
        if (!canSend || this.stopped || this.activeAbort) return;

        const fStart = frameIdx * this.frameBytes;
        const fEnd = Math.min(bytes.byteLength, fStart + this.frameBytes);
        const payload = bytes.subarray(fStart, fEnd);
        const crc = frameIdx === frameCount - 1 ? chunkCrc : 0;

        const packet = packFrame({
          id: this.transferId,
          chunk,
          frameIdx,
          frameCount,
          crc,
          payload,
        });
        const sent = this.transport.sendFrame(packet);
        if (!sent) {
          if (!this.stopped && !this.activeAbort) {
            if (urgent) {
              if (!this.urgentQueue.includes(chunk)) this.urgentQueue.unshift(chunk);
            } else if (!this.prefetchQueue.includes(chunk)) {
              this.prefetchQueue.unshift(chunk);
            }
          }
          return;
        }
      }

      this.servedChunks += 1;
    } finally {
      this.activeChunk = -1;
      this.activeUrgent = false;
      this.activeAbort = false;
    }
  }

  stop() {
    this.stopped = true;
    this.activeAbort = true;
    this.urgentQueue.length = 0;
    this.prefetchQueue.length = 0;
  }
}
