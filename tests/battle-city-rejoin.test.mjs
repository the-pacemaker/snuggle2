import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const express = require('express');
const puppeteer = require('puppeteer');
const { BattleCityHub } = require('../server/bcoop/hub.js');
const { attachBattleCitySignaling } = require('../server/bcoop/ws-adapter.js');
const { getIceServers } = require('../server/ice-servers.js');
const { setupWebSocket, teardownWebSocket } = require('../server/sync.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runHubUnitTests() {
  const makeConn = (sessionId, readyState = 1) => {
    const sent = [];
    const closed = [];
    return {
      sessionId,
      isSolo: false,
      ws: { readyState },
      send: (s) => sent.push(JSON.parse(s)),
      close: (code, reason) => closed.push({ code, reason }),
      sent,
      closed,
    };
  };

  // 1) Same sessionId reconnecting when only slot 0 was occupied and slot 1 is null
  //    must reclaim slot 0 instead of taking slot 1 alongside its own ghost socket.
  const hub = new BattleCityHub();
  const c0Old = makeConn('sid-A');
  assert.equal(hub.join('UNIT1', c0Old), true);
  assert.equal(c0Old.sent[0].slot, 0);

  const c0New = makeConn('sid-A');
  assert.equal(hub.join('UNIT1', c0New), true);
  assert.equal(c0New.sent[0].slot, 0);
  assert.equal(c0New.sent[0].peer_present, false);
  assert.equal(c0Old.closed[0].code, 4001);

  // 2) Second distinct sessionId joins slot 1; stale sessionId for slot 1 replaces slot 1 without room_full
  const c1Old = makeConn('sid-B');
  assert.equal(hub.join('UNIT1', c1Old), true);
  assert.equal(c1Old.sent[0].slot, 1);
  assert.equal(c1Old.sent[0].peer_present, true);

  const c1New = makeConn('sid-B');
  assert.equal(hub.join('UNIT1', c1New), true);
  assert.equal(c1New.sent[0].slot, 1);
  assert.equal(c1New.sent[0].peer_present, true);
  assert.equal(c1Old.closed[0].code, 4001);

  // 3) Third distinct sessionId gets room_full
  const c2 = makeConn('sid-C');
  assert.equal(hub.join('UNIT1', c2), false);
  assert.equal(c2.sent[0].code, 'room_full');

  console.log('✓ BattleCityHub unit tests passed');
}

async function startTestServer() {
  const app = express();
  app.get(['/games/battle-city', '/games/battle-city/'], (req, res) => {
    const isIframe = req.query.embedded === '1' || req.headers['sec-fetch-dest'] === 'iframe';
    const code = (req.query.code || '').trim();
    if (!isIframe && code && !req.query.direct) {
      return res.sendFile(path.join(ROOT, 'room.html'));
    }
    return res.sendFile(path.join(ROOT, 'games/battle-city/index.html'));
  });
  app.get('/api/ice-servers', (_req, res) => res.json({ iceServers: getIceServers() }));
  app.post('/api/analytics/event', (_req, res) => res.json({ ok: true }));
  app.use(express.static(ROOT));

  const server = http.createServer(app);
  setupWebSocket(server);
  const bcoop = attachBattleCitySignaling({
    servers: [server],
    paths: ['/bcoop-signal', '/bcoop-signal-solo', '/ws'],
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { server, bcoop, baseUrl: `http://localhost:${port}` };
}

async function getState(ctx) {
  return ctx.evaluate(() => {
    const g = window.__bc_game;
    const dbg = g ? JSON.parse(g.debug_json()) : null;
    const lobby = document.getElementById('bc-minimal-lobby');
    const lobbyVisible = lobby ? getComputedStyle(lobby).display !== 'none' : false;
    const pauseOverlay = document.getElementById('bc-pause-overlay');
    const pauseVisible = pauseOverlay ? getComputedStyle(pauseOverlay).display !== 'none' : false;
    const pauseDesc = document.getElementById('bc-pause-desc')?.textContent || '';
    const resumeBtnText = document.getElementById('bc-resume-btn')?.textContent || '';
    const overlay = document.querySelector('.bcoop-overlay');
    const overlayText = overlay && !overlay.hidden ? overlay.textContent.trim() : '';
    return {
      dbg,
      lobbyVisible,
      pauseVisible,
      pauseDesc,
      resumeBtnText,
      overlayText,
      phase: window.__bc_phase?.(),
      selectedSlot: window.__bc_selected_slot,
      isWaitingRejoin: !!window.__bc_state?.isWaitingRejoin,
    };
  });
}

async function waitFor(fn, timeoutMs = 15000, label = 'condition') {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last === true) return;
    } catch (e) {
      last = e.message;
    }
    await sleep(120);
  }
  throw new Error(`Timeout waiting for ${label} (last=${JSON.stringify(last)})`);
}

function trackErrors(page, label, errors) {
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('favicon')) {
      errors.push(`${label} HTTP ${res.status()} ${res.url()}`);
    }
  });
}

async function startCoopMatch(baseUrl, browser, room, errors) {
  const ctxA = await browser.createBrowserContext();
  const ctxB = await browser.createBrowserContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  trackErrors(pageA, `${room}-A`, errors);
  trackErrors(pageB, `${room}-B`, errors);

  await pageA.goto(`${baseUrl}/games/battle-city/?code=${room}&direct=1`, { waitUntil: 'networkidle2' });
  await pageB.goto(`${baseUrl}/games/battle-city/?code=${room}&direct=1`, { waitUntil: 'networkidle2' });

  await waitFor(async () => {
    const a = await getState(pageA);
    const b = await getState(pageB);
    return (a.dbg?.channelsOpen && b.dbg?.channelsOpen) ? true : { a: a.dbg, b: b.dbg };
  }, 15000, `${room} channelsOpen`);

  await pageB.click('#slot-btn-1');
  await sleep(250);
  await pageA.click('#bc-pregame-start-btn');

  await waitFor(async () => {
    const a = await getState(pageA);
    const b = await getState(pageB);
    return (a.dbg?.running && b.dbg?.running && a.dbg?.session?.frame > 350 && b.dbg?.session?.frame > 350) ? true : { af: a.dbg?.session?.frame, bf: b.dbg?.session?.frame };
  }, 15000, `${room} running past intro`);

  // Wait for sendTitleKeys() to reach the STAGE 01 selection screen (phase === 3)
  await waitFor(async () => {
    const a = await getState(pageA);
    const b = await getState(pageB);
    return (a.phase === 3 && b.phase === 3) ? true : { ap: a.phase, bp: b.phase, af: a.dbg.session.frame };
  }, 15000, `${room} STAGE 01 screen`);

  // Hold Enter for 100ms so at least a few 60Hz NES frames sample START and enter Stage 1
  await pageA.keyboard.press('Enter', { delay: 100 });
  await waitFor(async () => {
    const a = await getState(pageA);
    const b = await getState(pageB);
    return (a.phase === 0 && b.phase === 0 && a.dbg.session.frame > 420) ? true : { ap: a.phase, bp: b.phase, af: a.dbg.session.frame };
  }, 15000, `${room} active Stage 1 gameplay`);

  return { ctxA, ctxB, pageA, pageB };
}

async function assertResumedInSync(ctxA, ctxB, minFrame, label) {
  await waitFor(async () => {
    const a = await getState(ctxA);
    const b = await getState(ctxB);
    const ok = Boolean(
      a.dbg?.online && b.dbg?.online &&
      a.dbg?.running && b.dbg?.running &&
      a.dbg?.channelsOpen && b.dbg?.channelsOpen &&
      !a.lobbyVisible && !b.lobbyVisible &&
      !a.pauseVisible && !b.pauseVisible &&
      !a.isWaitingRejoin && !b.isWaitingRejoin &&
      a.dbg.session.frame >= minFrame &&
      b.dbg.session.frame >= minFrame
    );
    return ok ? true : { a, b };
  }, 15000, `${label} resumed in sync`);

  const a1 = await getState(ctxA);
  const b1 = await getState(ctxB);
  const fA1 = a1.dbg.session.frame;
  const fB1 = b1.dbg.session.frame;
  await waitFor(async () => {
    const a2 = await getState(ctxA);
    const b2 = await getState(ctxB);
    return (a2.dbg.session.frame >= fA1 + 35 && b2.dbg.session.frame >= fB1 + 35) ? true : {
      af: [fA1, a2.dbg.session.frame],
      bf: [fB1, b2.dbg.session.frame],
      a: a2,
      b: b2,
    };
  }, 8000, `${label} advancing >= 35 frames`);
  const a2 = await getState(ctxA);
  const b2 = await getState(ctxB);
  assert.equal(a2.dbg.resyncCount, 0, `${label}: A had desync resyncs after rejoin`);
  assert.equal(b2.dbg.resyncCount, 0, `${label}: B had desync resyncs after rejoin`);
  assert.notEqual(a2.selectedSlot, b2.selectedSlot, `${label}: P1 and P2 must stay in distinct tank slots`);
}

async function run() {
  runHubUnitTests();

  const { server, bcoop, baseUrl } = await startTestServer();
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const errors = [];

  try {
    // Scenario 1: Guest (P2) refreshes mid-game -> rejoins Host's live game
    {
      const { ctxA, ctxB, pageA, pageB } = await startCoopMatch(baseUrl, browser, 'RJN1', errors);
      const before = await getState(pageA);
      const minFrame = before.dbg.session.frame;

      await pageB.reload({ waitUntil: 'networkidle2' });
      // Host should keep game alive (not return to lobby) and pause waiting for rejoin
      await waitFor(async () => {
        const a = await getState(pageA);
        return (a.pauseVisible && a.isWaitingRejoin && !a.lobbyVisible) ? true : a;
      }, 8000, 'RJN1 Host paused waiting for rejoin').catch(() => {}); // may rejoin faster than poll!

      await assertResumedInSync(pageA, pageB, minFrame, 'Scenario 1 (Guest reload)');
      const afterA = await getState(pageA);
      const afterB = await getState(pageB);
      assert.equal(afterA.selectedSlot, 0);
      assert.equal(afterB.selectedSlot, 1);
      await ctxA.close();
      await ctxB.close();
      console.log('✓ Scenario 1: Guest reload mid-game rejoined seamlessly');
    }

    // Scenario 2: Host (P1) refreshes mid-game while Guest (P2) stays loaded
    {
      const { ctxA, ctxB, pageA, pageB } = await startCoopMatch(baseUrl, browser, 'RJN2', errors);
      const minFrame = (await getState(pageB)).dbg.session.frame;

      await pageA.reload({ waitUntil: 'networkidle2' });
      await assertResumedInSync(pageA, pageB, minFrame, 'Scenario 2 (Host reload)');
      const afterA = await getState(pageA);
      const afterB = await getState(pageB);
      assert.equal(afterA.selectedSlot, 0);
      assert.equal(afterB.selectedSlot, 1);
      await ctxA.close();
      await ctxB.close();
      console.log('✓ Scenario 2: Host reload mid-game rejoined Guest live state seamlessly');
    }

    // Scenario 3: Abrupt WS termination on server + brand new Guest tab while Host still has channelsOpen
    {
      const { ctxA, ctxB, pageA, pageB } = await startCoopMatch(baseUrl, browser, 'RJN3', errors);
      const minFrame = (await getState(pageA)).dbg.session.frame;

      // Freeze old B's JS / keep it from cleanly closing PC, and terminate B's WS on server
      const r3 = bcoop.hub.rooms.get('RJN3');
      assert.ok(r3?.slots[1]?.ws, 'Room RJN3 should have slot 1 ws');
      r3.slots[1].ws.terminate();
      await sleep(200);

      // Fresh context (new sessionId!) opens the game again while Host still thinks channelsOpen === true
      const ctxBNew = await browser.createBrowserContext();
      const pageBNew = await ctxBNew.newPage();
      trackErrors(pageBNew, 'RJN3-BNew', errors);
      await pageBNew.goto(`${baseUrl}/games/battle-city/?code=RJN3&direct=1`, { waitUntil: 'networkidle2' });

      await assertResumedInSync(pageA, pageBNew, minFrame, 'Scenario 3 (Abrupt drop + fresh tab)');
      await ctxA.close();
      await ctxB.close();
      await ctxBNew.close();
      console.log('✓ Scenario 3: Abrupt drop + fresh tab while Host had stale channelsOpen rejoined seamlessly');
    }

    // Scenario 4: Half-open WS on server when same tab/session reloads before old WS closes
    {
      const { ctxA, ctxB, pageA, pageB } = await startCoopMatch(baseUrl, browser, 'RJN4', errors);
      const minFrame = (await getState(pageA)).dbg.session.frame;
      const sid = await pageB.evaluate(() => sessionStorage.getItem('bcoop_tab_sid'));
      assert.ok(sid, 'bcoop_tab_sid should be set in sessionStorage');

      // Simulate old connection still open on server (half-open TCP) while same sessionId opens again
      const pageB2 = await ctxB.newPage();
      trackErrors(pageB2, 'RJN4-B2', errors);
      await pageB2.evaluateOnNewDocument((s) => { sessionStorage.setItem('bcoop_tab_sid', s); }, sid);
      await pageB2.goto(`${baseUrl}/games/battle-city/?code=RJN4&direct=1`, { waitUntil: 'networkidle2' });

      await assertResumedInSync(pageA, pageB2, minFrame, 'Scenario 4 (Half-open sessionId replacement)');
      const oldB = await getState(pageB);
      assert.ok(oldB.overlayText.includes('another tab'), `Old tab should yield cleanly (got ${JSON.stringify(oldB.overlayText)})`);
      await ctxA.close();
      await ctxB.close();
      console.log('✓ Scenario 4: Half-open WS replaced via sessionId without room_full');
    }

    // Scenario 5: Mid-game WebRTC drop WITHOUT page refresh -> auto-recovers and resumes same game
    {
      const ctxA5 = await browser.createBrowserContext();
      const ctxB5 = await browser.createBrowserContext();
      const pA5 = await ctxA5.newPage();
      const pB5 = await ctxB5.newPage();
      trackErrors(pA5, 'RJN5-A', errors);
      trackErrors(pB5, 'RJN5-B', errors);
      await pB5.evaluateOnNewDocument(() => {
        const Orig = window.RTCPeerConnection;
        window.__test_pcs = [];
        window.RTCPeerConnection = function (...args) {
          const pc = new Orig(...args);
          window.__test_pcs.push(pc);
          return pc;
        };
        window.RTCPeerConnection.prototype = Orig.prototype;
      });
      await pA5.goto(`${baseUrl}/games/battle-city/?code=RJN5&direct=1`, { waitUntil: 'networkidle2' });
      await pB5.goto(`${baseUrl}/games/battle-city/?code=RJN5&direct=1`, { waitUntil: 'networkidle2' });
      await waitFor(async () => ((await getState(pA5)).dbg?.channelsOpen && (await getState(pB5)).dbg?.channelsOpen), 15000, 'RJN5 channelsOpen');
      await pB5.click('#slot-btn-1');
      await sleep(250);
      await pA5.click('#bc-pregame-start-btn');
      await waitFor(async () => ((await getState(pA5)).dbg?.session?.frame > 420), 15000, 'RJN5 frame > 420');
      const minF5 = (await getState(pA5)).dbg.session.frame;

      // Drop WebRTC on B while keeping both pages & WS open!
      await pB5.evaluate(() => {
        for (const pc of window.__test_pcs) pc.close();
      });

      await assertResumedInSync(pA5, pB5, minF5, 'Scenario 5 (Pure WebRTC drop recovery)');

      // Also verify WS-only drop + reconnect keeps WebRTC intact without resetting frame or resyncing
      const preWsFrame = (await getState(pA5)).dbg.session.frame;
      const r5 = bcoop.hub.rooms.get('RJN5');
      r5?.slots[1]?.ws?.terminate();
      await sleep(2200);
      await assertResumedInSync(pA5, pB5, preWsFrame, 'Scenario 5b (WS-only drop while WebRTC healthy)');

      await ctxA5.close();
      await ctxB5.close();
      console.log('✓ Scenario 5: Mid-game WebRTC drop & WS-only drop recovered seamlessly');
    }

    // Scenario 6: Surviving player clicks "Continue Solo", advances frames, then partner rejoins at new frame
    {
      const { ctxA, ctxB, pageA, pageB } = await startCoopMatch(baseUrl, browser, 'RJN6', errors);
      const startFrame = (await getState(pageA)).dbg.session.frame;

      // Close B completely
      await ctxB.close();
      await waitFor(async () => {
        const a = await getState(pageA);
        return (a.pauseVisible && a.isWaitingRejoin && a.resumeBtnText === 'Continue Solo') ? true : a;
      }, 10000, 'RJN6 Continue Solo button visible');

      await pageA.click('#bc-resume-btn');
      await waitFor(async () => {
        const a = await getState(pageA);
        return (!a.pauseVisible && a.dbg.running && a.dbg.session.frame > startFrame + 40) ? true : a;
      }, 10000, 'RJN6 A advancing solo');
      const soloAdvancedFrame = (await getState(pageA)).dbg.session.frame;

      // Now B opens the game again in a fresh browser context!
      const ctxB2 = await browser.createBrowserContext();
      const pageB2 = await ctxB2.newPage();
      trackErrors(pageB2, 'RJN6-B2', errors);
      await pageB2.goto(`${baseUrl}/games/battle-city/?code=RJN6&direct=1`, { waitUntil: 'networkidle2' });

      await assertResumedInSync(pageA, pageB2, soloAdvancedFrame, 'Scenario 6 (Continue Solo -> Partner rejoin)');
      await ctxA.close();
      await ctxB2.close();
      console.log('✓ Scenario 6: Continue Solo -> partner rejoin synced to advanced solo frame');
    }

    // Scenario 7: Via room.html iframe (default URL without &direct=1), top-level reload rejoins game
    {
      const ctxA = await browser.createBrowserContext();
      const ctxB = await browser.createBrowserContext();
      const pageA = await ctxA.newPage();
      const pageB = await ctxB.newPage();
      trackErrors(pageA, 'RJN7-A', errors);
      trackErrors(pageB, 'RJN7-B', errors);
      const getFrame = (p) => p.frames().find((fr) => fr !== p.mainFrame() && fr.url().includes('/games/battle-city/'));

      await pageA.goto(`${baseUrl}/games/battle-city/?code=RJN7`, { waitUntil: 'networkidle2' });
      await pageB.goto(`${baseUrl}/games/battle-city/?code=RJN7`, { waitUntil: 'networkidle2' });
      await waitFor(async () => {
        const fA = getFrame(pageA), fB = getFrame(pageB);
        if (!fA || !fB) return false;
        const a = await getState(fA).catch(() => null);
        const b = await getState(fB).catch(() => null);
        return (a?.dbg?.channelsOpen && b?.dbg?.channelsOpen) ? true : false;
      }, 15000, 'RJN7 iframe channelsOpen');

      const fA = getFrame(pageA), fB = getFrame(pageB);
      await fB.click('#slot-btn-1');
      await sleep(250);
      await fA.click('#bc-pregame-start-btn');
      await waitFor(async () => {
        const a = await getState(fA);
        const b = await getState(fB);
        return (a.dbg?.session?.frame > 400 && b.dbg?.session?.frame > 400) ? true : false;
      }, 15000, 'RJN7 iframe playing');
      const minFrame = (await getState(fA)).dbg.session.frame;

      await pageB.reload({ waitUntil: 'networkidle2' });
      await waitFor(() => !!getFrame(pageB), 10000, 'RJN7 B iframe recreated');
      const fB2 = getFrame(pageB);

      await assertResumedInSync(fA, fB2, minFrame, 'Scenario 7 (room.html reload)');
      await ctxA.close();
      await ctxB.close();
      console.log('✓ Scenario 7: room.html iframe reload rejoined running game seamlessly');
    }

    assert.deepEqual(errors, [], `Unexpected browser/HTTP errors: ${errors.join('; ')}`);
    console.log('\nALL BATTLE CITY REJOIN TESTS PASSED!');
  } finally {
    await browser.close();
    bcoop.close();
    teardownWebSocket();
    server.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
