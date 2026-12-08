// Tests for the journey map: slippy-map math, journey.json building from
// GPS EXIF, and pack inclusion per flavor. Run: node --test tests/journey.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.ExifGeo = require('../site/js/exif-geo.js');
const gen = require('../site/js/gallery-generator.js');
require('../site/js/pack-definition.js');
const JourneyMap = require('../site/journey.js');
const Pack = globalThis.OpenVGALPack;

// Minimal little-endian JPEG with APP1/Exif GPS + DateTimeOriginal.
// Layout: header 8 | IFD0 (3) | DateTime | GPS IFD (4) | lat R | lon R | Exif IFD (1)
function syntheticJpeg({ lat, lon, taken }) {
  const bytes = [];
  const push = (...b) => bytes.push(...b);
  const u16 = (v) => push(v & 0xFF, (v >> 8) & 0xFF);
  const u32 = (v) => push(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >>> 24) & 0xFF);
  const rational = (n, d) => { u32(n); u32(d); };
  const dms = (deg) => {
    const d = Math.floor(deg), mf = (deg - d) * 60, m = Math.floor(mf);
    const s = Math.round((mf - m) * 60 * 1000) / 1000;
    return [[d, 1], [m, 1], [Math.round(s * 1000), 1000]];
  };
  const dtAt = 50, gpsAt = 70, latAt = 124, lonAt = 148, exifAt = 172;
  push(0x49, 0x49); u16(42); u32(8);
  u16(3);
  u16(0x0132); u16(2); u32(20); u32(dtAt);
  u16(0x8825); u16(4); u32(1); u32(gpsAt);
  u16(0x8769); u16(4); u32(1); u32(exifAt);
  u32(0);
  push(...[...taken].map((c) => c.charCodeAt(0)), 0);
  u16(4);
  u16(1); u16(2); u32(2); push(0x4E, 0, 0, 0);
  u16(2); u16(5); u32(3); u32(latAt);
  u16(3); u16(2); u32(2); push(0x45, 0, 0, 0);
  u16(4); u16(5); u32(3); u32(lonAt);
  u32(0);
  dms(Math.abs(lat)).forEach(([n, d]) => rational(n, d));
  dms(Math.abs(lon)).forEach(([n, d]) => rational(n, d));
  u16(1);
  u16(0x9003); u16(2); u32(20); u32(dtAt);
  u32(0);
  const tiff = new Uint8Array(bytes);
  const len = tiff.length + 8;
  const jpeg = new Uint8Array(2 + 2 + len);
  jpeg[0] = 0xFF; jpeg[1] = 0xD8; jpeg[2] = 0xFF; jpeg[3] = 0xE1;
  new DataView(jpeg.buffer).setUint16(4, len);
  jpeg.set([0x45, 0x78, 0x69, 0x66, 0, 0], 6);
  jpeg.set(tiff, 12);
  return jpeg;
}

const BERLIN = { lat: 52.52, lon: 13.405, taken: '2026:06:14 10:00:00' };
const PARIS = { lat: 48.85, lon: 2.35, taken: '2026:06:10 09:00:00' };

test('slippy math: project/unproject round-trip', () => {
  const w = JourneyMap.project(52.52, 13.405, 12);
  const back = JourneyMap.unproject(w.x, w.y, 12);
  assert.ok(Math.abs(back.lat - 52.52) < 1e-9);
  assert.ok(Math.abs(back.lon - 13.405) < 1e-9);
});

test('fitBounds: two cities fit with sensible centre/zoom; one point zooms in', () => {
  const fit = JourneyMap.fitBounds([{ lat: 52.52, lon: 13.405 }, { lat: 48.85, lon: 2.35 }], 800, 600);
  assert.ok(Math.abs(fit.center.lat - 50.7) < 0.6, 'lat ' + fit.center.lat);
  assert.ok(Math.abs(fit.center.lon - 7.9) < 0.6, 'lon ' + fit.center.lon);
  assert.ok(fit.zoom >= 5 && fit.zoom <= 7, 'zoom ' + fit.zoom);
  const one = JourneyMap.fitBounds([{ lat: 52.52, lon: 13.405 }], 800, 600);
  assert.ok(one.zoom >= 14);
  assert.ok(Math.abs(one.center.lat - 52.52) < 1e-6);
});

test('journeyRoute: producer road route wins; otherwise photos in order', () => {
  const photos = [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }];
  assert.deepEqual(JourneyMap.journeyRoute({ photos }), photos);
  const route = [{ lat: 0, lon: 0 }, { lat: 1, lon: 1 }, { lat: 2, lon: 2 }];
  assert.deepEqual(JourneyMap.journeyRoute({ photos, route }), route);
  // A one-point "route" is not a line — fall back to the photos.
  assert.deepEqual(JourneyMap.journeyRoute({ photos, route: [{ lat: 9, lon: 9 }] }), photos);
  // Bad points are dropped, not plotted.
  assert.deepEqual(
    JourneyMap.journeyRoute({ photos: [], route: [{ lat: 'x', lon: 1 }, { lat: 1, lon: 2 }, { lat: 3, lon: 4 }] }),
    [{ lat: 1, lon: 2 }, { lat: 3, lon: 4 }]
  );
});

test('tourLeg/easeInOut: guided-tour flight math', () => {
  assert.equal(JourneyMap.easeInOut(0), 0);
  assert.equal(JourneyMap.easeInOut(1), 1);
  assert.ok(Math.abs(JourneyMap.easeInOut(0.5) - 0.5) < 1e-9);
  const leg = JourneyMap.tourLeg({ lat: 48.85, lon: 2.35 }, { lat: 52.52, lon: 13.405 }, 800, 600);
  assert.ok(leg.zoom >= 5 && leg.zoom <= 13, 'zoom ' + leg.zoom);
  // Endpoints are the stops projected at the leg zoom.
  const from = JourneyMap.project(48.85, 2.35, leg.zoom);
  const to = JourneyMap.project(52.52, 13.405, leg.zoom);
  assert.ok(Math.abs(leg.from.x - from.x) < 1e-9 && Math.abs(leg.to.y - to.y) < 1e-9);
});

test('buildJourneyJSON: GPS photos in capture order, titles from manifest, skipped counted', async () => {
  const berlin = new File([syntheticJpeg(BERLIN)], 'berlin.jpg');
  const paris = new File([syntheticJpeg(PARIS)], 'paris.jpg');
  const nofix = new File([syntheticJpeg({ lat: 0, lon: 0, taken: BERLIN.taken })], 'nofix.jpg');
  const dropped = new File([syntheticJpeg(BERLIN)], 'dropped.jpg'); // not placed by the layout
  const galleries = [{ name: 'Trip', folderName: 'Trip', files: [berlin, paris, nofix, dropped] }];
  const config = {
    root: { parent: 'none', resource: 'root.glb', template: 'T_root_B.glb' },
    Trip: {
      parent: 'root', resource: 'Trip.glb', template: 'T_pannels_B.glb',
      berlin: { resource: '/Trip/berlin.jpg', resource_type: 'image', metadata: 'ID #7 Berlin\nJune\nGrey roofs after rain.' },
      paris: { resource: '/Trip/paris.jpg', resource_type: 'image', metadata: 'Paris' },
      nofix: { resource: '/Trip/nofix.jpg', resource_type: 'image', metadata: 'Nowhere' }
    },
    Technical: { title: 'Summer trip', description: 'Two cities' }
  };
  const journey = await gen.buildJourneyJSON(galleries, config);
  assert.equal(journey.title, 'Summer trip');
  assert.equal(journey.skipped, 1); // nofix only; dropped.jpg was never placed
  assert.deepEqual(journey.photos.map((p) => p.resource), ['/Trip/paris.jpg', '/Trip/berlin.jpg']);
  assert.equal(journey.photos[0].title, 'Paris');
  assert.equal(journey.photos[1].title, 'Berlin'); // ID prefix stripped
  assert.equal(journey.photos[1].description, 'June\nGrey roofs after rain.'); // lines after the title
  assert.equal(journey.photos[0].description, undefined); // no subtitle → no description key
  assert.ok(Math.abs(journey.photos[1].lat - 52.52) < 1e-6);
  assert.equal(journey.photos[0].taken, '2026-06-10T09:00:00');
});

// --- pack inclusion --------------------------------------------------------

const config = {
  root: { parent: 'none', resource: 'root.glb', template: 'T_root_B.glb' },
  Trip: { parent: 'root', resource: 'Trip.glb', template: 'T_pannels_B.glb' },
  Technical: { style: 'classic', journey: true }
};
const styleConfig = { root: 'T_root_B.glb', glbs: { pannels: 'T_pannels_B.glb' } };
const journey = {
  title: 'Summer trip', description: '',
  photos: [{ resource: '/Trip/paris.jpg', title: 'Paris', lat: 48.85, lon: 2.35, taken: '2026-06-10T09:00:00' }],
  skipped: 3
};
const paths = (entries) => entries.map((e) => e.path);

test('cloud pack without journey is byte-identical to before', () => {
  const entries = Pack.describe('cloud', { config, imagePaths: ['/Trip/paris.jpg'] });
  assert.deepEqual(paths(entries), ['building_v2.json', 'Trip/paris.jpg']);
});

test('cloud pack with journey carries journey.json only, stripped of build report', () => {
  const entries = Pack.describe('cloud', { config, imagePaths: ['/Trip/paris.jpg'], journey });
  assert.deepEqual(paths(entries), ['building_v2.json', 'journey.json', 'Trip/paris.jpg']);
  const parsed = JSON.parse(entries[1].content);
  assert.equal(parsed.skipped, undefined);
  assert.equal(parsed.photos[0].title, 'Paris');
});

test('full pack bundles journey page + data; without journey data, page ships but no journey.json', () => {
  const withJ = Pack.describe('full', { config, imagePaths: ['/Trip/paris.jpg'], styleConfig, viewerBase: '../', journey });
  assert.ok(paths(withJ).includes('journey.html'));
  assert.ok(paths(withJ).includes('journey.js'));
  assert.ok(paths(withJ).includes('journey.json'));
  assert.ok(paths(withJ).indexOf('journey.json') < paths(withJ).indexOf('README.md'));
  const page = withJ.find((e) => e.path === 'journey.html');
  assert.equal(page.url, '../journey.html');

  const without = Pack.describe('full', { config, imagePaths: ['/Trip/paris.jpg'], styleConfig, viewerBase: '../' });
  assert.ok(paths(without).includes('journey.html'));
  assert.ok(!paths(without).includes('journey.json'));
});

test('cdn pack references CDN journey copies only when a journey exists', () => {
  const cdnBase = 'https://cdn.openvgal.com';
  const withJ = Pack.describe('cdn', { config, imagePaths: ['/Trip/paris.jpg'], cdnBase, journey });
  const html = withJ.find((e) => e.path === 'journey.html');
  assert.equal(html.url, cdnBase + '/core/journey.html');
  assert.ok(paths(withJ).includes('journey.json'));
  const without = Pack.describe('cdn', { config, imagePaths: ['/Trip/paris.jpg'], cdnBase });
  assert.ok(!paths(without).includes('journey.html'));
  assert.ok(!paths(without).includes('journey.json'));
});
