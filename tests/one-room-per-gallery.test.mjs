// Tests for the "One room per gallery" generator setting
// (settings.oneRoomPerGallery / Technical.one_room_per_gallery).
// Run: node --test tests/one-room-per-gallery.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolveObjectURL } from 'node:buffer';

const require = createRequire(import.meta.url);
const gen = require('../site/js/gallery-generator.js');

// Two shapes: "small" has one 10 m wall, "big" has two 20 m walls.
const occ = (width, x = 0) => ({ name: 'Occupancy_x', center: [x, 0, 0], normal: [0, 0, 1], width });
const catalog = {
  minSpacing: 0.5,
  selectionOrder: ['small', 'big'],
  shapes: {
    small: { occupancies: [occ(10)] },
    big: { occupancies: [occ(20), occ(20, 100)] }
  },
  styles: {
    classic: { name: 'Classic', root: 'T_root.glb', glbs: { small: 'T_small.glb', big: 'T_pannels.glb' } }
  }
};
const itemsOf = (widths) => widths.map((widthM) => ({ widthM }));
const TEN_WIDE = itemsOf(Array(10).fill(6)); // overflows big (2×20 m walls) at natural size

test('default packing overflows into multiple rooms', async () => {
  const rooms = await gen.packIntoRooms(TEN_WIDE, catalog, 'classic', null, '', '../');
  assert.ok(rooms.length > 1, 'expected overflow rooms, got ' + rooms.length);
  assert.ok(rooms.every((r) => r.scale === 1));
});

test('one room: smallest shape that fits at natural size wins, scale 1', async () => {
  const rooms = await gen.packIntoRooms(itemsOf([2, 2]), catalog, 'classic', { oneRoomPerGallery: true }, '', '../');
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].shape, 'small');
  assert.equal(rooms[0].scale, 1);
  assert.deepEqual(rooms[0].indices, [0, 1]);
});

test('one room: oversized batch shrinks uniformly into the largest shape', async () => {
  const rooms = await gen.packIntoRooms(TEN_WIDE, catalog, 'classic', { oneRoomPerGallery: true }, '', '../');
  assert.equal(rooms.length, 1);
  assert.equal(rooms[0].shape, 'big');
  assert.ok(rooms[0].scale > 0 && rooms[0].scale < 1, 'scale = ' + rooms[0].scale);
  assert.deepEqual(rooms[0].indices, TEN_WIDE.map((_, i) => i));
  assert.equal(rooms[0].positions.length, TEN_WIDE.length);
  assert.ok(rooms[0].positions.every((p) => p && p.every(Number.isFinite)));
});

test('one room: batch that spacing alone cannot fit fails loudly', async () => {
  // minSpacing 10 on 20 m walls: at most 3 per wall, 6 in the room — 10 items
  // cannot fit at any scale.
  await assert.rejects(
    gen.packIntoRooms(itemsOf(Array(10).fill(0.01)), catalog, 'classic',
      { oneRoomPerGallery: true, minSpacing: 10 }, '', '../'),
    /cannot fit in one room/
  );
});

// --- buildGalleryJSON integration: scaled sizes reach the manifest ---

// Minimal PNG header (the Image stub below reads IHDR width/height).
function pngFile(name) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(16, 100); // IHDR width
  dv.setUint32(20, 100); // IHDR height
  return new File([bytes], name, { type: 'image/png' });
}

globalThis.fetch = async () => ({ ok: true, json: async () => catalog });
globalThis.Image = class {
  set src(v) {
    resolveObjectURL(v).arrayBuffer().then((ab) => {
      const dv = new DataView(ab);
      this.naturalWidth = dv.getUint32(16);
      this.naturalHeight = dv.getUint32(20);
      queueMicrotask(() => this.onload && this.onload());
    });
  }
};

function stubSettings(oneRoom) {
  globalThis.GallerySettings = {
    getValues: () => ({ skip_hub: false, one_room_per_gallery: oneRoom })
  };
}

const twentySquares = () => Array.from({ length: 20 }, (_, i) => pngFile('img' + i + '.png'));

test('build: one folder + one-room → root, one door, one room with all photos', async () => {
  stubSettings(true);
  const building = await gen.buildGalleryJSON(
    [{ name: 'RoomA', folderName: 'RoomA', files: twentySquares() }],
    null, catalog.styles.classic, {}
  );
  assert.deepEqual(Object.keys(building).sort(), ['RoomA', 'Technical', 'root']);
  assert.equal(building.RoomA.parent, 'root');
  assert.deepEqual(building.root.RoomA, { resource: 'RoomA.glb', resource_type: 'door' });
  const images = Object.values(building.RoomA).filter((e) => e && e.resource_type === 'image');
  assert.equal(images.length, 20);
  // 20 × 120 cm squares do not fit two 20 m walls at natural size, so the
  // manifest carries the shrunk sizes the packer placed.
  for (const img of images) {
    assert.ok(parseFloat(img.width) < 120 && parseFloat(img.width) > 0, 'width ' + img.width);
    assert.equal(img.width, img.height);
  }
  assert.equal(building.Technical.one_room_per_gallery, true);
});

test('build: same folder without the setting overflows into chained rooms', async () => {
  stubSettings(false);
  const building = await gen.buildGalleryJSON(
    [{ name: 'RoomA', folderName: 'RoomA', files: twentySquares() }],
    null, catalog.styles.classic, {}
  );
  const roomNames = Object.keys(building).filter((k) => k !== 'root' && k !== 'Technical');
  assert.ok(roomNames.length > 1, 'expected chained overflow rooms, got ' + roomNames);
  assert.equal(building.Technical.one_room_per_gallery, false);
  const first = Object.values(building.RoomA).find((e) => e && e.resource_type === 'image');
  assert.equal(first.width, '120.00'); // natural size, as before
});

test('relayoutRoom preserves one-room mode and reports the scale', async () => {
  const entries = twentySquares().map((f, i) => ({
    key: 'img' + i,
    entry: { resource: '/RoomA/' + f.name, resource_type: 'image', width: '120', height: '120' }
  }));
  const result = await gen.relayoutRoom(entries, catalog.styles.classic, { oneRoomPerGallery: true }, {});
  assert.equal(result.length, 1);
  assert.ok(result[0].scale < 1, 'scale = ' + result[0].scale);
  assert.equal(result[0].items.length, 20);
  assert.ok(result[0].items.every((it) => typeof it.location === 'string'));
});
