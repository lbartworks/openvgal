/**
 * Minimal JPEG EXIF reader: GPS coordinates and capture time.
 *
 * Pure byte work (DataView), shared by the browser generator — which reads
 * dropped Files — and the headless pack tool, which reads buffers from disk.
 * JPEG only: PNG/WebP carry no EXIF GPS in the files the generator accepts,
 * and TIFF is out of scope. Anything unparsable yields nulls, never a throw —
 * a photo without usable EXIF is a photo the journey simply skips.
 *
 * Returns { lat, lon, taken } where lat/lon are decimal degrees or null and
 * taken is an ISO local datetime string ('YYYY-MM-DDTHH:MM:SS', with the
 * EXIF offset appended when the file carries one) or null.
 */
(function(global) {
  'use strict';

  var TYPE_SIZES = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

  function parseExifGeo(bytes) {
    var none = { lat: null, lon: null, taken: null };
    if (!bytes || bytes.length < 4) return none;
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!(bytes[0] === 0xFF && bytes[1] === 0xD8)) return none; // not JPEG

    // Walk JPEG segments to the first APP1 Exif segment.
    var tiff = -1, tiffEnd = -1;
    for (var i = 2; i + 4 <= bytes.length;) {
      if (bytes[i] !== 0xFF) return none;
      var marker = bytes[i + 1];
      if (marker === 0xFF) { i++; continue; }
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD9)) { i += 2; continue; }
      var len = view.getUint16(i + 2);
      if (len < 2 || i + 2 + len > bytes.length) return none;
      if (marker === 0xE1 && i + 10 <= bytes.length &&
          String.fromCharCode.apply(null, bytes.slice(i + 4, i + 10)) === 'Exif\0\0') {
        tiff = i + 10;
        tiffEnd = i + 2 + len;
        break;
      }
      if (marker === 0xDA) return none; // start of scan: EXIF would have come first
      i += 2 + len;
    }
    if (tiff < 0) return none;

    var order = String.fromCharCode(bytes[tiff], bytes[tiff + 1]);
    if (order !== 'II' && order !== 'MM') return none;
    var le = order === 'II';
    if (view.getUint16(tiff + 2, le) !== 42) return none;
    var u16 = function(o) { return view.getUint16(tiff + o, le); };
    var u32 = function(o) { return view.getUint32(tiff + o, le); };

    // One IFD as tag -> { type, count, at } where `at` is TIFF-relative and
    // already resolved through the inline/offset rule.
    function readIFD(relOffset) {
      var entries = {};
      if (relOffset + 2 > tiffEnd - tiff) return entries;
      var count = u16(relOffset);
      for (var k = 0; k < count; k++) {
        var at = relOffset + 2 + k * 12;
        if (at + 12 > tiffEnd - tiff) return entries;
        var tag = u16(at), type = u16(at + 2), n = u32(at + 4);
        var size = (TYPE_SIZES[type] || 1) * n;
        entries[tag] = {
          type: type,
          count: n,
          at: size <= 4 ? at + 8 : u32(at + 8)
        };
      }
      return entries;
    }

    function ascii(entry) {
      if (!entry || entry.type !== 2) return null;
      var s = '';
      for (var k = 0; k < entry.count; k++) {
        var c = bytes[tiff + entry.at + k];
        if (c === 0) break;
        s += String.fromCharCode(c);
      }
      return s || null;
    }

    function rationals(entry) {
      if (!entry) return null;
      var out = [];
      for (var k = 0; k < entry.count; k++) {
        var at = entry.at + k * 8;
        if (tiff + at + 8 > tiffEnd) return null;
        var num = u32(at), den = u32(at + 4);
        out.push(den === 0 ? 0 : num / den);
      }
      return out;
    }

    function dmsToDeg(dms, ref, positive, negative) {
      if (!dms || dms.length < 3) return null;
      var deg = dms[0] + dms[1] / 60 + dms[2] / 3600;
      if (ref === positive) return deg;
      if (ref === negative) return -deg;
      return null;
    }

    function exifDateTime(text) {
      if (!text) return null;
      var m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(text);
      if (!m) return null;
      return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6];
    }

    var ifd0 = readIFD(u32(4));
    var result = { lat: null, lon: null, taken: null };

    var gpsAt = ifd0[0x8825] && u32(ifd0[0x8825].at);
    if (gpsAt) {
      var gps = readIFD(gpsAt);
      result.lat = dmsToDeg(rationals(gps[2]), ascii(gps[1]), 'N', 'S');
      result.lon = dmsToDeg(rationals(gps[4]), ascii(gps[3]), 'E', 'W');
    }
    // (0,0) is the Gulf of Guinea — cameras write it for "no fix", so treat
    // the exact pair as missing rather than plotting in the Atlantic.
    if (result.lat === 0 && result.lon === 0) { result.lat = null; result.lon = null; }
    if (result.lat !== null && (result.lat < -90 || result.lat > 90)) result.lat = null;
    if (result.lon !== null && (result.lon < -180 || result.lon > 180)) result.lon = null;
    if ((result.lat === null) !== (result.lon === null)) {
      result.lat = null; result.lon = null;
    }

    var taken = null;
    var exifAt = ifd0[0x8769] && u32(ifd0[0x8769].at);
    if (exifAt) {
      var exif = readIFD(exifAt);
      taken = exifDateTime(ascii(exif[0x9003])); // DateTimeOriginal
      if (taken) {
        var offset = ascii(exif[0x9011]); // OffsetTimeOriginal, "+HH:MM"
        if (offset && /^[+-]\d{2}:\d{2}$/.test(offset)) taken += offset;
      }
    }
    result.taken = taken || exifDateTime(ascii(ifd0[0x0132])); // IFD0 DateTime
    return result;
  }

  // Browser helper: read the head of a File and parse it. JPEGs only;
  // anything else (and any read failure) is "no geo", never an error.
  async function geoFromFile(file) {
    var none = { lat: null, lon: null, taken: null };
    if (!file || !/\.jpe?g$/i.test(file.name || '')) return none;
    try {
      var head = await file.slice(0, 1024 * 1024).arrayBuffer();
      return parseExifGeo(new Uint8Array(head));
    } catch (e) {
      return none;
    }
  }

  global.ExifGeo = {
    parseExifGeo: parseExifGeo,
    geoFromFile: geoFromFile
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = global.ExifGeo;
  }
})(typeof window !== 'undefined' ? window : globalThis);
