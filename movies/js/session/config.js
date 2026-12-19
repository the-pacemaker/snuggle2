/* =============================================
   SNUGGLE — Shared Movie Session Configuration
   All tunable constants, enums, and browser capability checks.
   ============================================= */

export const CONFIG = Object.freeze({
  CHUNK_BYTES: 256 * 1024,           // 256 KiB unit of request & storage for snappy seeks
  FRAME_BYTES: 16 * 1024,            // 16 KiB frame on data channel
  BUFFER_TARGET_SEC: 180,            // keep 3 min ready ahead
  QUIET_AFTER_SEC: 60,               // gentle fetching above 60 s ready
  START_AT_SEC: 8,                   // minimum ready before automatic start
  SEEK_AT_SEC: 3,                    // minimum ready before automatic seek resume
  HOLD_BELOW_SEC: 2,                 // hold playback below 2 s ready
  RESUME_AT_SEC: 10,                 // resume at or above 10 s ready
  KEEP_BEHIND_SEC: 45,               // retain ~45 s behind playhead (safe 30 s+ rewind buffer)
  MAX_INFLIGHT: 6,                   // concurrent chunk requests
  MAX_INFLIGHT_QUIET: 3,             // concurrent requests in quiet mode
  BACKPRESSURE_BYTES: 256 * 1024,    // pause host sends above 256 KiB queued
  MAX_SW_RANGE_BYTES: 2 * 1024 * 1024, // cap each 206 response at 2 MiB
  CHUNK_STALL_URGENT_MS: 3500,       // retry stalled urgent/playhead chunk after 3.5 s
  CHUNK_STALL_GAP_MS: 2500,          // retry skipped/out-of-order missing chunk after 2.5 s
  CHUNK_STALL_PREFETCH_MS: 10000,    // retry stalled prefetch chunk after 10 s
  HEARTBEAT_MS: 1000,                // heartbeat interval during active session
  RECONNECT_GRACE_MS: 5000,          // mark reconnecting after 5 s silence
  RECONNECT_FAIL_MS: 60000,          // give up after 60 s disconnect
  HOLD_OVERLAY_DELAY_MS: 250,        // prevent flash on micro-stalls
  SILENT_HOLD_MAX_MS: 60000,         // always resume smoothly without countdown
  STALL_DEBOUNCE_MS: 300,            // ignore waiting events right after seek/play
  WAKELOCK_PAUSE_RELEASE_MS: 300000, // release wake lock after 5 min paused
  SLOW_HOLD_WINDOW_MS: 120000,       // 2 minutes window for slow connection hint
  SLOW_HOLD_COUNT: 3,                // holds inside window before showing hint
  SW_WAIT_HOLD_MS: 1000,             // SW read wait > 1 s requests a hold
  ORPHAN_MAX_AGE_MS: 86400000,       // 24 hours OPFS orphan cleanup threshold
  COUNTDOWN_SEC: 0,                  // immediate synchronized start/resume
  DRIFT_CORRECTION_SEC: 0.75,        // gentle alignment threshold
  OPFS_ROOT_DIR: 'snuggle-stream',   // OPFS root directory name
});

export const PHASES = Object.freeze({
  IDLE: 'idle',
  OFFERING: 'offering',
  PREPARING: 'preparing',
  READY: 'ready',
  PLAYING: 'playing',
  PAUSED: 'paused',
  HOLDING: 'holding',
  SEEKING: 'seeking',
  RECONNECTING: 'reconnecting',
  ENDED: 'ended',
  FAILED: 'failed',
});

export const ERRORS = Object.freeze({
  UNSUPPORTED_FILE: 'unsupported_file',
  UNPLAYABLE_FOR_VIEWER: 'unplayable_for_viewer',
  STORAGE_FULL: 'storage_full',
  BROWSER_UNSUPPORTED: 'browser_unsupported',
  CONNECTION_LOST: 'connection_lost',
  PERSON_LEFT: 'person_left',
  SUBTITLES_UNREADABLE: 'subtitles_unreadable',
});

export function formatRuntime(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0m';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function formatClockTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatMobileDataGb(sizeBytes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return '0.1';
  const gb = sizeBytes / 1e9;
  return gb < 0.1 ? '0.1' : gb.toFixed(1);
}

export function checkStreamSupport(env = typeof window !== 'undefined' ? window : null) {
  if (!env) return { ok: false, reason: 'no_window' };
  const nav = env.navigator || {};
  if (!env.isSecureContext) {
    return { ok: false, reason: 'insecure_context' };
  }
  if (typeof env.RTCPeerConnection !== 'function') {
    return { ok: false, reason: 'no_rtc' };
  }
  if (!('serviceWorker' in nav)) {
    return { ok: false, reason: 'no_service_worker' };
  }
  if (!nav.storage || typeof nav.storage.getDirectory !== 'function') {
    return { ok: false, reason: 'no_opfs' };
  }
  return { ok: true, reason: null };
}
