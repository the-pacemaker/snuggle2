import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const express = require('express');
const puppeteer = require('puppeteer');
const { setupWebSocket, teardownWebSocket } = require('../server/sync.js');
const { getIceServers } = require('../server/ice-servers.js');
const { findBannedTerm } = await import('../movies/js/session/copy.js');

async function startTestServer() {
  const app = express();
  const SECTION_ROUTES = [
    { paths: ['/home'], file: path.join(ROOT, 'home.html') },
    { paths: ['/movies', '/movies/'], file: path.join(ROOT, 'movies/index.html') },
  ];
  SECTION_ROUTES.forEach(({ paths, file }) => {
    app.get(paths, (req, res) => {
      const isIframe = req.query.embedded === '1' || req.headers['sec-fetch-dest'] === 'iframe';
      const code = (req.query.code || '').trim();
      if (!isIframe && code && req.query.standalone !== '1') {
        return res.sendFile(path.join(ROOT, 'room.html'));
      }
      return res.sendFile(file);
    });
  });
  app.get(['/room', '/room/'], (_req, res) => res.sendFile(path.join(ROOT, 'room.html')));
  app.get('/api/ice-servers', (_req, res) => res.json({ iceServers: getIceServers() }));
  app.post('/api/analytics/event', (_req, res) => res.json({ ok: true }));
  app.use(express.static(ROOT));

  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { server, port, baseUrl: `http://localhost:${port}` };
}

async function run() {
  const { server, baseUrl } = await startTestServer();
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });

  try {
    // 1) Demo mode walkthrough across Desktop & Mobile viewports + DOM vocabulary & layout check
    const demoPage = await browser.newPage();
    const demoErrors = [];
    demoPage.on('pageerror', (e) => demoErrors.push(e.message));
    demoPage.on('console', (msg) => {
      if (msg.type() === 'error') demoErrors.push(msg.text());
    });
    demoPage.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('favicon')) {
        demoErrors.push(`HTTP ${res.status()} ${res.url()}`);
      }
    });

    await demoPage.setViewport({ width: 1280, height: 800 });
    await demoPage.goto(`${baseUrl}/movies/?demo=1`, { waitUntil: 'networkidle0' });

    const demoBtnCount = await demoPage.$$eval('#mv-demo-bar .mv-demo-btn', (els) => els.length);
    assert.ok(demoBtnCount >= 10, `Expected >= 10 demo states, got ${demoBtnCount}`);

    for (let i = 0; i < demoBtnCount; i++) {
      await demoPage.$$eval('#mv-demo-bar .mv-demo-btn', (els, idx) => els[idx].click(), i);
      await new Promise((r) => setTimeout(r, 450));
      const check = await demoPage.evaluate(() => ({
        text: document.body.innerText,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      }));
      assert.equal(check.overflow, false, `Horizontal overflow at demo state ${i}`);
      const banned = findBannedTerm(check.text);
      assert.equal(banned, null, `Banned term "${banned}" rendered in demo state ${i}: ${check.text}`);
    }

    // Check mobile viewport (390x844) in demo mode
    await demoPage.setViewport({ width: 390, height: 844 });
    await demoPage.$$eval('#mv-demo-bar .mv-demo-btn', (els) => els[1].click()); // Viewer Invitation
    await new Promise((r) => setTimeout(r, 150));
    const mobileOverflow = await demoPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(mobileOverflow, false, 'Mobile viewport has horizontal overflow');
    assert.deepEqual(demoErrors, [], `Demo page errors: ${demoErrors.join('; ')}`);
    console.log('✓ Demo states & Desktop/Mobile layout + DOM vocabulary verified');

    // 2) Dual-mode UI + Real 2-client WebRTC + OPFS + Service Worker + Video playback E2E inside room.html
    const ctxHost = await browser.createBrowserContext();
    const ctxViewer = await browser.createBrowserContext();
    const hostPage = await ctxHost.newPage();
    const viewerPage = await ctxViewer.newPage();

    const hostErrors = [];
    const viewerErrors = [];
    hostPage.on('pageerror', (e) => hostErrors.push(e.message));
    viewerPage.on('pageerror', (e) => viewerErrors.push(e.message));
    hostPage.on('console', (m) => { if (m.type() === 'error') hostErrors.push(m.text()); });
    viewerPage.on('console', (m) => { if (m.type() === 'error') viewerErrors.push(m.text()); });

    await hostPage.goto(`${baseUrl}/movies/?code=E2E777`, { waitUntil: 'networkidle0' });
    await viewerPage.goto(`${baseUrl}/movies/?code=E2E777`, { waitUntil: 'networkidle0' });

    // Grab the movies iframe inside room.html on both pages
    const getMoviesFrame = async (page) => {
      for (let i = 0; i < 40; i++) {
        const frame = page.frames().find((f) => f !== page.mainFrame() && f.url().includes('/movies/'));
        if (frame) {
          const ready = await frame.evaluate(() => Boolean(document.getElementById('mv-mode-chooser'))).catch(() => false);
          if (ready) return frame;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('Movies iframe never loaded');
    };

    const hostFrame = await getMoviesFrame(hostPage);
    const viewerFrame = await getMoviesFrame(viewerPage);

    // Test Classic mode & Switch back on Host
    await hostFrame.click('#mv-pick-local');
    await hostFrame.waitForSelector('#mv-empty-text:not([hidden])');
    await hostFrame.click('#mv-switch-mode-btn');
    await hostFrame.waitForSelector('#mv-mode-chooser:not([hidden])');

    // Enter Shared mode on Host
    await hostFrame.click('#mv-pick-shared');
    await hostFrame.waitForSelector('#mv-stream-stage:not([hidden])');

    // Synthesize a playable WebM video clip via Canvas+MediaRecorder inside Host browser and feed it via file input
    const tmpVideoPath = path.join('/tmp', `snuggle-test-${Date.now()}.webm`);
    const base64Webm = await hostFrame.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 180;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(15);
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp8') ? 'video/webm;codecs=vp8' : 'video/webm';
      const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 200000 });
      const chunks = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      const stopped = new Promise((res) => { rec.onstop = res; });
      rec.start();
      for (let i = 0; i < 20; i++) {
        ctx.fillStyle = `hsl(${i * 15}, 70%, 45%)`;
        ctx.fillRect(0, 0, 320, 180);
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(`Frame ${i}`, 90, 100);
        await new Promise((r) => setTimeout(r, 110)); // ~2.2s clip
      }
      rec.stop();
      await stopped;
      const blob = new Blob(chunks, { type: 'video/webm' });
      const buf = new Uint8Array(await blob.arrayBuffer());
      let bin = '';
      for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
      return btoa(bin);
    });
    fs.writeFileSync(tmpVideoPath, Buffer.from(base64Webm, 'base64'));

    const fileInput = await hostFrame.$('#mv-stream-video-input');
    await fileInput.uploadFile(tmpVideoPath);

    // Wait for Host preview Movie Card with poster & Share movie CTA
    await hostFrame.waitForFunction(() => {
      const btn = Array.from(document.querySelectorAll('#mv-stream-card button')).find((b) => b.textContent.includes('Share movie'));
      return Boolean(btn);
    }, { timeout: 10000 });

    // Verify zero data-usage warnings on Host preview
    const hostCardText = await hostFrame.$eval('#mv-stream-card', (el) => el.innerText);
    assert.equal(/mobile data|wi-fi|gentler on your plan/i.test(hostCardText), false, 'Should have no data usage warnings');

    // Click Share movie
    await hostFrame.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('#mv-stream-card button')).find((b) => b.textContent.includes('Share movie'));
      btn.click();
    });

    // Viewer automatically sees the Invitation Card with Join button (and zero data-usage warning)!
    await viewerFrame.waitForFunction(() => {
      const btn = Array.from(document.querySelectorAll('#mv-stream-card button')).find((b) => b.textContent.trim() === 'Join');
      return Boolean(btn);
    }, { timeout: 10000 });
    const viewerCardText = await viewerFrame.$eval('#mv-stream-card', (el) => el.innerText);
    assert.equal(/mobile data|wi-fi|gentler on your plan/i.test(viewerCardText), false, 'Viewer invite should have no data usage warnings');

    // Viewer taps Join -> WebRTC DataChannel + OPFS + ServiceWorker + SyncGate prepare -> automatically starts playing!
    await viewerFrame.evaluate(() => {
      const btn = Array.from(document.querySelectorAll('#mv-stream-card button')).find((b) => b.textContent.trim() === 'Join');
      btn.click();
    });

    try {
      await hostFrame.waitForFunction(() => {
        const v = document.querySelector('#gesture-player video');
        return v && !v.paused && document.querySelector('#mv-player-section:not([hidden])');
      }, { timeout: 20000 });

      await viewerFrame.waitForFunction(() => {
        const v = document.querySelector('#gesture-player video');
        return v && !v.paused && document.querySelector('#mv-player-section:not([hidden])');
      }, { timeout: 20000 });
    } catch (waitErr) {
      const dump = async (f) => f.evaluate(async () => {
        const v = document.querySelector('#gesture-player video');
        const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/movies/') : null;
        return {
          cardText: document.getElementById('mv-stream-card')?.innerText,
          playerHidden: document.getElementById('mv-player-section')?.hidden,
          hasController: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
          swState: reg && reg.active ? reg.active.state : null,
          videoState: v ? { paused: v.paused, readyState: v.readyState, duration: v.duration, videoWidth: v.videoWidth, src: v.currentSrc || v.src, error: v.error ? { code: v.error.code, msg: v.error.message } : null } : null,
        };
      }).catch((e) => ({ evalError: e.message }));
      console.error('E2E DUMP:', JSON.stringify({ host: await dump(hostFrame), viewer: await dump(viewerFrame), hostErrors, viewerErrors }, null, 2));
      throw waitErr;
    }

    // Verify viewer video actually has valid dimensions & Service Worker active!
    const viewerPlayback = await viewerFrame.evaluate(async () => {
      const v = document.querySelector('#gesture-player video');
      const reg = await navigator.serviceWorker.getRegistration('/movies/');
      return {
        src: v.currentSrc || v.src,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        paused: v.paused,
        swActive: Boolean(reg && reg.active),
      };
    });
    assert.ok(viewerPlayback.src.includes('/movies/stream/'), `Expected SW stream URL, got ${viewerPlayback.src}`);
    assert.equal(viewerPlayback.videoWidth, 320);
    assert.equal(viewerPlayback.videoHeight, 180);
    assert.equal(viewerPlayback.swActive, true);

    // Viewer clicks Leave movie -> OPFS directory should be wiped (0 bytes!)
    await viewerFrame.click('#mv-stream-leave-btn');
    await viewerFrame.waitForSelector('#mv-mode-chooser:not([hidden])');
    const opfsRemaining = await viewerFrame.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      try {
        const appDir = await root.getDirectoryHandle('snuggle-stream');
        const names = [];
        for await (const [n] of appDir.entries()) names.push(n);
        return names.length;
      } catch {
        return 0;
      }
    });
    assert.equal(opfsRemaining, 0, 'OPFS should be empty after leaving movie');

    assert.deepEqual(hostErrors, [], `Host page errors: ${hostErrors.join('; ')}`);
    assert.deepEqual(viewerErrors, [], `Viewer page errors: ${viewerErrors.join('; ')}`);
    console.log('✓ End-to-end 2-client WebRTC + OPFS + Service Worker playback & cleanup verified!');

    fs.rmSync(tmpVideoPath, { force: true });
    await ctxHost.close();
    await ctxViewer.close();
  } finally {
    await browser.close();
    teardownWebSocket();
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
