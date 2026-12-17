/* =============================================
   SNUGGLE — Public Session Boundary (movies/js/session/index.js)
   UI modules import ONLY from this file.
   ============================================= */

import { StreamSession } from './stream-session.js';
import { FakeSession, DEMO_STATES } from './fake-session.js';
export { ensureServiceWorkerReady } from './playback-source.js';

export {
  CONFIG,
  PHASES,
  ERRORS,
  formatRuntime,
  formatClockTime,
  formatMobileDataGb,
  checkStreamSupport,
} from './config.js';

export {
  MODE_COPY,
  WAITING_COPY,
  BANNERS,
  PRESENCE_LABELS,
  getDataNote,
  getErrorCopy,
  getPhaseCopy,
  findBannedTerm,
  BANNED_TERMS,
} from './copy.js';

export { StreamSession, FakeSession, DEMO_STATES };

export function createStreamSession(options) {
  return new StreamSession(options);
}

export function createFakeSession(options) {
  return new FakeSession(options);
}
