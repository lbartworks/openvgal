// Tests for the JPEG EXIF GPS/date reader in site/js/exif-geo.js.
// Run: node --test tests/exif-geo.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseExifGeo, geoFromFile } = require('../site/js/exif-geo.js');

// Build a minimal JPEG carrying one APP1/Exif segment. Layout (offsets from
// TIFF start): header 8 | IFD0 (3 entries) | DateTime ascii | GPS IFD (4) |
// lat rationals | lon rationals | Exif IFD (2 entries: DateTimeOriginal,
// OffsetTimeOriginal inline ascii).
function syntheticJpeg({ le = true, latRef = 'N', lonRef = 'E', lat, lon, taken, offset }) {
  const bytes = [];
  const push = (...b) => bytes.push(...b);
  const u16 = (v) => { if (le) push(v & 0xFF, (v >> 8) & 0xFF); else push((v >> 8) & 0xFF, v & 0xFF); };
  const u32 = (v) => { if (le) push(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >>> 24) & 0xFF); else push((v >>> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF); };
  const asciiInline = (s) => { const b = [...s].map((c) => c.charCodeAt(0)); while (b.length < 4) b.push(0); return b.slice(0, 4); };
  const rational = (num, den) => { u32(num); u32(den); };
  const dms = (deg) => {
    const d = Math.floor(deg);
    const mFloat = (deg - d) * 60;
    const m = Math.floor(mFloat);
    const s = Math.round((mFloat - m) * 60 * 1000) / 1000;
    return [[d, 1], [m, 1], [Math.round(s * 1000), 1000]];
  };

  const headerLen = 8;
  const ifd0Len = 2 + 3 * 12 + 4;              // 42 → ends 50
  const dtAt = headerLen + ifd0Len;            // 50, 20 bytes → 70
  const gpsAt = dtAt + 20;                     // 70, 54 bytes → 124
  const latAt = gpsAt + (2 + 4 * 12 + 4);      // 124, 24 → 148
  const lonAt = latAt + 24;                    // 148, 24 → 172
  const exifAt = lonAt + 24;                   // 172

  // TIFF header
  push(...(le ? [0x49, 0x49] : [0x4D, 0x4D]));
  u16(42); u32(8);
  // IFD0: DateTime, GPSIFD pointer, ExifIFD pointer
  u16(3);
  u16(0x0132); u16(2); u32(20); u32(dtAt);
  u16(0x8825); u16(4); u32(1); u32(gpsAt);
  u16(0x8769); u16(4); u32(1); u32(exifAt);
  u32(0);
  // DateTime ascii "YYYY:MM:DD HH:MM:SS\0" = 20 bytes
  push(...[...taken].map((c) => c.charCodeAt(0)), 0);
  // GPS IFD
  u16(4);
  u16(1); u16(2); u32(2); push(...asciiInline(latRef + '\0'));
  u16(2); u16(5); u32(3); u32(latAt);
  u16(3); u16(2); u32(2); push(...asciiInline(lonRef + '\0'));
  u16(4); u16(5); u32(3); u32(lonAt);
  u32(0);
  dms(lat).forEach(([n, d]) => rational(n, d));
  dms(lon).forEach(([n, d]) => rational(n, d));
  // Exif IFD: DateTimeOriginal (inline offset storage not possible at len 20 —
  // point back at the IFD0 DateTime copy), OffsetTimeOriginal inline if short.
  u16(offset ? 2 : 1);
  u16(0x9003); u16(2); u32(20); u32(dtAt);
  // "+11:00\0" is 7 bytes — too long to sit inline, so it lives after this IFD.
  if (offset) { u16(0x9011); u16(2); u32(offset.length + 1); u32(exifAt + 30); }
  u32(0);
  if (offset) push(...[...offset].map((c) => c.charCodeAt(0)), 0);

  const tiff = new Uint8Array(bytes);
  const app1Len = tiff.length + 2 + 6; // length field + "Exif\0\0"
  const jpeg = new Uint8Array(2 + 2 + app1Len);
  jpeg[0] = 0xFF; jpeg[1] = 0xD8;
  jpeg[2] = 0xFF; jpeg[3] = 0xE1;
  const dv = new DataView(jpeg.buffer);
  dv.setUint16(4, app1Len);
  jpeg.set([...'Exif'].map((c) => c.charCodeAt(0)), 6);
  jpeg[10] = 0; jpeg[11] = 0;
  jpeg.set(tiff, 12);
  return jpeg;
}

const BERLIN = { lat: 52.52, lon: 13.405, taken: '2026:06:14 10:22:31' };

test('little-endian JPEG: GPS + DateTimeOriginal', () => {
  const got = parseExifGeo(syntheticJpeg({ ...BERLIN, le: true }));
  assert.ok(Math.abs(got.lat - 52.52) < 1e-6, 'lat ' + got.lat);
  assert.ok(Math.abs(got.lon - 13.405) < 1e-6, 'lon ' + got.lon);
  assert.equal(got.taken, '2026-06-14T10:22:31');
});

test('big-endian JPEG: S/W refs negate, UTC offset appended', () => {
  const got = parseExifGeo(syntheticJpeg({
    le: false, latRef: 'S', lonRef: 'W', lat: 33.86, lon: 151.21,
    taken: '2025:01:02 03:04:05', offset: '+11:00'
  }));
  assert.ok(Math.abs(got.lat + 33.86) < 1e-6, 'lat ' + got.lat);
  assert.ok(Math.abs(got.lon + 151.21) < 1e-6, 'lon ' + got.lon);
  assert.equal(got.taken, '2025-01-02T03:04:05+11:00');
});

test('no GPS fix (0,0) reads as missing, date still parsed', () => {
  const got = parseExifGeo(syntheticJpeg({ ...BERLIN, lat: 0, lon: 0 }));
  assert.equal(got.lat, null);
  assert.equal(got.lon, null);
  assert.equal(got.taken, '2026-06-14T10:22:31');
});

test('non-JPEG and EXIF-less bytes yield nulls, never throw', () => {
  assert.deepEqual(parseExifGeo(new Uint8Array([0x89, 0x50, 0x4E, 0x47])), { lat: null, lon: null, taken: null });
  assert.deepEqual(parseExifGeo(new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9])), { lat: null, lon: null, taken: null });
  assert.deepEqual(parseExifGeo(new Uint8Array(0)), { lat: null, lon: null, taken: null });
  assert.deepEqual(parseExifGeo(syntheticJpeg({ ...BERLIN }).slice(0, 20)), { lat: null, lon: null, taken: null });
});

test('geoFromFile reads a JPEG File; PNG names are skipped unread', async () => {
  const fromJpeg = await geoFromFile(new File([syntheticJpeg(BERLIN)], 'a.jpg'));
  assert.ok(Math.abs(fromJpeg.lat - 52.52) < 1e-6);
  const fromPng = await geoFromFile(new File([syntheticJpeg(BERLIN)], 'a.png'));
  assert.deepEqual(fromPng, { lat: null, lon: null, taken: null });
});
