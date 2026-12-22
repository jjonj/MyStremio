(() => {
  'use strict';
  const core = () => window.core || window.services?.core?.transport;
  async function request(service, action, data = {}) {
    const response = await fetch('/api/' + service + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Download request failed');
    return result;
  }
  const server = (action, data) => request('server-download', action, data);
  const cli = (action, data) => request('download-cli', action, data);

  function el(tag, text = '', className = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  }
  function button(label, click, style = 'o-btn') {
    const node = el('button', label, style);
    node.type = 'button';
    node.onclick = click;
    return node;
  }
  // Keep the stock web client's global reset away from native dialog controls.
  const host = el('div');
  host.id = 'mystremio-downloads';
  const shadow = host.attachShadow({ mode: 'open' });
  for (const href of ['omni.css', 'downloads.css']) {
    const link = el('link');
    link.rel = 'stylesheet';
    link.href = href;
    shadow.append(link);
  }
  document.body.append(host);

  function dialog(title) {
    shadow.querySelector('dialog[open]')?.close();
    const box = el('dialog', '', 'dark o-card o-glow');
    box.id = 'ms-downloads';
    box.setAttribute('aria-label', title);
    const header = el('header');
    header.append(
      el('strong', title),
      button('Close', () => box.close(), 'o-btn o-btn-ghost'),
    );
    const status = el('div', '', 'o-muted');
    status.setAttribute('role', 'status');
    const list = el('div', '', 'items');
    box.append(header, status, list);
    for (const event of ['keydown', 'keyup', 'mousedown', 'mouseup', 'click', 'wheel']) {
      box.addEventListener(event, (e) => e.stopPropagation());
    }
    box.onclose = () => box.remove();
    shadow.append(box);
    box.showModal();
    return { box, status, list };
  }

  // Both services keep their own job state. Poll only while the queue is visible.
  const active = (job) => ['queued', 'downloading'].includes(job.state);
  function queue() {
    const { box, status, list } = dialog('Downloads');
    status.textContent = 'Checking downloads...';
    let previous;
    async function refresh() {
      if (!box.open) return;
      const [local, remote] = await Promise.allSettled([server('list'), cli('status')]);
      if (!box.open) return;
      const jobs = [
        ...(local.value?.jobs || []).reverse().map((job) => ({ ...job, source: 'Server' })),
        ...(remote.value?.jobs || []).reverse().map((job) => ({ ...job, source: 'CLI' })),
      ];
      jobs.sort((a, b) => Number(active(b)) - Number(active(a)));
      const errors = [local, remote].filter((r) => r.reason).map((r) => r.reason.message);
      status.textContent =
        errors.join(' ') || (jobs.length ? jobs.filter(active).length + ' active of ' + jobs.length : 'No downloads yet.');
      const snapshot = JSON.stringify(jobs);
      if (previous !== snapshot) {
        previous = snapshot;
        list.replaceChildren(...jobs.map(jobRow));
      }
      setTimeout(refresh, 1500);
    }
    refresh();
  }
  function jobRow(job) {
    const row = el('div', '', 'job');
    const info = el('div');
    const name = job.name || job.target?.split(/[\\/]/).pop() || 'Download';
    const title = el('strong', name);
    title.title = job.target || job.directory || name;
    const percent = job.total ? Math.min(100, Math.floor((100 * job.received) / job.total)) : null;
    const size = (job.received / 1048576).toFixed(1) + ' MB';
    const progress = percent === null ? size : percent + '% (' + size + ')';
    const detail = job.error || (job.state === 'complete' ? size : progress);
    info.append(
      title,
      el(
        'div',
        job.source + ' / ' + job.state + '  ' + detail,
        job.error ? 'o-error' : 'o-muted',
      ),
    );
    if (job.state === 'downloading') {
      const bar = el('progress');
      bar.max = 100;
      if (percent !== null) bar.value = percent;
      info.append(bar);
    }
    row.append(info);
    if (active(job)) {
      row.append(
        button('Cancel', async (e) => {
          e.target.disabled = true;
          try {
            await (job.source === 'CLI' ? cli : server)('cancel', { id: job.id });
          } catch (error) {
            info.append(el('div', error.message, 'o-error'));
            e.target.disabled = false;
          }
        }),
      );
    }
    return row;
  }

  let lastDirectory;
  async function save(url, suggestedName) {
    if (!url) return;
    const { box, list, status } = dialog('Download to server');
    const path = el('input', '', 'o-input');
    path.placeholder = 'Server folder path';
    path.setAttribute('aria-label', 'Server folder');
    const filename = el('input', '', 'o-input');
    filename.placeholder = 'Video filename including extension';
    filename.id = 'ms-download-name';
    const label = el('label', 'Filename', 'o-label');
    label.htmlFor = filename.id;
    let name = suggestedName;
    if (!name) {
      try {
        name = decodeURIComponent(new URL(url).pathname.split('/').pop());
      } catch {}
    }
    if (/\.(mkv|mp4|avi|mov|webm|m4v|ts|mpg|mpeg|wmv|flv|m2ts|ogv)$/i.test(name)) {
      filename.value = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    }
    let directory,
      generation = 0;
    const submit = button(
      'Save',
      async () => {
        if (!directory || path.value !== directory) return;
        const target = directory;
        submit.disabled = true;
        try {
          await server('start', { url, directory: target, filename: filename.value.trim() });
          lastDirectory = target;
          if (box.open) queue();
        } catch (error) {
          status.textContent = error.message;
          submit.disabled = false;
        }
      },
      'o-btn o-btn-primary',
    );
    const row = el('div', '', 'row');
    row.append(
      button('Drives', () => browse('')),
      path,
      button('Go', () => browse(path.value)),
    );
    list.before(row);
    const footer = el('div', '', 'row');
    footer.append(filename, submit);
    box.append(label, footer);
    path.oninput = () => {
      submit.disabled = path.value !== directory || !directory;
    };
    path.onkeydown = (e) => {
      if (e.key === 'Enter') browse(path.value);
    };
    async function browse(target) {
      const current = ++generation;
      submit.disabled = true;
      directory = null;
      status.textContent = 'Loading folders...';
      list.replaceChildren();
      try {
        const result = await server('browse', { directory: target });
        if (current !== generation || !box.open) return;
        path.value = directory = result.directory;
        const folders = result.folders;
        if (result.parent !== null) folders.unshift({ name: '..  Parent folder', path: result.parent });
        list.replaceChildren(...folders.map((f) => button(f.name, () => browse(f.path), 'choice')));
        status.textContent = directory ? '' : 'Choose a drive';
        submit.disabled = !directory;
      } catch (error) {
        if (current !== generation) return;
        if (target === lastDirectory && target !== '') return browse('');
        status.textContent = error.message;
      }
    }
    await browse(lastDirectory);
  }
  // Use the native details route to resolve sources without ever opening the player.
  const detailRoute = (links, type, id, videoId) => {
    const raw = links?.metaDetailsStreams || links?.metaDetailsVideos || '';
    const match = String(raw).match(
      /^(?:stremio:\/\/\/|#\/|\/)(?:detail|metadetails)\/(movie|series)\/([^/?#]+)(?:\/([^/?#]+))?/i,
    );
    if (match) {
      try {
        return {
          type: match[1].toLowerCase(),
          id: decodeURIComponent(match[2]),
          videoId: videoId || (match[3] && decodeURIComponent(match[3])),
        };
      } catch {}
    }
    if (type && id && ['movie', 'series'].includes(type)) return { type, id, videoId };
    const current = location.hash.match(/^#\/(?:detail|metadetails)\/(movie|series)\/([^/?#]+)/i);
    if (current && videoId) {
      try {
        return { type: current[1].toLowerCase(), id: decodeURIComponent(current[2]), videoId };
      } catch {}
    }
    return null;
  };
  const options = (options, links, type, id) => {
    if (!detailRoute(links, type, id)) return options;
    return [
      ...(Array.isArray(options) ? options : []),
      { value: 'mystremio-download-browser', label: 'Download to PC' },
      { value: 'mystremio-download-server', label: 'Download to server' },
    ];
  };
  const choose = async (links, mode, openExternal, type, id, videoId) => {
    const route = detailRoute(links, type, id, videoId);

    if (!route) return;
    const { box, status, list } = dialog(mode === 'server' ? 'Download to server' : 'Download to PC');
    status.textContent = 'Finding sources...';
    const base = '#/detail/' + route.type + '/' + encodeURIComponent(route.id);
    const transport = core();
    const wait = async (test) => {
      if (!transport?.getState) throw new Error('Source lookup is unavailable');
      const until = Date.now() + 20000;
      while (box.open) {
        const state = await transport.getState('meta_details');
        if (test(state)) return state;
        if (Date.now() > until) throw new Error('Source lookup timed out');
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return null;
    };
    const selectVideo = async (selected) => {
      status.textContent = 'Finding downloadable streams...';
      list.replaceChildren();
      location.hash = base + '/' + encodeURIComponent(selected);
      try {
        const state = await wait(
          (s) =>
            s?.selected?.streamPath?.id === selected &&
            Array.isArray(s.streams) &&
            s.streams.length > 0 &&
            s.streams.every((g) => g.content && g.content.type !== 'Loading'),
        );
        if (!state || !box.open) return;
        const sources = (state.streams || []).flatMap((g) =>
          g.content?.type === 'Ready' ? g.content.content || [] : [],
        );
        const seen = new Set();
        for (const stream of sources) {
          const external = stream.deepLinks?.externalPlayer;
          if (!external?.download || seen.has(external.download)) continue;
          seen.add(external.download);
          const filename = external.fileName || stream.behaviorHints?.filename;
          const label =
            [stream.name, stream.description || stream.title].filter(Boolean).join('\n') ||
            filename ||
            'Downloadable stream';
          list.append(
            button(
              label,
              () => {
                box.close();
                if (mode === 'server') save(external.download, filename);
                else openExternal(external.download);
              },
              'choice',
            ),
          );
        }
        status.textContent = seen.size ? 'Choose a stream to download' : 'No downloadable streams available.';
      } catch (error) {
        status.textContent = error.message;
      }
    };
    try {
      if (route.type === 'movie' || (route.videoId && route.videoId !== route.id)) {
        await selectVideo(route.videoId || route.id);
      } else {
        location.hash = base;
        const state = await wait(
          (s) => s?.selected?.metaPath?.id === route.id && s.metaItem?.content?.type === 'Ready',
        );
        if (!state || !box.open) return;
        const videos = state.metaItem.content.content.videos || [];
        status.textContent = videos.length ? 'Choose an episode' : 'No episodes available.';
        for (const video of videos) {
          if (!video.id) continue;
          const label =
            (video.season != null && video.episode != null
              ? 'S' + video.season + ' E' + video.episode + ' — '
              : '') + (video.title || video.id);
          list.append(button(label, () => selectVideo(video.id), 'choice'));
        }
      }
    } catch (error) {
      status.textContent = error.message;
    }
  };

  // Keep the CLI's addon configuration in sync without passing account credentials.
  let syncedAddons = '';
  const syncAddons = async () => {
    if (location.origin !== 'http://127.0.0.1:11475') return;
    try {
      const ctx = await core()?.getState('ctx');
      const addons = ctx?.profile?.addons || ctx?.addons || [];
      const torrentio = addons
        .filter((a) => /torrentio/i.test(a.manifest?.name + ' ' + a.manifest?.id))
        .map((a) => a.transportUrl || a.transport_url || a.manifestUrl)
        .filter(Boolean);
      const key = JSON.stringify(torrentio);
      if (torrentio.length && key !== syncedAddons) {
        await cli('configure', { torrentio });
        syncedAddons = key;
      }
    } catch {}
  };
  setInterval(syncAddons, 10000);
  setTimeout(syncAddons, 1500);

  function select(value, links, type, id) {
    if (value !== 'mystremio-download-browser' && value !== 'mystremio-download-server') return false;
    choose(links, value.endsWith('server') ? 'server' : 'browser', window.__mystremioOpenExternal, type, id);
    return true;
  }
  window.MyStremioDownloads = { options, select, choose, save, queue };
})();
