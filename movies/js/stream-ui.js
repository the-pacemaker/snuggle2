/* =============================================
   SNUGGLE — Shared Movie Stream UI
   Imports ONLY from ./session/index.js (clean boundary).
   Renders chooser/host/viewer/preparing/ready/playback overlays,
   presence chips, ?demo=1 walker, and ?debug=1 diagnostics.
   ============================================= */

import {
  CONFIG,
  PHASES,
  ERRORS,
  MODE_COPY,
  WAITING_COPY,
  BANNERS,
  PRESENCE_LABELS,
  getDataNote,
  getErrorCopy,
  getPhaseCopy,
  formatRuntime,
  checkStreamSupport,
  DEMO_STATES,
} from './session/index.js';

const RING_R = 34;
const RING_CIRC = 2 * Math.PI * RING_R;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function svgIcon(inner, size = 22) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = inner;
  return s;
}

export class StreamUI {
  constructor({
    player,
    session,
    onSwitchToLocal,
    onSwitchToChooser,
    isDemo = false,
    isDebug = false,
  }) {
    this.player = player;
    this.session = session;
    this.onSwitchToLocal = onSwitchToLocal;
    this.onSwitchToChooser = onSwitchToChooser;
    this.isDemo = isDemo;
    this.isDebug = isDebug;

    this.$ = {
      streamStage: document.getElementById('mv-stream-stage'),
      dropZone: document.getElementById('mv-stream-drop-zone'),
      backdrop: document.getElementById('mv-stream-backdrop'),
      card: document.getElementById('mv-stream-card'),
      videoInput: document.getElementById('mv-stream-video-input'),
      subInput: document.getElementById('mv-stream-sub-input'),
      playerSection: document.getElementById('mv-player-section'),
      emptyText: document.getElementById('mv-empty-text'),
      nowPlaying: document.getElementById('yt-now-playing'),
      localHint: document.getElementById('mv-local-hint'),
      streamFooter: document.getElementById('mv-stream-footer'),
      subsBtn: document.getElementById('mv-stream-subs-btn'),
      leaveBtn: document.getElementById('mv-stream-leave-btn'),
      banner: document.getElementById('mv-banner'),
      bannerText: document.getElementById('mv-banner-text'),
      bannerClose: document.getElementById('mv-banner-close'),
      liveRegion: document.getElementById('mv-live-region'),
      demoBar: document.getElementById('mv-demo-bar'),
      debugPanel: document.getElementById('mv-debug-panel'),
    };

    this.active = false;
    this.preview = null; // { file, subtitleFile, prep }
    this.waitingOnly = false;
    this.lastView = null;
    this.holdDelayTimer = null;
    this.holdOverlayVisible = false;
    this.tapToPlayNotice = false;
    this.debugTimer = null;
    this.lastAnnouncement = '';

    this._mountPlayerHud();
    this._bindEvents();
    this._initDemoAndDebug();
  }

  _mountPlayerHud() {
    const gpRoot = this.player && this.player.$ && this.player.$.root;
    if (!gpRoot) return;

    this.hudLayer = el('div', { className: 'mv-hud-layer', hidden: true });
    this.hudTop = el('div', { className: 'mv-hud-top' });
    this.presenceGroup = el('div', { className: 'mv-presence-group' });
    this.chipMe = this._makePresenceChip();
    this.chipOther = this._makePresenceChip();
    this.presenceGroup.append(this.chipMe.el, this.chipOther.el);

    this.reconnectPill = el('div', { className: 'mv-reconnect-pill', hidden: true });
    this.hudTop.append(this.presenceGroup);
    this.hudLayer.append(this.hudTop, this.reconnectPill);

    this.centerOverlay = el('div', { className: 'mv-center-overlay', role: 'status', 'aria-live': 'polite' });
    this.centerBox = el('div', { className: 'mv-center-box' });
    this.centerOverlay.append(this.centerBox);

    gpRoot.append(this.hudLayer, this.centerOverlay);
  }

  _makePresenceChip() {
    const ring = el('span', { className: 'mv-presence-ring', 'aria-hidden': 'true' });
    const label = el('span', { textContent: '' });
    const node = el('span', { className: 'mv-presence-chip', 'data-state': 'ready' }, [ring, label]);
    return { el: node, label };
  }

  _bindEvents() {
    const $ = this.$;

    if ($.bannerClose) {
      $.bannerClose.addEventListener('click', () => { $.banner.hidden = true; });
    }

    if ($.videoInput) {
      $.videoInput.addEventListener('change', () => {
        const f = $.videoInput.files && $.videoInput.files[0];
        $.videoInput.value = '';
        if (f) this._handlePickedVideo(f);
      });
    }

    if ($.subInput) {
      $.subInput.addEventListener('change', () => {
        const f = $.subInput.files && $.subInput.files[0];
        $.subInput.value = '';
        if (f) this._handlePickedSubtitle(f);
      });
    }

    if ($.dropZone) {
      let depth = 0;
      const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
      $.dropZone.addEventListener('dragenter', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth += 1;
        $.card.classList.add('mv-stream-card--drop');
      });
      $.dropZone.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
      $.dropZone.addEventListener('dragleave', () => {
        depth = Math.max(0, depth - 1);
        if (!depth) $.card.classList.remove('mv-stream-card--drop');
      });
      $.dropZone.addEventListener('drop', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth = 0;
        $.card.classList.remove('mv-stream-card--drop');
        const f = e.dataTransfer.files && e.dataTransfer.files[0];
        if (!f) return;
        if (/\.(srt|vtt|ass|ssa)$/i.test(f.name)) this._handlePickedSubtitle(f);
        else this._handlePickedVideo(f);
      });
    }

    if ($.subsBtn) {
      $.subsBtn.addEventListener('click', () => this.player.openSheet('subs'));
    }

    if ($.leaveBtn) {
      $.leaveBtn.addEventListener('click', async () => {
        this.preview = null;
        this.waitingOnly = false;
        await this.session.leave(true);
        if (this.onSwitchToChooser) this.onSwitchToChooser();
      });
    }

    this._unsubscribe = this.session.view.subscribe((view) => {
      this.lastView = view;
      if (this.active) this._render(view);
    });
  }

  _initDemoAndDebug() {
    if (this.isDemo && this.$.demoBar) {
      this.$.demoBar.hidden = false;
      this.$.demoBar.textContent = '';
      const heading = el('span', {
        textContent: 'Demo states:',
        style: 'font-size:12px;font-weight:700;color:#f4a261;margin-right:4px;',
      });
      this.$.demoBar.append(heading);
      DEMO_STATES.forEach((item, idx) => {
        const b = el('button', {
          type: 'button',
          className: `mv-demo-btn${idx === 0 ? ' is-active' : ''}`,
          textContent: item.label,
          onClick: () => {
            this.$.demoBar.querySelectorAll('.mv-demo-btn').forEach((n) => n.classList.remove('is-active'));
            b.classList.add('is-active');
            this.session.setScenario(item.patch);
          },
        });
        this.$.demoBar.append(b);
      });
    }

    if (this.isDebug && this.$.debugPanel) {
      this.$.debugPanel.hidden = false;
      this.debugTimer = setInterval(() => {
        if (!this.active || !this.session.getDebugInfo) return;
        this.$.debugPanel.textContent = JSON.stringify(this.session.getDebugInfo(), null, 2);
      }, 500);
    }
  }

  show() {
    this.active = true;
    this.player.setExternalController({
      play: () => this.session.play(),
      pause: () => this.session.pause(),
      seek: (sec) => this.session.seek(sec),
    });
    if (this.$.emptyText) this.$.emptyText.hidden = true;
    if (this.$.nowPlaying) this.$.nowPlaying.hidden = true;
    if (this.$.localHint) this.$.localHint.hidden = true;
    if (this.$.streamFooter) this.$.streamFooter.hidden = false;
    this._render(this.lastView || this.session.view.get());
  }

  hide() {
    this.active = false;
    clearTimeout(this.holdDelayTimer);
    this.holdDelayTimer = null;
    this.holdOverlayVisible = false;
    this.tapToPlayNotice = false;
    this.preview = null;
    this.waitingOnly = false;

    if (this.$.streamStage) this.$.streamStage.hidden = true;
    if (this.$.streamFooter) this.$.streamFooter.hidden = true;
    if (this.hudLayer) this.hudLayer.hidden = true;
    if (this.centerOverlay) this.centerOverlay.classList.remove('is-visible');
    if (this.player) this.player.setExternalController(null);
  }

  showBanner(kind) {
    if (!this.$.banner || !this.$.bannerText) return;
    if (kind === 'slow_connection') {
      this.$.bannerText.textContent = BANNERS.slowConnection;
      this.$.banner.hidden = false;
    } else if (kind === 'host_tab_hidden') {
      this.$.bannerText.textContent = BANNERS.hostTabHidden;
      this.$.banner.hidden = false;
    } else if (kind === 'tap_to_play') {
      this.tapToPlayNotice = true;
      if (this.active && this.lastView) this._renderPlaybackOverlays(this.lastView);
    }
  }

  async _handlePickedVideo(file) {
    this.waitingOnly = false;
    this.preview = null;
    this._renderLoadingPreview(file.name);
    const prep = await this.session.prepareLocalMovie(file, null);
    if (!prep.ok) return; // session moved to FAILED and subscribed render will display error
    this.preview = { file, subtitleFile: null, prep };
    this._render(this.session.view.get());
  }

  async _handlePickedSubtitle(file) {
    if (this.preview) {
      const prep = await this.session.prepareLocalMovie(this.preview.file, file);
      if (prep.ok) {
        this.preview.subtitleFile = file;
        this.preview.prep = prep;
        this._render(this.session.view.get());
      }
      return;
    }
    if (this.lastView && (this.lastView.phase === PHASES.OFFERING || this.lastView.phase === PHASES.PREPARING || this.lastView.phase === PHASES.READY || this.lastView.phase === PHASES.PLAYING || this.lastView.phase === PHASES.PAUSED)) {
      await this.session.setSubtitleDuringSession(file);
    }
  }

  _renderLoadingPreview(fileName) {
    this.$.playerSection.hidden = true;
    this.$.streamStage.hidden = false;
    this.$.backdrop.style.backgroundImage = '';
    this.$.card.textContent = '';
    this.$.card.append(
      el('h2', { className: 'mv-card-title', textContent: 'Checking your video' }),
      el('p', { className: 'mv-card-support', textContent: fileName || 'Opening file...' })
    );
  }

  _announce(text) {
    if (!text || text === this.lastAnnouncement || !this.$.liveRegion) return;
    this.lastAnnouncement = text;
    this.$.liveRegion.textContent = text;
  }

  _isPlaybackPhase(phase) {
    return (
      phase === PHASES.PLAYING ||
      phase === PHASES.PAUSED ||
      phase === PHASES.HOLDING ||
      phase === PHASES.SEEKING ||
      phase === PHASES.RECONNECTING
    );
  }

  _render(view) {
    if (!this.active || !view) return;

    const inPlayback = this._isPlaybackPhase(view.phase);
    if (inPlayback) {
      this.$.streamStage.hidden = true;
      this.$.playerSection.hidden = false;
      this.$.emptyText.hidden = true;
      this.$.nowPlaying.hidden = true;
      this.$.localHint.hidden = true;
      this.$.streamFooter.hidden = false;

      if (this.isDemo && view.movie && view.movie.posterUrl && this.player && this.player.$ && this.player.$.video) {
        this.player.$.video.poster = view.movie.posterUrl;
      }
      if (this.player.$.root.dataset.state !== 'ready') {
        this.player.setExternalReady((view.movie && view.movie.title) || 'Movie');
      }
      if (typeof view.readyAheadSec === 'number') {
        this.player.setExternalBufferedSec(view.readyAheadSec);
      }
      this._renderPlaybackOverlays(view);
      return;
    }

    // Pre-playback or post-playback cards (plus Demo mode showcase)
    this.$.playerSection.hidden = true;
    this.$.streamStage.hidden = false;
    if (this.hudLayer) this.hudLayer.hidden = true;
    if (this.centerOverlay) this.centerOverlay.classList.remove('is-visible');

    const poster = (this.preview && this.preview.prep.movie.posterUrl) || (view.movie && view.movie.posterUrl) || '';
    this.$.backdrop.style.backgroundImage = poster ? `url("${poster}")` : '';
    this.$.card.textContent = '';

    if (view.phase === PHASES.IDLE && this.preview) {
      this._renderHostPreviewCard();
      return;
    }

    if (view.phase === PHASES.IDLE) {
      this._renderIdleCard();
      return;
    }

    const copy = getPhaseCopy(view, {
      countdown: view.countdown,
      seekTargetSec: view.seekTargetSec,
    });
    this._announce(copy.headline);

    if (view.phase === PHASES.OFFERING) {
      this._renderOfferingCard(view, copy);
    } else if (view.phase === PHASES.PREPARING || view.phase === PHASES.READY) {
      this._renderPreparingOrReadyCard(view, copy);
    } else if (view.phase === PHASES.ENDED) {
      this._renderEndedCard(view, copy);
    } else if (view.phase === PHASES.FAILED) {
      this._renderFailedCard(view, copy);
    } else {
      // Demo mode playback-state preview card
      this._renderDemoPhaseCard(view, copy);
    }
  }

  _renderIdleCard() {
    const support = checkStreamSupport();
    if (!support.ok && !this.isDemo) {
      const err = getErrorCopy(ERRORS.BROWSER_UNSUPPORTED, 'host');
      this.$.card.append(
        el('h2', { className: 'mv-card-title', textContent: err.headline }),
        el('p', { className: 'mv-card-support', textContent: err.support }),
        el('div', { className: 'mv-actions' }, [
          el('button', {
            type: 'button',
            className: 'mv-btn mv-btn--primary',
            textContent: err.actionLabel,
            onClick: () => { if (this.onSwitchToLocal) this.onSwitchToLocal(); },
          }),
        ])
      );
      return;
    }

    if (this.waitingOnly) {
      this.$.card.append(
        el('div', { className: 'mv-ready-pulse', 'aria-hidden': 'true' }, [
          svgIcon('<polygon points="5 3 19 12 5 21 5 3"/>', 24),
        ]),
        el('h2', { className: 'mv-card-title', textContent: WAITING_COPY.title }),
        el('p', { className: 'mv-card-support', textContent: WAITING_COPY.subtitle }),
        el('div', { className: 'mv-actions' }, [
          el('button', {
            type: 'button',
            className: 'mv-btn mv-btn--secondary',
            textContent: WAITING_COPY.hostInsteadBtn,
            onClick: () => { this.waitingOnly = false; this._render(this.session.view.get()); },
          }),
        ])
      );
      return;
    }

    this.$.card.append(
      el('div', { className: 'mv-inline-head' }, [
        svgIcon('<rect x="2" y="4" width="20" height="16" rx="3"/><polygon points="10 9 16 12 10 15 10 9"/>', 24),
        el('h2', { className: 'mv-card-title', textContent: 'Pick a video from your device' }),
      ]),
      el('p', { className: 'mv-card-support', textContent: 'MP4 works best across phones and browsers. If your friend picks first, their invite appears right here.' }),
      el('div', { className: 'mv-actions' }, [
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--primary',
          textContent: 'Choose video file',
          onClick: () => this.$.videoInput && this.$.videoInput.click(),
        }),
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--secondary',
          textContent: 'Wait for your friend',
          onClick: () => { this.waitingOnly = true; this._render(this.session.view.get()); },
        }),
      ])
    );
  }

  _makePosterBox(movie, overlayChild = null) {
    const box = el('div', { className: 'mv-poster-box' });
    if (movie && movie.posterUrl) {
      box.append(el('img', { className: 'mv-poster-img', src: movie.posterUrl, alt: '' }));
    } else {
      box.append(el('div', { className: 'mv-poster-placeholder', 'aria-hidden': 'true' }, [
        svgIcon('<rect x="2" y="4" width="20" height="16" rx="3"/><polygon points="10 9 16 12 10 15 10 9"/>', 36),
      ]));
    }
    if (overlayChild) box.append(overlayChild);
    return box;
  }

  _makeMetaRow(movie) {
    if (!movie) return null;
    const chips = [
      el('span', { className: 'mv-meta-chip', textContent: formatRuntime(movie.durationSec) }),
    ];
    if (movie.hasSubtitles) {
      chips.push(el('span', { className: 'mv-meta-chip', textContent: 'Subtitles included' }));
    }
    return el('div', { className: 'mv-meta-row' }, chips);
  }

  _renderHostPreviewCard() {
    const { file, subtitleFile, prep } = this.preview;
    const movie = prep.movie;

    const subText = prep.subtitleError
      ? "We couldn't read those subtitles. You can pick another file or continue without them."
      : subtitleFile
        ? `Subtitles: ${subtitleFile.name}`
        : 'Add subtitles (optional)';

    this.$.card.append(
      this._makePosterBox(movie),
      el('h2', { className: 'mv-card-title', textContent: movie.title }),
      this._makeMetaRow(movie),
      el('p', { className: 'mv-data-note', textContent: getDataNote('host', movie) }),
      el('button', {
        type: 'button',
        className: 'mv-btn mv-btn--ghost',
        textContent: subText,
        onClick: () => this.$.subInput && this.$.subInput.click(),
      }),
      el('div', { className: 'mv-actions' }, [
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--primary',
          textContent: 'Share movie',
          onClick: async () => {
            const p = this.preview;
            this.preview = null;
            await this.session.host(p.file, p.subtitleFile, p.prep);
          },
        }),
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--secondary',
          textContent: 'Pick another video',
          onClick: () => {
            this.preview = null;
            this.$.videoInput && this.$.videoInput.click();
          },
        }),
      ])
    );
  }

  _renderOfferingCard(view, copy) {
    const movie = view.movie;
    if (view.role === 'host') {
      this.$.card.append(
        this._makePosterBox(movie),
        el('h2', { className: 'mv-card-title', textContent: copy.headline }),
        el('p', { className: 'mv-card-support', textContent: copy.support }),
        this._makeMetaRow(movie),
        el('div', { className: 'mv-actions' }, [
          el('button', {
            type: 'button',
            className: 'mv-btn mv-btn--secondary',
            textContent: 'Cancel',
            onClick: () => this.session.leave(true),
          }),
        ])
      );
      return;
    }

    // Viewer invitation card
    this.$.card.append(
      this._makePosterBox(movie),
      el('h2', { className: 'mv-card-title', textContent: copy.headline }),
      this._makeMetaRow(movie),
      el('p', { className: 'mv-data-note', textContent: copy.support }),
      el('div', { className: 'mv-actions' }, [
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--primary',
          textContent: copy.primaryLabel || 'Join',
          onClick: () => this.session.join(),
        }),
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--secondary',
          textContent: copy.secondaryLabel || 'Not now',
          onClick: () => {
            if (this.session.declineOffer) this.session.declineOffer();
            if (this.onSwitchToChooser) this.onSwitchToChooser();
          },
        }),
      ])
    );
  }

  _renderPreparingOrReadyCard(view, copy) {
    const movie = view.movie;
    let overlayContent;

    if (view.countdown != null && view.countdown > 0) {
      overlayContent = el('div', { className: 'mv-poster-scrim' }, [
        el('div', { className: 'mv-countdown-num', textContent: String(view.countdown) }),
      ]);
    } else if (view.phase === PHASES.READY) {
      overlayContent = el('div', { className: 'mv-poster-scrim' }, [
        el('div', { className: 'mv-ready-pulse', 'aria-hidden': 'true' }, [
          svgIcon('<polygon points="7 4 20 12 7 20 7 4"/>', 24),
        ]),
      ]);
    } else {
      const pct = Math.max(0, Math.min(100, Math.round((view.prepareProgress || 0) * 100)));
      const offset = RING_CIRC * (1 - pct / 100);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', 'mv-ring');
      svg.setAttribute('viewBox', '0 0 82 82');
      svg.setAttribute('aria-hidden', 'true');
      svg.innerHTML = `<circle class="mv-ring__track" cx="41" cy="41" r="${RING_R}"/><circle class="mv-ring__fill" cx="41" cy="41" r="${RING_R}" stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}"/>`;

      const ringWrap = el('div', { className: 'mv-ring-wrap' }, [
        svg,
        el('span', { className: 'mv-ring-pct', textContent: `${pct}%` }),
      ]);
      overlayContent = el('div', { className: 'mv-poster-scrim' }, [ringWrap]);
    }

    const actions = [];
    if (view.phase === PHASES.READY && view.role === 'host' && !(view.countdown > 0)) {
      actions.push(el('button', {
        type: 'button',
        className: 'mv-btn mv-btn--primary',
        textContent: copy.primaryLabel || 'Play for both',
        onClick: () => this.session.play(),
      }));
    }
    actions.push(el('button', {
      type: 'button',
      className: 'mv-btn mv-btn--ghost',
      textContent: 'Cancel',
      onClick: () => this.session.leave(true),
    }));

    this.$.card.append(
      this._makePosterBox(movie, overlayContent),
      el('h2', { className: 'mv-card-title', textContent: copy.headline }),
      el('p', { className: 'mv-card-support', textContent: copy.support }),
      el('div', { className: 'mv-actions' }, actions)
    );
  }

  _renderEndedCard(view, copy) {
    const actions = [];
    if (view.role === 'host') {
      actions.push(el('button', {
        type: 'button',
        className: 'mv-btn mv-btn--primary',
        textContent: copy.primaryLabel || 'Watch another',
        onClick: () => {
          // Trigger picker synchronously inside user click before async cleanup
          if (this.$.videoInput) this.$.videoInput.click();
          this.player.resetToEmpty();
          this.session.leave(true);
        },
      }));
    }
    actions.push(el('button', {
      type: 'button',
      className: view.role === 'host' ? 'mv-btn mv-btn--secondary' : 'mv-btn mv-btn--primary',
      textContent: view.role === 'host' ? (copy.secondaryLabel || 'Done') : (copy.primaryLabel || 'Done'),
      onClick: async () => {
        this.player.resetToEmpty();
        await this.session.leave(true);
        if (this.onSwitchToChooser) this.onSwitchToChooser();
      },
    }));

    this.$.card.append(
      this._makePosterBox(view.movie),
      el('h2', { className: 'mv-card-title', textContent: copy.headline }),
      el('p', { className: 'mv-card-support', textContent: copy.support }),
      el('div', { className: 'mv-actions' }, actions)
    );
  }

  _renderFailedCard(view, copy) {
    const code = view.error && view.error.code;
    const canFallbackLocal = code === ERRORS.UNSUPPORTED_FILE || code === ERRORS.UNPLAYABLE_FOR_VIEWER || code === ERRORS.BROWSER_UNSUPPORTED;

    const actions = [
      el('button', {
        type: 'button',
        className: 'mv-btn mv-btn--primary',
        textContent: copy.primaryLabel || 'Back to options',
        onClick: async () => {
          if (code === ERRORS.UNSUPPORTED_FILE) {
            if (this.$.videoInput) this.$.videoInput.click();
            this.player.resetToEmpty();
            this.session.leave(true);
            return;
          }
          this.player.resetToEmpty();
          await this.session.leave(true);
          if (code === ERRORS.BROWSER_UNSUPPORTED && this.onSwitchToLocal) {
            this.onSwitchToLocal();
          } else if (this.onSwitchToChooser) {
            this.onSwitchToChooser();
          }
        },
      }),
    ];

    if (canFallbackLocal && code !== ERRORS.BROWSER_UNSUPPORTED) {
      actions.push(el('button', {
        type: 'button',
        className: 'mv-btn mv-btn--secondary',
        textContent: 'Use both-device mode',
        onClick: async () => {
          await this.session.leave(true);
          if (this.onSwitchToLocal) this.onSwitchToLocal();
        },
      }));
    }

    this.$.card.append(
      el('div', { className: 'mv-inline-head' }, [
        svgIcon('<circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12.5"/><circle cx="12" cy="16" r="0.6" fill="currentColor"/>', 24),
        el('h2', { className: 'mv-card-title', textContent: copy.headline }),
      ]),
      el('p', { className: 'mv-card-support', textContent: copy.support }),
      el('div', { className: 'mv-actions' }, actions)
    );
  }

  _renderDemoPhaseCard(view, copy) {
    this.$.card.append(
      this._makePosterBox(view.movie),
      el('h2', { className: 'mv-card-title', textContent: copy.headline }),
      el('p', { className: 'mv-card-support', textContent: copy.support })
    );
  }

  _renderPlaybackOverlays(view) {
    if (!this.hudLayer || !this.centerOverlay) return;
    this.hudLayer.hidden = false;

    // Presence chips: color + text label
    const meWaiting = view.phase === PHASES.HOLDING && view.holdCause === 'me';
    this.chipMe.el.setAttribute('data-state', meWaiting ? 'waiting' : 'ready');
    this.chipMe.label.textContent = meWaiting ? PRESENCE_LABELS.meWaiting : PRESENCE_LABELS.meReady;

    const otherReconnecting = view.connection === 'reconnecting' || view.phase === PHASES.RECONNECTING;
    const otherWaiting = view.phase === PHASES.HOLDING && view.holdCause === 'other';
    this.chipOther.el.setAttribute(
      'data-state',
      otherReconnecting ? 'reconnecting' : otherWaiting ? 'waiting' : view.other.present ? 'ready' : 'away'
    );
    this.chipOther.label.textContent = otherReconnecting
      ? PRESENCE_LABELS.otherReconnecting
      : otherWaiting
        ? PRESENCE_LABELS.otherWaiting
        : view.other.present
          ? PRESENCE_LABELS.otherReady
          : PRESENCE_LABELS.otherAway;

    // Reconnecting quiet chip while watching buffered content
    if (view.connection === 'reconnecting' && view.phase !== PHASES.RECONNECTING) {
      const copy = getPhaseCopy({ ...view, phase: PHASES.RECONNECTING });
      this.reconnectPill.textContent = copy.headline;
      this.reconnectPill.hidden = false;
    } else {
      this.reconnectPill.hidden = true;
    }

    // Center overlay logic:
    // - Holding waits 400 ms unless countdown has begun
    // - Seeking / Reconnecting / Tap-to-play show immediately
    const copy = getPhaseCopy(view, {
      countdown: view.countdown,
      seekTargetSec: view.seekTargetSec,
    });

    if (this.tapToPlayNotice) {
      this.centerBox.textContent = '';
      this.centerBox.append(
        el('p', { className: 'mv-center-box__title', textContent: 'Your movie started' }),
        el('p', { className: 'mv-center-box__sub', textContent: 'Tap once so your device allows playback.' }),
        el('button', {
          type: 'button',
          className: 'mv-btn mv-btn--primary',
          textContent: 'Tap to start',
          onClick: () => {
            this.tapToPlayNotice = false;
            const p = this.session.video.play();
            if (p && p.catch) p.catch(() => {});
            this._renderPlaybackOverlays(view);
          },
        })
      );
      this.centerOverlay.classList.add('is-visible');
      return;
    }

    if (view.phase === PHASES.HOLDING) {
      if (view.countdown != null && view.countdown > 0) {
        clearTimeout(this.holdDelayTimer);
        this.holdDelayTimer = null;
        this.holdOverlayVisible = true;
        this._paintCenterMessage(copy.headline, copy.support, view.countdown);
        this.centerOverlay.classList.add('is-visible');
        return;
      }

      if (!this.holdOverlayVisible && !this.holdDelayTimer) {
        this.holdDelayTimer = setTimeout(() => {
          this.holdDelayTimer = null;
          if (this.lastView && this.lastView.phase === PHASES.HOLDING) {
            this.holdOverlayVisible = true;
            const latestCopy = getPhaseCopy(this.lastView, {
              countdown: this.lastView.countdown,
              seekTargetSec: this.lastView.seekTargetSec,
            });
            this._paintCenterMessage(latestCopy.headline, latestCopy.support, this.lastView.countdown);
            this.centerOverlay.classList.add('is-visible');
            this._announce(latestCopy.headline);
          }
        }, CONFIG.HOLD_OVERLAY_DELAY_MS);
      } else if (this.holdOverlayVisible) {
        this._paintCenterMessage(copy.headline, copy.support, null);
        this.centerOverlay.classList.add('is-visible');
      }
      return;
    }

    clearTimeout(this.holdDelayTimer);
    this.holdDelayTimer = null;
    this.holdOverlayVisible = false;

    if (view.phase === PHASES.SEEKING || view.phase === PHASES.RECONNECTING) {
      this._paintCenterMessage(copy.headline, copy.support, view.countdown);
      this.centerOverlay.classList.add('is-visible');
      this._announce(copy.headline);
    } else {
      this.centerOverlay.classList.remove('is-visible');
    }
  }

  _paintCenterMessage(title, sub, countdown) {
    this.centerBox.textContent = '';
    if (countdown != null && countdown > 0) {
      this.centerBox.append(
        el('div', { className: 'mv-center-box__count', textContent: String(countdown) }),
        el('p', { className: 'mv-center-box__title', textContent: title }),
        sub ? el('p', { className: 'mv-center-box__sub', textContent: sub }) : null
      );
    } else {
      this.centerBox.append(
        el('p', { className: 'mv-center-box__title', textContent: title }),
        sub ? el('p', { className: 'mv-center-box__sub', textContent: sub }) : null
      );
    }
  }

  destroy() {
    clearTimeout(this.holdDelayTimer);
    clearInterval(this.debugTimer);
    if (this._unsubscribe) this._unsubscribe();
  }
}
