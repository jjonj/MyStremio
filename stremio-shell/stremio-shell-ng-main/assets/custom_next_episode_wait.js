(function () {
  'use strict';

  if (window.self !== window.top || window.StremioCustomEpisodeWait) return;

  // The Continue Watching preview contains only a resume videoId, not a
  // watched bitfield. MetaDetails is the Core model which knows whether each
  // video has actually been watched (also for manually marked episodes).
  const META_MODEL = 'meta_details';
  const STYLE_ID = 'mystremio-episode-wait-styles';
  const HOST_CLASS = 'mystremio-episode-status-host';
  const BADGE_CLASS = 'mystremio-episode-status';
  const TRACK_CLASS = 'mystremio-episode-status-track';
  const CACHE_MS = 15 * 60 * 1000;
  const RECENT_MS = 14 * 24 * 60 * 60 * 1000;
  const STARTED_MS = 60 * 1000; // Core uses a 1 ms offset for "queued, not started".
  const statuses = new Map();
  let coreQueue = Promise.resolve();
  let scanScheduled = false;
  let scanning = false;
  let rescan = false;
  let holds = 0;

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const core = () => window.core || window.services?.core?.transport;
  const onBoard = () => /^#\/(?:\?.*)?$/.test(location.hash || '#/') ||
    /^#\/continuewatching(?:\/|$|\?)/i.test(location.hash || '');

  // Core has a single meta_details slot, shared with the details page and
  // autoplay. Badge lookups may only load into it while the board is idle.
  const boardIdle = () => onBoard() && holds === 0;
  const always = () => true;

  /** Keeps badge lookups off the shared slot until the returned function runs. */
  function hold() {
    holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      holds--;
      scheduleScan();
    };
  }

  function parseTitle(title) {
    if (!title || title.type !== 'series') return null;
    const id = String(title.id || '');
    return /^tt\d{5,12}$/i.test(id) ? id : null;
  }

  function coreQueueTask(fn) {
    const result = coreQueue.then(fn, fn);
    coreQueue = result.catch(() => {});
    return result;
  }

  function readyMeta(state, id) {
    return state?.selected?.metaPath?.id === id &&
      state?.metaItem?.content?.type === 'Ready';
  }

  async function readSeriesFromCore(id, allowed) {
    const service = core();
    if (!service?.getState || !service?.dispatch) return null;

    let state = await service.getState(META_MODEL);
    if (!allowed()) return null;
    if (!readyMeta(state, id)) {
      await service.dispatch({
        action: 'Load',
        args: {
          model: 'MetaDetails',
          args: {
            metaPath: { resource: 'meta', type: 'series', id, extra: [] },
            streamPath: null,
            guessStream: false,
          },
        },
      }, META_MODEL);

      for (let attempt = 0; attempt < 35; attempt++) {
        state = await service.getState(META_MODEL);
        if (readyMeta(state, id)) break;
        await delay(300);
        if (!allowed()) return null;
      }
    }
    if (!readyMeta(state, id)) return null;

    const videos = state.metaItem.content.content?.videos;
    if (!Array.isArray(videos) || !videos.length) return null;
    return {
      videos: videos.filter((v) => Number(v.season) > 0 &&
        Number(v.episode) > 0 && typeof v.id === 'string')
        .sort((a, b) => Number(a.season) - Number(b.season) ||
          Number(a.episode) - Number(b.episode)),
      libraryState: state.libraryItem?.state || {},
    };
  }

  function releaseTime(video) {
    const raw = video?.released || video?.releaseDate || video?.release_date;
    const time = Date.parse(raw || '');
    return Number.isFinite(time) ? time : null;
  }

  function isPlaceholderEpisode(video) {
    // Core's details UI may render an episode dated in the past but still
    // titled "TBA". Torrentio can index speculative/fake releases for that ID;
    // those links are not evidence that a real episode has been published.
    const name = String(video?.title || '').trim();
    return !name || /^(?:TBA|TBD|To Be Announced|To Be Determined|Coming Soon)$/i.test(name);
  }

  /**
   * Could the viewer wonder whether this episode is out? Not when a later one
   * has already been released, or when it came out more than two weeks ago.
   */
  function releaseInDoubt(videos, video) {
    const now = Date.now();
    const releaseAt = releaseTime(video);
    if (releaseAt != null && releaseAt < now - RECENT_MS) {
      return isPlaceholderEpisode(video) && video === videos[videos.length - 1];
    }
    return !videos.slice(videos.indexOf(video) + 1).some((later) => {
      const time = releaseTime(later);
      return time != null && time <= now && !isPlaceholderEpisode(later);
    });
  }

  function isPlayableStream(stream) {
    return !!stream?.deepLinks?.player &&
      !stream.externalUrl && !stream.playerFrameUrl && !stream.ytId;
  }

  function episodeWaitStatus(id, resumeId, video) {
    const releaseAt = releaseTime(video);
    const dateInFuture = releaseAt != null && releaseAt > Date.now();
    const placeholder = isPlaceholderEpisode(video);
    const pastDue = releaseAt != null && releaseAt <= Date.now() &&
      (placeholder || video.upcoming === true);
    return {
      id, videoId: resumeId, nextVideoId: video.id,
      season: Number(video.season), episode: Number(video.episode),
      releaseAt, waiting: true, ready: false, placeholder,
      pastDue, awaitingSources: false, dateInFuture,
    };
  }

  // Release dates and Cinemeta upcoming=false do not prove an episode is
  // playable. Inspect *actual* addon stream results for this exact video ID.
  async function hasPlayableStreams(seriesId, videoId, allowed) {
    const service = core();
    if (!allowed() || !service?.dispatch || !service?.getState) return false;
    await service.dispatch({
      action: 'Load',
      args: {
        model: 'MetaDetails',
        args: {
          metaPath: { resource: 'meta', type: 'series', id: seriesId, extra: [] },
          streamPath: { resource: 'stream', type: 'series', id: videoId, extra: [] },
          guessStream: false,
        },
      },
    }, META_MODEL);

    for (let attempt = 0; attempt < 22; attempt++) {
      const state = await service.getState(META_MODEL);
      if (state?.selected?.streamPath?.id === videoId) {
        const groups = state.streams || [];
        if (groups.some((group) => group?.content?.type === 'Ready' &&
          Array.isArray(group.content.content) &&
          group.content.content.some(isPlayableStream))) return true;
        if (groups.length && groups.every((g) => g?.content?.type !== 'Loading')) {
          return false;
        }
      }
      await delay(300);
      if (!allowed()) return false;
    }
    return false;
  }

  /**
   * Finds the episode to play next and whether its release is in doubt; only
   * doubtful ones (waiting, or ready with `fresh`) get a badge and a stream check.
   * Only the native watched flags count; never infer per-episode completion
   * from series-wide timesWatched or the blank Continue Watching progress bar.
   */
  async function classify(title, allowed) {
    const id = parseTitle(title);
    if (!id) return null;
    const meta = await readSeriesFromCore(id, allowed);
    if (!meta) return undefined; // Unknown, so worth asking again.
    const { videos, libraryState } = meta;
    const resumeId = String(title.videoId || libraryState.video_id ||
      libraryState.videoId || '');
    const resumeIndex = videos.findIndex((v) => v.id === resumeId);
    if (resumeIndex < 0) return null;

    // Core may already point at the next episode, or still at the finished one.
    const resume = videos[resumeIndex];
    const next = resume.watched
      ? videos.slice(resumeIndex + 1).find((v) => !v.watched) : resume;
    if (!next) return { id, videoId: resumeId, waiting: true, caughtUp: true };
    if (next === resume && Number(libraryState.timeOffset) > STARTED_MS) return null;

    const releaseAt = releaseTime(next);
    const dateInFuture = releaseAt != null && releaseAt > Date.now();
    const placeholder = isPlaceholderEpisode(next);
    // A future air date is authoritative for the normal weekly flow. After
    // the date, Cinemeta's TBA/upcoming flags can lag for days: use actual
    // episode-specific stream results without calling the metadata 'released'.
    if (dateInFuture) return episodeWaitStatus(id, resumeId, next);
    const fresh = releaseInDoubt(videos, next);
    if (!fresh) {
      return { id, videoId: resumeId, nextVideoId: next.id, waiting: false, ready: true, fresh };
    }
    const available = await hasPlayableStreams(id, next.id, allowed);
    if (!available) return { ...episodeWaitStatus(id, resumeId, next), awaitingSources: true };
    return {
      id, videoId: resumeId, nextVideoId: next.id,
      season: Number(next.season), episode: Number(next.episode),
      releaseAt, waiting: false, ready: true, fresh,
      metadataPending: placeholder || next.upcoming === true,
    };
  }

  /**
   * Loads are serialized so lookups cannot overwrite each other. Badge scans
   * pass boardIdle and give up as soon as it turns false; that partial answer
   * is never cached. Autoplay uses the default and always runs to completion.
   */
  async function getStatus(title, allowed = always) {
    const id = parseTitle(title);
    if (!id) return null;
    const key = id + '/' + String(title.videoId || '');
    const cached = statuses.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.result;
    try {
      const result = await coreQueueTask(() => classify(title, allowed));
      if (allowed() && result !== undefined) statuses.set(key, { at: Date.now(), result });
      return result || null;
    } catch (error) {
      console.warn('[EpisodeStatus] Core lookup failed', error);
      return null;
    }
  }

  function cardInfo(card) {
    // Native LibItem uses stremio:///detail/... rather than a #/detail/ href.
    // Use QuickPlay's normalized route parser for both Board and Continue Watching.
    const href = card?.getAttribute?.('href') || '';
    const title = window.StremioCustomQuickPlay?.parseDetailTitle?.(href);
    return title?.type === 'series' ? title : null;
  }

  function waitText(status) {
    if (status?.caughtUp) return 'Caught up';
    if (status?.releaseAt == null) return 'Waiting';
    return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
      .format(new Date(status.releaseAt));
  }

  function episodeText(status) {
    return 'S' + status.season + ' · E' + status.episode;
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = [
      '.' + HOST_CLASS + '{position:relative!important}',
      '.' + HOST_CLASS + ' [class*="play-icon-layer"],',
      '.' + HOST_CLASS + ' [class*="progress-bar-layer"]{opacity:0!important;pointer-events:none!important}',
      '.' + BADGE_CLASS + '{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);',
      'display:flex;flex-direction:column;align-items:center;gap:7px;pointer-events:none;',
      'color:#fff;text-align:center;font:700 13px/1.2 system-ui,Arial,sans-serif;',
      'text-shadow:0 2px 7px #171126;white-space:nowrap;z-index:5}',
      '.' + BADGE_CLASS + ' .mystremio-episode-symbol{display:grid;place-items:center;',
      'width:58px;height:58px;border:2px solid rgba(201,180,255,.9);',
      'border-radius:50%;background:rgba(49,40,70,.94);',
      'box-shadow:0 4px 18px #0008}',
      '.' + BADGE_CLASS + ' svg{width:29px;height:29px;fill:none;stroke:#e9dcff;',
      'stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
      '.' + BADGE_CLASS + ' .mystremio-episode-label{padding:5px 10px;border-radius:8px;',
      'background:rgba(30,26,41,.94);border:1px solid rgba(185,161,239,.7);',
      'box-shadow:0 3px 10px #0008}',
      '.' + BADGE_CLASS + ' .mystremio-episode-subtitle{font-size:11px;',
      'font-weight:600;color:#ded5f9}',
      '.' + BADGE_CLASS + '.ready .mystremio-episode-symbol{background:#2d8e65;',
      'border-color:#a5ebc5}',
      '.' + BADGE_CLASS + '.ready .mystremio-episode-label{border-color:#7bcda4}',
      '.' + TRACK_CLASS + '{position:absolute;left:9%;right:9%;bottom:12px;',
      'height:6px;border-radius:9px;pointer-events:none;z-index:5;',
      'background:repeating-linear-gradient(90deg,#c4a9fa 0 12px,#66517d 12px 19px)}',
      '.' + TRACK_CLASS + '.ready{background:linear-gradient(90deg,#6bc698,#aae7be)}',
    ].join('');
    (document.head || document.documentElement).appendChild(style);
  }

  function clearCard(card) {
    if (!card) return;
    card.querySelectorAll('.' + BADGE_CLASS + ',.' + TRACK_CLASS)
      .forEach((el) => el.remove());
    card.querySelectorAll('.' + HOST_CLASS)
      .forEach((el) => el.classList.remove(HOST_CLASS));
    card.removeAttribute('data-mystremio-episode-status');
    card.removeAttribute('data-mystremio-next-ready');
  }

  function decorate(card, status) {
    if (!card.isConnected) return;
    const info = cardInfo(card);
    if (!info || info.id !== status.id) return;
    const key = status.id + '/' + status.videoId + '/' +
      (status.nextVideoId || 'caughtup') + '/' + (status.ready ? 'ready' : 'wait');
    if (card.getAttribute('data-mystremio-episode-status') === key &&
      card.querySelector('.' + BADGE_CLASS)) return;

    clearCard(card);
    ensureStyles();
    const host = card.querySelector('[class*="poster-container"]') || card;
    host.classList.add(HOST_CLASS);
    const badge = document.createElement('div');
    badge.className = BADGE_CLASS + (status.ready ? ' ready' : '');
    badge.setAttribute('role', 'status');
    const label = status.ready ? episodeText(status) + ' ready' : waitText(status);
    badge.setAttribute('aria-label', status.ready
      ? 'Next episode ' + label
      : status.caughtUp ? 'All episodes watched'
      : status.awaitingSources ? 'Waiting for episode ' + episodeText(status) + ' sources'
      : 'Next episode ' + label);
    const glyph = document.createElement('span');
    glyph.className = 'mystremio-episode-symbol';
    glyph.innerHTML = status.ready
      ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l9 6-9 6z" fill="currentColor" stroke="none"></path></svg>'
      : '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 6v6l4 2"></path></svg>';
    const main = document.createElement('span');
    main.className = 'mystremio-episode-label';
    main.textContent = label;
    badge.append(glyph, main);
    if (status.ready || status.awaitingSources || status.placeholder ||
        status.pastDue || status.dateInFuture) {
      const subtitle = document.createElement('span');
      subtitle.className = 'mystremio-episode-subtitle';
      subtitle.textContent = status.ready
        ? (status.metadataPending ? 'STREAMS FOUND · TITLE TBA' : 'NEW EPISODE')
        : status.pastDue ? 'DATE PASSED · STILL TBA'
        : status.placeholder ? 'NOT RELEASED'
        : status.dateInFuture ? 'COMING UP' : 'AWAITING SOURCES';
      badge.appendChild(subtitle);
    }

    const track = document.createElement('div');
    track.className = TRACK_CLASS + (status.ready ? ' ready' : '');
    track.setAttribute('aria-hidden', 'true');
    host.append(badge, track);
    card.setAttribute('data-mystremio-episode-status', key);
    if (status.ready) card.setAttribute('data-mystremio-next-ready', status.nextVideoId);
  }

  function isContinueWatching(card) {
    return !!card.closest('[class*="continue-watching"],[class*="continue_watching"]') ||
      /^#\/continuewatching(?:\/|$)/i.test(location.hash || '');
  }

  async function scan() {
    scanScheduled = false;
    if (scanning) { rescan = true; return; }
    if (!boardIdle()) return;
    scanning = true;
    rescan = false;
    try { await scanCards(); } finally { scanning = false; }
    if (rescan) scheduleScan(); // Cards changed while this pass was running.
  }

  async function scanCards() {
    const cards = [...document.querySelectorAll('a[class*="meta-item-container"]')]
      .filter((card) => isContinueWatching(card) && cardInfo(card));
    for (const card of cards) {
      const info = cardInfo(card);
      if (!info) continue;
      const status = await getStatus(info, boardIdle);
      if (!boardIdle()) return;
      if (!card.isConnected || cardInfo(card)?.detailHash !== info.detailHash) continue;
      if (status?.fresh || status?.waiting) decorate(card, status);
      else if (card.hasAttribute('data-mystremio-episode-status')) clearCard(card);
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    setTimeout(scan, 250);
  }

  // QuickPlay owns poster clicks and consults getStatus before selecting a
  // stream. Do not install a competing capture listener here: a partially
  // watched episode (getStatus === null) must still resume directly.

  window.StremioCustomEpisodeWait = { getStatus, waitText, hold, scan: scheduleScan };

  const observer = new MutationObserver((records) => {
    if (records.some((record) => Array.from(record.addedNodes).some((node) =>
      node.nodeType === 1 && !node.classList?.contains(BADGE_CLASS) &&
      !node.classList?.contains(TRACK_CLASS)))) scheduleScan();
  });
  const attach = () => {
    observer.observe(document.body || document.documentElement,
      { childList: true, subtree: true });
    scheduleScan();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attach, { once: true });
  } else attach();

  // Watched state can only change for the title whose page or player was left.
  document.addEventListener('stremio-custom-route-change', (event) => {
    const prev = String(event.detail?.prev || '');
    if (/^#\/(?:player|detail|metadetails)\//i.test(prev)) {
      const id = prev.match(/\/series\/(tt\d+)/i)?.[1];
      for (const key of statuses.keys()) {
        if (!id || key.startsWith(id + '/')) statuses.delete(key);
      }
    }
    scheduleScan();
  });
  document.addEventListener('focus', scheduleScan);
  setInterval(() => { if (onBoard()) scheduleScan(); }, 60000);
})();
