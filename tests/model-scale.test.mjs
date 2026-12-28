// Tests for the size of 3D objects: drawn at the pictures' factor (100 * SCENE_M_PER_CM).
// Run: node --test tests/model-scale.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gen = require('../site/js/gallery-generator.js');

const SLOT_M = 10;
const catalog = {
  minSpacing: 0.5,
  selectionOrder: ['small'],
  shapes: {
    small: { occupancies: [{ name: 'Occupancy_1', center: [0, 0, 0], normal: [0, 0, 1], width: SLOT_M }] }
  },
  styles: { classic: { name: 'Classic', root: 'T_root.glb', glbs: { small: 'T_small.glb' } } }
};
const style = catalog.styles.classic;
globalThis.fetch = async () => ({ ok: true, json: async () => catalog });

// The generator measures a model with Babylon; the stub answers with `size` (metres).
let size;
class Stub { dispose() {} }
globalThis.BABYLON = {
  GLTFFileLoader: Stub,
  NullEngine: Stub,
  Scene: Stub,
  SceneLoader: { LoadAssetContainerAsync: async () => ({ addAllToScene() {}, rootNodes: [] }) },
  TransformNode: class {
    computeWorldMatrix() {}
    getChildMeshes() { return []; }
    getHierarchyBoundingVectors() {
      return { min: { x: 0, y: 0, z: 0 }, max: { x: size[0], y: 1, z: size[1] } };
    }
  }
};
// 100 x 100 px pictures, so 120 x 120 cm.
globalThis.Image = class {
  naturalWidth = 100;
  naturalHeight = 100;
  set src(v) { queueMicrotask(() => this.onload()); }
};

async function build(files, oneRoom = false) {
  globalThis.GallerySettings = { getValues: () => ({ skip_hub: false, one_room_per_gallery: oneRoom }) };
  return gen.buildGalleryJSON([{ name: 'RoomA', folderName: 'RoomA', files }], null, style, {});
}
const glb = (name = 'bust.glb') => new File(['x'], name);
const png = (name) => new File(['x'], name, { type: 'image/png' });
const distance = (location) => JSON.parse(location)[1]; // the slot is at 0 and faces +z

test('a model is enlarged like a picture', async () => {
  size = [1, 0.5];
  const { bust } = (await build([glb()])).RoomA;
  assert.equal(bust.width, '100.00');
  assert.equal(bust.depth, '50.00');
  assert.equal(bust.scale, '2.0833');
  assert.ok(Math.abs(distance(bust.location) - 0.82) < 0.005, bust.location);
});

test('a one-gallery room shrunk by half halves the model too', async () => {
  // Drawn widths 2.0833 + n * 2.5 at half size, plus n gaps of 0.5, fill the slot.
  size = [1, 0.5];
  const saved = catalog.shapes.small.occupancies[0].width;
  catalog.shapes.small.occupancies[0].width = (100 / 48 + 4 * 2.5) / 2 + 4 * 0.5;
  try {
    const { bust } = (await build([glb(), ...['a', 'b', 'c', 'd'].map((n) => png(n + '.png'))], true)).RoomA;
    assert.equal(bust.scale, '1.0417');
    assert.equal(bust.width, '50.00');
    assert.equal(bust.depth, '25.00');
  } finally {
    catalog.shapes.small.occupancies[0].width = saved;
  }
});

test('a re-layout keeps the size and the distance from the wall', async () => {
  size = [1, 0.5];
  const { bust } = (await build([glb()])).RoomA;
  const before = { ...bust };
  const [room] = await gen.relayoutRoom([{ key: 'bust', entry: bust }], style, null, {});
  const [item] = room.items;
  for (const k of ['width', 'depth', 'scale']) assert.equal(item.entry[k], before[k]);
  assert.ok(Math.abs(distance(item.location) - 0.82) < 0.005, item.location);
});

test('a model only too wide once enlarged gets the largest scale that fits', async () => {
  for (const width of [4.81, 7.123, 9.98, 9.999]) {
    size = [width, 0.5];
    const { bust } = (await build([glb()])).RoomA;
    const scale = Number(bust.scale);
    assert.ok(scale >= 1 && scale < 2.0833, 'scale ' + scale);
    assert.ok(width * scale <= SLOT_M && width * scale > SLOT_M - 0.02, 'drawn ' + width * scale);
    await gen.relayoutRoom([{ key: 'bust', entry: bust }], style, null, {}); // still fits
  }
});

test('a model too wide at real size fails the build, as before', async () => {
  size = [10.5, 0.5];
  await assert.rejects(build([glb()]), /item width too large/);
});

test('a gallery with pictures only is unchanged', async () => {
  const { RoomA } = await build([png('a.png'), png('b.png')]);
  assert.deepEqual(RoomA.a, {
    resource: '/RoomA/a.png', resource_type: 'image', width: '120.00', height: '120.00',
    location: '[2.083,0.000,2.000]', vector: '[0.0,1.0]', metadata: 'a'
  });
  assert.equal(RoomA.b.location, '[-2.083,0.000,2.000]');
});
