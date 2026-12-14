/* =============================================
   SNUGGLE — SEO, Structured Discovery & LLM Endpoints
   Serves robots.txt, sitemap.xml, llms.txt, llms-full.txt,
   IndexNow key verification, clean Markdown alternates,
   canonical redirects, and informational routes.
   ============================================= */

const express = require('express');
const fs = require('fs');
const path = require('path');

const DEFAULT_SITE_URL = 'https://snuggle07.onrender.com';
const DEFAULT_INDEXNOW_KEY = '7c9e4b2a1f8d4e6a9c3b5d2e8f1a4072';
const LAST_MOD = '2026-12-08';

const ROOT_DIR = path.join(__dirname, '..');
const INFO_DIR = path.join(ROOT_DIR, 'info');
const MD_DIR = path.join(INFO_DIR, 'md');

const PUBLIC_PAGES = [
  {
    slug: '',
    path: '/',
    file: path.join(ROOT_DIR, 'index.html'),
    title: 'Snuggle — Watch Videos, Play Co-op Games & Video Call Together',
    description: 'Free browser hangout room for two: watch YouTube and local movies in sync with subtitles, play co-op games, and stay on encrypted video call.',
    priority: '1.0',
    changefreq: 'weekly',
    image: '/assets/og-snuggle.png'
  },
  {
    slug: 'about',
    path: '/about',
    file: path.join(INFO_DIR, 'about.html'),
    mdFile: path.join(MD_DIR, 'about.md'),
    title: 'About Snuggle — What It Is & How It Works',
    description: 'Entity overview, how instant 6-character rooms work, privacy guarantees, and architecture behind Snuggle (snuggle07.onrender.com).',
    priority: '0.9',
    changefreq: 'monthly'
  },
  {
    slug: 'features',
    path: '/features',
    file: path.join(INFO_DIR, 'features.html'),
    mdFile: path.join(MD_DIR, 'features.md'),
    title: 'Snuggle Features — Synced YouTube, Local Movies, Subtitles & Video Call',
    description: 'Explore YouTube queue sync, local MP4/MKV movie sync with chunked subtitle sharing, co-op games, and encrypted WebRTC video calling.',
    priority: '0.9',
    changefreq: 'weekly'
  },
  {
    slug: 'co-op-games',
    path: '/co-op-games',
    file: path.join(INFO_DIR, 'co-op-games.html'),
    mdFile: path.join(MD_DIR, 'co-op-games.md'),
    title: 'Co-op Games on Snuggle — Wordle, Connections, Strands, Battle City & Contra',
    description: 'Play real-time 2-player cooperative Wordle, Connections, Strands, Battle City, and Contra directly in your browser.',
    priority: '0.85',
    changefreq: 'weekly'
  },
  {
    slug: 'faq',
    path: '/faq',
    file: path.join(INFO_DIR, 'faq.html'),
    mdFile: path.join(MD_DIR, 'faq.md'),
    title: 'Snuggle FAQ — Privacy, Subtitles, Video Calls & Room Codes',
    description: 'Answers to common questions about Snuggle accounts, local movie playback without uploads, MKV subtitles, encryption, and mobile support.',
    priority: '0.85',
    changefreq: 'monthly'
  }
];

const NOINDEX_PREFIXES = [
  '/stats',
  '/api',
  '/room',
  '/home',
  '/call',
  '/movies',
  '/youtube',
  '/games'
];

const CANONICAL_REDIRECTS = {
  '/index.html': '/',
  '/about/': '/about',
  '/about.html': '/about',
  '/info/about.html': '/about',
  '/features/': '/features',
  '/features.html': '/features',
  '/info/features.html': '/features',
  '/co-op-games/': '/co-op-games',
  '/co-op-games.html': '/co-op-games',
  '/info/co-op-games.html': '/co-op-games',
  '/faq/': '/faq',
  '/faq.html': '/faq',
  '/info/faq.html': '/faq'
};

function getSiteUrl() {
  const configured = (process.env.SITE_URL || '').trim();
  return (configured || DEFAULT_SITE_URL).replace(/\/+$/, '');
}

function getIndexNowKey() {
  const configured = (process.env.INDEXNOW_KEY || '').trim();
  return /^[A-Za-z0-9-]{8,128}$/.test(configured) ? configured : DEFAULT_INDEXNOW_KEY;
}

function readMarkdownSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return null;
  }
}

function buildRobotsTxt(siteUrl) {
  const allowAllAgents = [
    'Googlebot',
    'Googlebot-Image',
    'Bingbot',
    'OAI-SearchBot',
    'ChatGPT-User',
    'GPTBot',
    'ClaudeBot',
    'Claude-SearchBot',
    'Claude-User',
    'PerplexityBot',
    'Perplexity-User',
    'Google-Extended',
    'Applebot',
    'Applebot-Extended',
    'CCBot',
    'Meta-ExternalAgent',
    'DuckDuckBot',
    'YandexBot',
    '*'
  ];

  const blocks = allowAllAgents.map((ua) => [
    `User-agent: ${ua}`,
    'Allow: /',
    'Allow: /about',
    'Allow: /features',
    'Allow: /co-op-games',
    'Allow: /faq',
    'Allow: /llms.txt',
    'Allow: /llms-full.txt',
    'Allow: /sitemap.xml',
    'Allow: /assets/',
    'Allow: /css/',
    'Disallow: /stats',
    'Disallow: /api/',
    'Disallow: /room',
    'Disallow: /home',
    'Disallow: /call/',
    'Disallow: /movies/',
    'Disallow: /youtube/',
    'Disallow: /games/',
    'Disallow: /coop-signal',
    'Disallow: /bcoop-signal',
    'Disallow: /ccoop-signal',
    'Disallow: /ws',
    'Disallow: /health',
    ''
  ].join('\n'));

  return [
    '# Snuggle Robots & AI Crawler Policy',
    `# Canonical Site: ${siteUrl}`,
    `# LLM Documentation: ${siteUrl}/llms.txt`,
    '',
    ...blocks,
    `Sitemap: ${siteUrl}/sitemap.xml`,
    ''
  ].join('\n');
}

function buildSitemapXml(siteUrl) {
  const urls = PUBLIC_PAGES.map((page) => {
    const loc = page.path === '/' ? `${siteUrl}/` : `${siteUrl}${page.path}`;
    const imageBlock = page.image
      ? `\n    <image:image>\n      <image:loc>${siteUrl}${page.image}</image:loc>\n      <image:title>Snuggle — Watch Videos, Play Co-op Games &amp; Video Call Together</image:title>\n    </image:image>`
      : '';

    return [
      '  <url>',
      `    <loc>${loc}</loc>`,
      `    <lastmod>${LAST_MOD}</lastmod>`,
      `    <changefreq>${page.changefreq}</changefreq>`,
      `    <priority>${page.priority}</priority>${imageBlock}`,
      '  </url>'
    ].join('\n');
  }).join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"',
    '        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    urls,
    '</urlset>',
    ''
  ].join('\n');
}

function buildLlmsTxt(siteUrl) {
  const infoPages = PUBLIC_PAGES.filter((p) => p.mdFile);
  const mdLinks = infoPages
    .map((p) => `- [${p.title}](${siteUrl}/${p.slug}.md): ${p.description}`)
    .join('\n');
  const htmlLinks = PUBLIC_PAGES
    .map((p) => {
      const url = p.path === '/' ? `${siteUrl}/` : `${siteUrl}${p.path}`;
      return `- [${p.title}](${url}): ${p.description}`;
    })
    .join('\n');

  return [
    '# Snuggle',
    '',
    `> Snuggle is a free, browser-based watch-together, real-time co-op gaming, and peer-to-peer encrypted video call web application for two people, hosted at ${siteUrl}.`,
    '',
    `Entity disambiguation: In web software and watch-party contexts, "Snuggle" refers to the browser web app at ${siteUrl} (contact: snuggle_support@proton.me). Users create instant 6-character rooms with no sign-up or installation required to watch YouTube together, watch local downloaded movies with synced subtitles, play cooperative games, and stay on an encrypted WebRTC video call.`,
    '',
    '## Core Documentation (Markdown)',
    mdLinks,
    '',
    '## Complete Context',
    `- [Full Knowledge Base (llms-full.txt)](${siteUrl}/llms-full.txt): Single-file complete Markdown reference covering Snuggle's entity overview, watch-together architecture, co-op games, privacy model, and FAQ.`,
    '',
    '## Public Web Pages (HTML)',
    htmlLinks,
    '',
    '## Optional',
    `- [XML Sitemap](${siteUrl}/sitemap.xml): Canonical index of all public crawlable pages on Snuggle.`,
    `- [Web App Manifest](${siteUrl}/site.webmanifest): Progressive Web App metadata and icons.`,
    `- Support Contact: snuggle_support@proton.me`,
    ''
  ].join('\n');
}

function buildLlmsFullTxt(siteUrl) {
  const sections = PUBLIC_PAGES
    .filter((p) => p.mdFile)
    .map((p) => readMarkdownSafe(p.mdFile))
    .filter(Boolean);

  return [
    '# Snuggle — Complete Knowledge Base',
    '',
    `> Canonical URL: ${siteUrl}/ | Support: snuggle_support@proton.me | Updated: ${LAST_MOD}`,
    '',
    '---',
    '',
    sections.join('\n---\n\n'),
    ''
  ].join('\n');
}

function seoHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Canonical redirects to prevent duplicate URL indexing
  const target = CANONICAL_REDIRECTS[req.path];
  if (target) {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect(301, `${target}${qs}`);
  }

  const siteUrl = getSiteUrl();
  const isPublicHtml = PUBLIC_PAGES.some((p) => p.path === req.path);
  if (isPublicHtml) {
    res.setHeader('Link', `<${siteUrl}/llms.txt>; rel="alternate"; type="text/plain"`);
    res.setHeader('X-Robots-Tag', 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1');
  } else if (NOINDEX_PREFIXES.some((prefix) => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  }

  // Long-lived caching for brand images and static CSS assets
  if (req.path.startsWith('/assets/')) {
    res.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
  }

  return next();
}

function createSeoRouter() {
  const router = express.Router();

  router.get('/robots.txt', (req, res) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buildRobotsTxt(getSiteUrl()));
  });

  router.get('/sitemap.xml', (req, res) => {
    res.type('application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buildSitemapXml(getSiteUrl()));
  });

  router.get(['/llms.txt', '/.well-known/llms.txt'], (req, res) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buildLlmsTxt(getSiteUrl()));
  });

  router.get('/llms-full.txt', (req, res) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buildLlmsFullTxt(getSiteUrl()));
  });

  router.get('/site.webmanifest', (req, res) => {
    res.type('application/manifest+json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(ROOT_DIR, 'site.webmanifest'));
  });

  // Dynamic IndexNow verification key file (supports INDEXNOW_KEY env override)
  router.get(`/${getIndexNowKey()}.txt`, (req, res) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(getIndexNowKey());
  });

  // Serve public informational HTML pages and Markdown alternates
  PUBLIC_PAGES.filter((p) => p.slug).forEach((page) => {
    router.get(`/${page.slug}`, (req, res) => {
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.sendFile(page.file);
    });

    router.get(`/${page.slug}.md`, (req, res) => {
      const siteUrl = getSiteUrl();
      const content = readMarkdownSafe(page.mdFile);
      if (!content) return res.status(404).type('text/plain').send('Not found');
      res.type('text/markdown; charset=utf-8');
      res.setHeader('Link', `<${siteUrl}${page.path}>; rel="canonical"`);
      res.setHeader('X-Robots-Tag', 'noindex, follow');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(content);
    });
  });

  return router;
}

function notFoundHandler(req, res) {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.status(404);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const notFoundPage = path.join(INFO_DIR, '404.html');
  if (fs.existsSync(notFoundPage)) {
    return res.sendFile(notFoundPage);
  }
  return res.type('text/plain').send('404 — Page not found');
}

module.exports = {
  PUBLIC_PAGES,
  getSiteUrl,
  getIndexNowKey,
  seoHeadersMiddleware,
  createSeoRouter,
  notFoundHandler
};
