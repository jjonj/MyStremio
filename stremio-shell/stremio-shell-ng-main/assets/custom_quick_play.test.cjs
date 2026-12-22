const assert = require('node:assert/strict');
const { test } = require('node:test');
const quick = require('./custom_quick_play.js');

test('Continue Watching links from upstream resolve to native resume episode', () => {
  const expected = { id: 'tt7631058', type: 'series', videoId: 'tt7631058:3:4' };
  for (const href of [
    'stremio:///detail/series/tt7631058/tt7631058:3:4',
    '#/detail/series/tt7631058/tt7631058:3:4',
    '/metadetails/series/tt7631058/tt7631058:3:4',
  ]) {
    const parsed = quick.parseDetailTitle(href);
    assert.deepEqual({ id: parsed.id, type: parsed.type, videoId: parsed.videoId }, expected);
    assert.match(parsed.detailHash, /^#\/(?:detail|metadetails)\//);
  }
  assert.equal(quick.parseDetailTitle('stremio:///player/some-stream'), null);
  assert.equal(quick.parseDetailTitle('https://example.com/detail/series/tt7631058'), null);
});

test('native Continue Watching poster click enters direct play, Shift+click opens details', () => {
  const before = global.location;
  try {
    for (const hash of ['#/', '#/continuewatching/series']) {
      global.location = { hash };
      const anchor = {
        getAttribute: (key) => key === 'href'
          ? 'stremio:///detail/series/tt7631058/tt7631058:2:3' : 'The Rings of Power',
        textContent: 'The Rings of Power',
      };
      const event = {
        button: 0,
        target: { closest: (selector) => selector.startsWith('a[') ? anchor : null },
      };
      const title = quick.boardPosterFromClick(event);
      assert.equal(title.videoId, 'tt7631058:2:3');
      assert.equal(title.detailHash, '#/detail/series/tt7631058/tt7631058:2:3');
      assert.equal(quick.boardPosterFromClick({ ...event, shiftKey: true }), null);
      assert.equal(quick.boardPosterFromClick({ ...event, button: 2 }), null);
    }
  } finally {
    global.location = before;
  }
});

test('autoplay keeps first Torrentio 1080p, ignoring 4K, and falls down in resolution', () => {
  const stream = (name) => ({
    name, deepLinks: { player: 'stremio:///player/' + name },
  });
  const entries = [
    stream('Torrentio 4k HDR'),
    stream('Torrentio 1080p first'),
    stream('Torrentio 1080p second'),
    stream('Torrentio 720p'),
  ];
  const groups = [
    { addon: { manifest: { name: 'Other', id: 'other' } }, content: { type: 'Ready', content: [stream('1080p other')] } },
    { addon: { manifest: { name: 'Torrentio', id: 'torrentio' } }, content: { type: 'Ready', content: entries } },
  ];
  assert.equal(quick.pickTorrentioStream(groups, '1080p').stream, entries[1]);
  assert.equal(quick.pickTorrentioStream(groups, '2160p').stream, entries[0]);
  const without1080 = [{ ...groups[1], content: { type: 'Ready', content: [entries[0], entries[3]] } }];
  assert.equal(quick.pickTorrentioStream(without1080, '1080p').stream, entries[3]);
});
