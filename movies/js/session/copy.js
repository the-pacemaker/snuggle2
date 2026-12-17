/* =============================================
   SNUGGLE — Shared Movie Copy Module
   Every user-facing string lives here.
   Copy is warm, plain, anonymous ("your friend"),
   without exclamation marks or technical jargon.
   ============================================= */

import { ERRORS, PHASES, formatClockTime } from './config.js';

export const BANNED_TERMS = Object.freeze([
  'buffer', 'chunk', 'cache', 'stream', 'streaming', 'peer', 'p2p',
  'webrtc', 'relay', 'server', 'bitrate', 'mbps', 'latency', 'packet',
  'sync', 'handshake', 'seeding', 'upload', 'download', 'codec', 'ice',
]);

const BANNED_WORD_RE = new RegExp(
  `\\b(${BANNED_TERMS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'i'
);

export function findBannedTerm(text) {
  if (!text || typeof text !== 'string') return null;
  const match = BANNED_WORD_RE.exec(text);
  return match ? match[1] : null;
}

export const MODE_COPY = Object.freeze({
  heading: 'Choose how to watch',
  subheading: 'Pick one option below, or join when your friend shares a movie.',
  localTitle: 'Both have the movie',
  localDesc: 'Each of you picks the same video file from your own device.',
  localBadge: '',
  sharedTitle: 'Share from one device',
  sharedDesc: 'One of you picks a movie file and both watch it together.',
  sharedBadge: '',
  switchMode: 'Switch mode',
});

export const WAITING_COPY = Object.freeze({
  title: 'Waiting for your friend to pick a movie',
  subtitle: 'Stay here or share one from your own device instead.',
  hostInsteadBtn: 'Share a movie instead',
});

export function getDataNote() {
  return '';
}

export function getErrorCopy(errorCode, role) {
  switch (errorCode) {
    case ERRORS.UNSUPPORTED_FILE:
      return {
        headline: "This video can't be played here",
        support: 'An MP4 file works best.',
        actionLabel: 'Pick another video',
      };
    case ERRORS.UNPLAYABLE_FOR_VIEWER:
      return role === 'host'
        ? {
            headline: "This movie can't play on their device",
            support: 'Try an MP4 file or switch to both-device mode.',
            actionLabel: 'Pick another video',
          }
        : {
            headline: "This movie can't play on your device",
            support: 'An MP4 file works best across phones and browsers.',
            actionLabel: 'Back to options',
          };
    case ERRORS.STORAGE_FULL:
      return {
        headline: "There isn't enough space on your device",
        support: 'Free up a little storage and try joining again.',
        actionLabel: 'Back to options',
      };
    case ERRORS.BROWSER_UNSUPPORTED:
      return {
        headline: "One-device sharing isn't available here",
        support: 'Try the latest Chrome or Safari, or use both-device mode.',
        actionLabel: 'Use both-device mode',
      };
    case ERRORS.CONNECTION_LOST:
      return {
        headline: 'The connection dropped',
        support: 'Check your connection and start again when ready.',
        actionLabel: 'Back to options',
      };
    case ERRORS.PERSON_LEFT:
      return role === 'host'
        ? {
            headline: 'Your friend left the movie',
            support: 'Saved movie data has been cleared.',
            actionLabel: 'Done',
          }
        : {
            headline: 'Your friend ended the movie',
            support: 'Saved movie data has been cleared.',
            actionLabel: 'Done',
          };
    case ERRORS.SUBTITLES_UNREADABLE:
      return role === 'host'
        ? {
            headline: "We couldn't read the subtitles",
            support: 'Continue without them or choose a different SRT or WebVTT file.',
            actionLabel: 'Continue without them',
          }
        : {
            headline: "Subtitles aren't available for this movie",
            support: 'The movie will play normally without subtitles.',
            actionLabel: 'Got it',
          };
    default:
      return {
        headline: 'Something went wrong',
        support: 'Please try again in a moment.',
        actionLabel: 'Back to options',
      };
  }
}

export function getPhaseCopy(view, extras = {}) {
  const role = view.role || 'viewer';
  const title = (view.movie && view.movie.title) || 'the movie';
  const count = extras.countdown;

  switch (view.phase) {
    case PHASES.IDLE:
      return {
        headline: role === 'host' ? 'Pick a video from your device' : WAITING_COPY.title,
        support: role === 'host' ? 'MP4 works best across phones. Subtitles are optional.' : WAITING_COPY.subtitle,
      };
    case PHASES.OFFERING:
      return role === 'host'
        ? {
            headline: 'Waiting for your friend',
            support: 'They can join as soon as they open Movies.',
          }
        : {
            headline: `Your friend is hosting ${title}`,
            support: '',
            primaryLabel: 'Join',
            secondaryLabel: 'Not now',
          };
    case PHASES.PREPARING:
      return {
        headline: 'Starting…',
        support: '',
      };
    case PHASES.READY:
      return {
        headline: 'Starting…',
        support: '',
      };
    case PHASES.HOLDING:
      if (view.holdCause === 'me') {
        return {
          headline: '',
          support: '',
        };
      }
      return {
        headline: 'Waiting for your friend',
        support: '',
      };
    case PHASES.SEEKING: {
      return {
        headline: '',
        support: '',
      };
    }
    case PHASES.RECONNECTING:
      return {
        headline: 'Reconnecting…',
        support: '',
      };
    case PHASES.ENDED:
      return {
        headline: "That's a wrap",
        support: 'Temporary movie data on this device has been cleared.',
        primaryLabel: role === 'host' ? 'Watch another' : 'Done',
        secondaryLabel: role === 'host' ? 'Done' : null,
      };
    case PHASES.FAILED: {
      const err = getErrorCopy(view.error && view.error.code, role);
      return {
        headline: err.headline,
        support: err.support,
        primaryLabel: err.actionLabel,
      };
    }
    default:
      return {
        headline: title,
        support: '',
      };
  }
}

export const BANNERS = Object.freeze({
  slowConnection: '',
  hostTabHidden: 'Keep this screen open so your friend can keep watching',
  duplicateTab: 'Already open in another tab',
  subtitlesFallback: "Subtitles aren't available for this movie.",
});

export const PRESENCE_LABELS = Object.freeze({
  meReady: 'You · Ready',
  meWaiting: 'You · Catching up',
  otherReady: 'Friend · Ready',
  otherWaiting: 'Friend · Catching up',
  otherReconnecting: 'Friend · Reconnecting',
  otherAway: 'Friend · Away',
});
