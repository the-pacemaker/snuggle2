/* =============================================
   SNUGGLE — Movies Room Controller (Dual Mode)
   Supports:
     1. Classic mode ("Both have the movie"): unchanged local-file GesturePlayer sync
     2. Shared mode ("Share from one device"): StreamSession + StreamUI
   Imports ONLY from ./session/index.js and ./stream-ui.js.
   ============================================= */

import {
  checkStreamSupport,
  createStreamSession,
  createFakeSession,
  tidyMovieTitle,
} from './session/index.js';
import { StreamUI } from './stream-ui.js';

(function () {
  'use strict';

  const WS_URL = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`;
  const SEEK_THRESHOLD_S = 2;
  const DRIFT_THRESHOLD_S = 1.5;
  const TICK_EVERY_MS = 5000;
  const SUB_CHUNK = 24000;
  const SUB_MAX = 4000000;

  let ws = null;
  let player = null;
  let streamSession = null;
  let streamUI = null;
  let mode = 'chooser'; // 'chooser' | 'local' | 'stream'
  let usersCount = 0;
  let leaving = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;

  const clientId = (window.SnuggleInvite && window.SnuggleInvite.getSessionId)
    ? window.SnuggleInvite.getSessionId()
    : Math.random().toString(36).slice(2, 10);

  let remoteState = null;
  let myFile = null;
  let friendFile = null;
  let lastLocalSeek = 0;
  let incomingSub = null;
  let subSendCounter = 0;
  let tabChannel = null;
  const tabId = Math.random().toString(36).slice(2, 10);

  const urlParams = new URLSearchParams(window.location.search);
  const isDemo = urlParams.get('demo') === '1' || urlParams.get('fake') === '1';
  const isDebug = urlParams.get('debug') === '1';
  const isStandalone = urlParams.get('standalone') === '1';
  const urlCode = urlParams.get('code');
  if (urlCode) {
    sessionStorage.setItem('snuggle_room_code', urlCode.toUpperCase().trim());
  }

  let ROOM_CODE = sessionStorage.getItem('snuggle_room_code') || (isDemo ? 'DEMO01' : '');
  if (!ROOM_CODE) {
    window.location.href = '/';
    return;
  } else if (!isDemo && !isStandalone && (window.self === window.top) && !window.frameElement) {
    window.location.replace(`/movies/?code=${encodeURIComponent(ROOM_CODE)}`);
    return;
  } else if (!isDemo && (!urlCode || urlCode.toUpperCase().trim() !== ROOM_CODE)) {
    urlParams.set('code', ROOM_CODE);
    window.history.replaceState({}, '', `${window.location.pathname}?${urlParams.toString()}`);
  }

  const $ = (id) => document.getElementById(id);
  const roomCodeText = $('yt-room-code-text');
  const roomCodePill = $('yt-room-code-pill');
  const codeCopied = $('yt-code-copied');
  const statusDot = $('yt-status-dot');
  const statusLabel = $('yt-status-label');
  const nowPlayingLbl = $('yt-now-playing-label');
  const nowText = $('mv-now-text');
  const friendChip = $('mv-friend-file');
  const backBtn = $('mv-back');
  if (backBtn) backBtn.href = `/home?code=${encodeURIComponent(ROOM_CODE)}`;
  const toast = $('yt-toast');

  const modeChooser = $('mv-mode-chooser');
  const pickLocalBtn = $('mv-pick-local');
  const pickSharedBtn = $('mv-pick-shared');
  const sharedSupportNote = $('mv-shared-support-note');
  const switchModeBtn = $('mv-switch-mode-btn');
  const playerSection = $('mv-player-section');
  const emptyText = $('mv-empty-text');
  const nowPlayingBox = $('yt-now-playing');
  const localHint = $('mv-local-hint');
  const duplicateStage = $('mv-duplicate-stage');

  function makeExpect() {
    const q = [];
    return {
      add() { q.push(Date.now() + 2500); },
      take() {
        const now = Date.now();
        while (q.length && q[0] < now) q.shift();
        if (!q.length) return false;
        q.shift();
        return true;
      },
    };
  }
  const ex = { play: makeExpect(), pause: makeExpect(), seek: makeExpect() };

  function init() {
    document.body.classList.add('loaded');
    if (roomCodeText) roomCodeText.textContent = 'Invite';

    const support = checkStreamSupport();
    if (!support.ok && sharedSupportNote && !isDemo) {
      sharedSupportNote.hidden = false;
      sharedSupportNote.textContent = 'Needs HTTPS or a modern Chrome/Safari browser.';
    }

    initPlayer();
    initStreamModule();
    setupModeChooser();
    setupDuplicateTabGuard();
    setupEventListeners();

    if (isDemo) {
      setStatus('connected');
      setMode('stream');
      return;
    }

    setMode('chooser');
    connectWS();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // ── Mode Management ──────────────────────────────
  function setMode(nextMode) {
    mode = nextMode;
    if (duplicateStage && !duplicateStage.hidden) {
      modeChooser.hidden = true;
      playerSection.hidden = true;
      streamUI.hide();
      return;
    }

    if (nextMode === 'chooser') {
      modeChooser.hidden = false;
      playerSection.hidden = true;
      if (switchModeBtn) switchModeBtn.hidden = true;
      streamUI.hide();
    } else if (nextMode === 'local') {
      modeChooser.hidden = true;
      streamUI.hide();
      playerSection.hidden = false;
      if (emptyText) emptyText.hidden = false;
      if (nowPlayingBox) nowPlayingBox.hidden = false;
      if (localHint) localHint.hidden = false;
      if (switchModeBtn) switchModeBtn.hidden = false;
    } else if (nextMode === 'stream') {
      modeChooser.hidden = true;
      if (switchModeBtn) switchModeBtn.hidden = false;
      streamUI.show();
    }
  }

  function setupModeChooser() {
    if (pickLocalBtn) {
      pickLocalBtn.addEventListener('click', async () => {
        if (streamSession) await streamSession.leave(true);
        setMode('local');
      });
    }
    if (pickSharedBtn) {
      pickSharedBtn.addEventListener('click', () => {
        try { player.$.video.load(); } catch (_) {}
        setMode('stream');
        if (streamSession && streamSession.hasPendingOffer()) {
          streamSession.join();
        }
      });
    }
    if (switchModeBtn) {
      switchModeBtn.addEventListener('click', async () => {
        if (mode === 'stream' && streamSession) {
          await streamSession.leave(true);
          player.resetToEmpty();
        } else if (mode === 'local' && player) {
          player.resetToEmpty();
          myFile = null;
          setNowPlaying('Waiting for file selection...');
        }
        setMode('chooser');
      });
    }
  }

  // ── Duplicate Tab Guard ──────────────────────────
  function setupDuplicateTabGuard() {
    if (isDemo || urlParams.get('allowMultiTab') === '1' || typeof BroadcastChannel !== 'function') return;
    try {
      tabChannel = new BroadcastChannel(`snuggle_mv_${ROOM_CODE}`);
      tabChannel.addEventListener('message', (e) => {
        const d = e.data;
        if (!d || d.tabId === tabId) return;
        if (d.kind === 'ping' && !leaving && mode === 'stream') {
          tabChannel.postMessage({ kind: 'pong', tabId });
        } else if (d.kind === 'pong' && !leaving) {
          if (duplicateStage) {
            duplicateStage.hidden = false;
            setMode('chooser');
          }
        }
      });
      tabChannel.postMessage({ kind: 'ping', tabId });
    } catch (_) {}
  }

  // ── Player + Local Mode ──────────────────────────
  const ready = () => mode === 'local' && player && !player.isSwapping && player.$.video.readyState > 0;

  function initPlayer() {
    player = new window.GesturePlayer(document.getElementById('gesture-player'), {
      title: '',
      allowLocalFile: true,
      allowLocalSubtitle: true,
    });

    const v = player.$.video;
    const c = player.container;
    let seekTimer = null;

    v.addEventListener('play', () => {
      if (mode !== 'local') return;
      if (player.isSwapping || ex.play.take()) return;
      sendWS({ type: 'yt_play', position: v.currentTime });
      sendSnapshotToServer();
    });

    v.addEventListener('pause', () => {
      if (mode !== 'local') return;
      if (player.isSwapping || ex.pause.take()) return;
      sendWS({ type: 'yt_pause', position: v.currentTime });
      sendSnapshotToServer();
    });

    v.addEventListener('seeked', () => {
      if (mode !== 'local') return;
      if (player.isSwapping || ex.seek.take()) return;
      lastLocalSeek = Date.now();
      clearTimeout(seekTimer);
      seekTimer = setTimeout(() => {
        sendWS({ type: 'yt_seek', position: v.currentTime });
        sendSnapshotToServer();
      }, 120);
    });

    c.addEventListener('filechosen', (e) => {
      if (mode !== 'local') return;
      const cleanName = tidyMovieTitle(e.detail.name);
      myFile = { name: cleanName, size: e.detail.size, duration: 0 };
      setNowPlaying(`Opening ${cleanName}`);
      updateFriendChip();
    });

    c.addEventListener('videoready', (e) => {
      if (mode !== 'local') return;
      const d = e.detail;
      const cleanName = tidyMovieTitle(d.name);
      myFile = { name: cleanName, size: d.size, duration: d.duration };
      setNowPlaying(cleanName || 'Movie');
      if (window.snuggleTrack) {
        window.snuggleTrack('movie_watch', {
          fileName: cleanName || 'Movie',
          duration: Math.round(d.duration || 0),
          fileSize: d.size || 0,
          roomCode: ROOM_CODE,
        });
      }
      if (!d.resumed) {
        sendFileInfo();
        applyRemoteState();
      }
      updateFriendChip(true);
    });

    c.addEventListener('videoerror', () => {
      if (mode === 'local') setNowPlaying('Could not open the file');
    });

    c.addEventListener('subtitleload', (e) => {
      if (mode === 'local') {
        sendSubtitle(e.detail.name, e.detail.text);
      } else if (mode === 'stream' && streamSession && streamSession.setSubtitleText) {
        streamSession.setSubtitleText(e.detail.name, e.detail.text, 'local');
      }
    });

    c.addEventListener('subtitleoffsetchange', (e) => {
      if (mode === 'local') {
        queueOffset(e.detail);
      } else if (mode === 'stream' && streamSession && streamSession.sendSubtitleOffset) {
        streamSession.sendSubtitleOffset(e.detail);
      }
    });

    setInterval(() => {
      if (ready() && !v.paused) sendSnapshotToServer();
    }, 10000);

    setInterval(() => {
      if (ready() && !v.paused && usersCount > 1) sendWS({ type: 'yt_tick', id: clientId, position: v.currentTime });
    }, TICK_EVERY_MS);

    window.SnuggleRoom = { get player() { return player; }, send: sendWS };
  }

  function initStreamModule() {
    const v = player.$.video;
    streamSession = isDemo
      ? createFakeSession({ video: v, role: 'host' })
      : createStreamSession({
          sendWS,
          video: v,
          clientId,
          roomCode: ROOM_CODE,
          onSubtitleData: ({ name, vtt, source }) => {
            if (player) {
              player.loadSubtitleText(vtt, { name: name || 'Subtitles', source: source || 'remote' });
            }
          },
          onSubtitleOffset: (offset) => {
            if (player && typeof offset === 'number' && isFinite(offset)) {
              player.setSubtitleOffset(offset);
              const shown = (offset > 0 ? '+' : '') + player.getSubtitleOffset().toFixed(1);
              player.hud(`Friend set subtitle timing to ${shown} s`, 1500);
            }
          },
          onBanner: (kind) => {
            if (streamUI) streamUI.showBanner(kind);
          },
        });

    streamUI = new StreamUI({
      player,
      session: streamSession,
      isDemo,
      isDebug,
      onSwitchToLocal: () => setMode('local'),
      onSwitchToChooser: () => {
        player.resetToEmpty();
        setMode('chooser');
      },
    });
  }

  // ── WebSocket ─────────────────────────────────────
  function connectWS() {
    clearTimeout(reconnectTimer);
    setStatus('connecting');

    try {
      ws = new WebSocket(WS_URL);
    } catch {
      setStatus('disconnected');
      scheduleReconnect();
      return;
    }

    ws.addEventListener('open', () => {
      reconnectAttempt = 0;
      sendWS({ type: 'join_room', code: ROOM_CODE, from: clientId });
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleMessage(msg);
    });

    ws.addEventListener('close', () => {
      setStatus('disconnected');
      usersCount = 0;
      if (streamSession && streamSession.setOtherPresent) streamSession.setOtherPresent(false);
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      setStatus('disconnected');
    });
  }

  function scheduleReconnect() {
    if (leaving) return;
    clearTimeout(reconnectTimer);
    const delay = Math.min(10000, 1000 * Math.pow(2, reconnectAttempt++));
    reconnectTimer = setTimeout(connectWS, delay);
  }

  function updateConnectionStatus() {
    setStatus(usersCount > 1 ? 'connected' : 'waiting');
    if (streamSession && streamSession.setOtherPresent) {
      streamSession.setOtherPresent(usersCount > 1);
    }
  }

  function handleMessage(msg) {
    if (msg && msg.type && msg.type.startsWith('mv_')) {
      if (streamSession) streamSession.handleWSMessage(msg);

      if (msg.type === 'mv_offer' || msg.type === 'mv_offer_snapshot') {
        const offer = msg.type === 'mv_offer_snapshot' ? msg.offer : msg;
        const offerStreamId = offer && (offer.streamId || offer.sessionId);
        const dismissed = streamSession && streamSession.isDismissedOffer && streamSession.isDismissedOffer(offerStreamId);

        if (!dismissed && (mode === 'chooser' || mode === 'stream')) {
          setMode('stream');
          if (streamSession && streamSession.hasPendingOffer()) {
            streamSession.join();
          }
        } else if (!dismissed && mode === 'local' && (!myFile || !myFile.duration)) {
          showToast('Your friend started a movie — switch mode to watch');
        }
      }
      return;
    }

    switch (msg.type) {
      case 'room_created': {
        ROOM_CODE = msg.code;
        usersCount = 1;
        updateConnectionStatus();
        const newUrl = new URL(window.location);
        newUrl.searchParams.delete('action');
        newUrl.searchParams.set('code', ROOM_CODE);
        window.history.replaceState({}, '', newUrl);
        if (window.snuggleTrack) window.snuggleTrack('room_create', { roomCode: ROOM_CODE, section: 'movies' });
        break;
      }

      case 'room_invite':
        if (window.SnuggleInvite) window.SnuggleInvite.showInviteModal(msg);
        break;

      case 'room_joined':
        usersCount = msg.usersCount || 1;
        updateConnectionStatus();
        if (window.snuggleTrack) window.snuggleTrack('room_join', { roomCode: ROOM_CODE, usersCount, section: 'movies' });
        break;

      case 'user_joined':
        if (msg.from && (msg.from === clientId || msg.sessionId === clientId)) return;
        usersCount = msg.usersCount || (usersCount + 1);
        updateConnectionStatus();
        if (window.self === window.top) showToast('Your friend joined the room');
        if (mode === 'local') shareStateWithFriend();
        break;

      case 'user_left':
        if (msg.from && (msg.from === clientId || msg.sessionId === clientId)) return;
        usersCount = msg.usersCount || Math.max(1, usersCount - 1);
        updateConnectionStatus();
        friendFile = null;
        if (mode === 'local') updateFriendChip();
        if (window.self === window.top) showToast('Your friend left the room.');
        break;

      case 'error':
        console.warn('[Snuggle WS]', msg.message);
        if (msg.message === 'Room not found') {
          window.location.href = '/movies/';
        }
        break;

      case 'yt_play': syncPlay(msg.position); break;
      case 'yt_pause': syncPause(msg.position); break;
      case 'yt_seek': syncSeek(msg.position); break;
      case 'yt_load_video': onFriendFile(msg); break;
      case 'yt_sync_snapshot': applySnapshot(msg.snapshot); break;
      case 'yt_subtitle_offset': syncSubtitleOffset(msg.offset); break;
      case 'yt_subtitle_file': receiveSubtitleChunk(msg); break;
      case 'yt_tick': onTick(msg); break;
    }
  }

  function sendWS(data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (data && typeof data === 'object') {
        if (!data.sessionId) data.sessionId = clientId;
        if (!data.from) data.from = clientId;
      }
      ws.send(JSON.stringify(data));
      return true;
    }
    return false;
  }

  // ── Play / pause / seek sync (Local Mode) ─────────
  function sendSnapshotToServer() {
    if (mode !== 'local' || !ws || ws.readyState !== WebSocket.OPEN || !player) return;
    const v = player.$.video;
    const snapshot = {
      position: v.currentTime || 0,
      state: v.paused ? 2 : 1,
    };
    sendWS({ type: 'yt_update_snapshot', snapshot });
  }

  function seekTo(v, pos) {
    ex.seek.add();
    v.currentTime = pos;
  }

  function doPlay(v) {
    if (!v.paused) return;
    ex.play.add();
    const p = v.play();
    if (p && p.catch) p.catch(() => { ex.play.take(); showToast('Your friend pressed play. Tap play to join in.'); });
  }

  function doPause(v) {
    if (v.paused) return;
    ex.pause.add();
    v.pause();
  }

  function applyRemoteState() {
    if (!remoteState || !ready()) return;
    const v = player.$.video;
    const age = Math.max(0, (Date.now() - remoteState.t) / 1000);
    const pos = remoteState.pos + (remoteState.playing ? age : 0);
    if (Math.abs(v.currentTime - pos) > SEEK_THRESHOLD_S) seekTo(v, pos);
    if (remoteState.playing) doPlay(v); else doPause(v);
  }

  function applySnapshot(snap) {
    if (!snap || mode !== 'local') return;
    remoteState = { pos: snap.position || 0, playing: snap.state === 1, t: snap.timestamp || Date.now() };
    applyRemoteState();
  }

  function syncPlay(position) {
    if (mode !== 'local') return;
    remoteState = { pos: position != null ? position : (remoteState ? remoteState.pos : 0), playing: true, t: Date.now() };
    if (!ready()) return;
    const v = player.$.video;
    if (position != null && Math.abs(v.currentTime - position) > SEEK_THRESHOLD_S) seekTo(v, position);
    doPlay(v);
  }

  function syncPause(position) {
    if (mode !== 'local') return;
    remoteState = { pos: position != null ? position : (remoteState ? remoteState.pos : 0), playing: false, t: Date.now() };
    if (!ready()) return;
    const v = player.$.video;
    doPause(v);
    if (position != null && Math.abs(v.currentTime - position) > 0.5) seekTo(v, position);
  }

  function syncSeek(position) {
    if (mode !== 'local' || position == null) return;
    remoteState = { pos: position, playing: remoteState ? remoteState.playing : false, t: Date.now() };
    if (!ready()) return;
    const v = player.$.video;
    if (Math.abs(v.currentTime - position) > 0.05) seekTo(v, position);
  }

  function onTick(msg) {
    if (mode !== 'local' || !msg || typeof msg.position !== 'number') return;
    remoteState = { pos: msg.position, playing: true, t: Date.now() };
    if (!ready() || !(msg.id < clientId)) return;
    const v = player.$.video;
    if (v.paused || Date.now() - lastLocalSeek < 3000) return;
    if (Math.abs(v.currentTime - msg.position) > DRIFT_THRESHOLD_S) seekTo(v, msg.position);
  }

  // ── Subtitle timing & sharing (Local Mode) ────────
  let offTimer = null;
  let offPending = null;

  function queueOffset(value) {
    offPending = value;
    if (offTimer) return;
    const fire = () => {
      if (offPending == null) { offTimer = null; return; }
      sendWS({ type: 'yt_subtitle_offset', offset: offPending });
      offPending = null;
      offTimer = setTimeout(() => { offTimer = null; if (offPending != null) fire(); }, 100);
    };
    fire();
  }

  function syncSubtitleOffset(offset) {
    if (mode !== 'local' || typeof offset !== 'number' || !isFinite(offset)) return;
    player.setSubtitleOffset(offset);
    const shown = (offset > 0 ? '+' : '') + player.getSubtitleOffset().toFixed(1);
    player.hud(`Friend set subtitle timing to ${shown} s`, 1500);
  }

  function sendSubtitle(name, text) {
    if (text.length > SUB_MAX) { showToast('That subtitle file is too big to share'); return; }
    if (usersCount < 2) return;
    const id = `${clientId}:${++subSendCounter}`;
    const total = Math.max(1, Math.ceil(text.length / SUB_CHUNK));
    for (let i = 0; i < total; i++) {
      sendWS({ type: 'yt_subtitle_file', id, name, index: i, total, chunk: text.slice(i * SUB_CHUNK, (i + 1) * SUB_CHUNK) });
    }
  }

  function receiveSubtitleChunk(m) {
    if (mode !== 'local' || !m || typeof m.chunk !== 'string' || !m.total || m.index == null) return;
    if (!incomingSub || incomingSub.id !== m.id) incomingSub = { id: m.id, name: m.name, total: m.total, parts: [], got: 0 };
    if (incomingSub.parts[m.index] == null) { incomingSub.parts[m.index] = m.chunk; incomingSub.got++; }
    if (incomingSub.got < incomingSub.total) return;
    const { name, parts } = incomingSub;
    incomingSub = null;
    const ok = player.loadSubtitleText(parts.join(''), { name: name || 'Subtitles', source: 'remote' });
    if (ok) showToast(`Your friend shared subtitles: ${name || 'Subtitles'}`);
  }

  function shareStateWithFriend() {
    if (!player || mode !== 'local') return;
    const sub = player.getSubtitle();
    if (sub) {
      const id = `${clientId}:${++subSendCounter}`;
      const total = Math.max(1, Math.ceil(sub.text.length / SUB_CHUNK));
      for (let i = 0; i < total; i++) {
        sendWS({ type: 'yt_subtitle_file', id, name: sub.name, index: i, total, chunk: sub.text.slice(i * SUB_CHUNK, (i + 1) * SUB_CHUNK) });
      }
    }
    if (player.getSubtitleOffset() !== 0) sendWS({ type: 'yt_subtitle_offset', offset: player.getSubtitleOffset() });
    if (myFile && myFile.duration) sendFileInfo();
  }

  function sendFileInfo() {
    if (!myFile) return;
    sendWS({ type: 'yt_load_video', name: myFile.name, size: myFile.size, duration: myFile.duration });
  }

  function onFriendFile(msg) {
    friendFile = { name: tidyMovieTitle(msg.name || ''), size: msg.size || 0, duration: msg.duration || 0 };
    if (mode === 'local' && (!myFile || !myFile.duration)) {
      showToast(`Your friend loaded ${friendFile.name || 'a video'}. Please load the same one.`);
    }
    if (mode === 'local') updateFriendChip(true);
  }

  function filesMatch() {
    if (!myFile || !friendFile || !myFile.duration || !friendFile.duration) return null;
    return Math.abs(myFile.duration - friendFile.duration) <= 2;
  }

  let warnedMismatch = false;
  function updateFriendChip(announce) {
    if (!friendChip) return;
    const match = filesMatch();
    friendChip.className = 'mv-chip';
    if (!friendFile) { friendChip.hidden = true; return; }
    friendChip.hidden = false;
    if (match === null) {
      friendChip.textContent = `Friend picked ${friendFile.name || 'a file'}`;
      friendChip.classList.add('mv-chip--wait');
    } else if (match) {
      friendChip.textContent = 'Same video on both sides';
      friendChip.classList.add('mv-chip--ok');
      warnedMismatch = false;
    } else {
      const diff = Math.abs(myFile.duration - friendFile.duration);
      const m = Math.floor(diff / 60);
      const s = Math.round(diff % 60);
      friendChip.textContent = `Different lengths (${m ? `${m} min ` : ''}${s} s apart). Check you picked the same file.`;
      friendChip.classList.add('mv-chip--warn');
      if (announce && !warnedMismatch) {
        warnedMismatch = true;
        showToast('Your videos have different lengths. Playback may not line up.');
      }
    }
  }

  // ── Status Bar ────────────────────────────────────
  function setStatus(state) {
    statusDot.className = 'yt-status-dot';
    statusLabel.className = 'yt-status-label';

    if (state === 'connected') {
      statusDot.classList.add('yt-status-dot--connected');
      statusLabel.textContent = 'Connected';
    } else if (state === 'waiting') {
      statusDot.classList.add('yt-status-dot--waiting');
      statusLabel.textContent = 'Waiting';
    } else if (state === 'connecting') {
      statusDot.classList.add('yt-status-dot--connecting');
      statusLabel.textContent = 'Connecting…';
    } else {
      statusDot.classList.add('yt-status-dot--disconnected');
      statusLabel.textContent = 'Disconnected';
    }
  }

  function setNowPlaying(text) {
    if (nowText) nowText.textContent = text;
    else nowPlayingLbl.textContent = text;
  }

  // ── Room Code Share / Copy ────────────────────────
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    return new Promise((resolve, reject) => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy') ? resolve() : reject(new Error('copy failed')); } catch (e) { reject(e); }
      ta.remove();
    });
  }

  roomCodePill.addEventListener('click', async () => {
    if (usersCount > 1) {
      if (window.SnuggleInvite && window.SnuggleInvite.markInviteSent) window.SnuggleInvite.markInviteSent();
      sendWS({
        type: 'room_invite',
        activity: 'Movies',
        url: window.location.href,
        from: clientId,
        senderId: clientId,
      });
      showToast('Invite sent to friend!');
      return;
    }
    const url = window.location.href;
    if (navigator.share) {
      try { await navigator.share({ title: 'Join my room', url }); return; } catch (_) {}
    }
    copyText(url).then(() => {
      roomCodePill.classList.add('copied');
      codeCopied.classList.add('visible');
      setTimeout(() => {
        codeCopied.classList.remove('visible');
        roomCodePill.classList.remove('copied');
      }, 2000);
    }).catch(() => showToast('Could not copy'));
  });

  // ── Toast ─────────────────────────────────────────
  let toastTimer = null;
  function showToast(message) {
    clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.add('yt-toast--visible');
    toastTimer = setTimeout(() => toast.classList.remove('yt-toast--visible'), 3500);
  }

  // ── Event Listeners ───────────────────────────────
  function setupEventListeners() {
    const leave = () => {
      leaving = true;
      clearTimeout(reconnectTimer);
      if (streamSession) streamSession.destroy();
      if (streamUI) streamUI.destroy();
      if (tabChannel) {
        try { tabChannel.close(); } catch (_) {}
      }
      try { if (ws) ws.close(1000); } catch (_) {}
    };
    if (backBtn) backBtn.addEventListener('click', leave);
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        leaving = false;
        reconnectAttempt = 0;
        connectWS();
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && !leaving && (!ws || ws.readyState > 1)) {
        reconnectAttempt = 0;
        connectWS();
      }
    });
  }
})();
