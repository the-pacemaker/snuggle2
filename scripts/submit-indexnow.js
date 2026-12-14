/* =============================================
   SNUGGLE — IndexNow URL Submission Script
   Notifies Bing, ChatGPT Search partners, Seznam,
   Naver, and Yandex immediately after deploying.
   Usage: npm run indexnow
   ============================================= */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const { PUBLIC_PAGES, getSiteUrl, getIndexNowKey } = require('../server/seo');

async function submitIndexNow() {
  const siteUrl = getSiteUrl();
  const key = getIndexNowKey();
  const host = new URL(siteUrl).host;
  const urlList = PUBLIC_PAGES.map((p) => (p.path === '/' ? `${siteUrl}/` : `${siteUrl}${p.path}`));

  const payload = {
    host,
    key,
    keyLocation: `${siteUrl}/${key}.txt`,
    urlList
  };

  console.log('[IndexNow] Submitting URLs to api.indexnow.org:', urlList);
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload)
  });

  const body = await res.text();
  if (res.ok || res.status === 202) {
    console.log(`[IndexNow] Success (HTTP ${res.status}). Verified via ${payload.keyLocation}`);
  } else {
    console.error(`[IndexNow] Failed (HTTP ${res.status}):`, body);
    process.exitCode = 1;
  }
}

submitIndexNow().catch((err) => {
  console.error('[IndexNow] Error:', err.message);
  process.exitCode = 1;
});
