// Tests for the gallery files a pack carries (site/js/pack-definition.js).
// Run: node --test tests/pack-definition.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../site/js/pack-definition.js';

const { describe } = globalThis.OpenVGALPack;

const FLAVORS = ['full', 'cdn', 'cloud'];
const catalog = { styles: { classic: { root: 'T_root.glb', glbs: { small: 'T_small.glb' } } } };

const image = { resource: '/g/i.jpg', resource_type: 'image' };
const object = { resource: '/g/v.glb', resource_type: '3dfile' };
const future = { resource: '/g/clip.xyz', resource_type: 'not-invented-yet' };

const configWith = (items, technical = {}) => ({
  Technical: { style: 'classic', ...technical },
  root: {
    parent: 'none', resource: 'root.glb', template: 'T_root.glb',
    g: { resource: 'g.glb', resource_type: 'door' }
  },
  g: {
    parent: 'root', resource: 'g.glb', template: 'T_small.glb',
    root: { resource: 'root.glb', resource_type: 'door' },
    ...items
  }
});
const entriesOf = (flavor, config, imagePaths) => describe(flavor, { config, imagePaths, catalog });
const galleryFiles = (flavor, config, imagePaths) =>
  entriesOf(flavor, config, imagePaths).filter((e) => e.kind === 'image').map((e) => e.path);

for (const flavor of FLAVORS) {
  test(flavor + ': every gallery file the manifest names is in the pack', () => {
    const config = configWith({ image, object, future });
    const packed = new Set(entriesOf(flavor, config, ['/g/i.jpg']).map((e) => e.path));
    const named = Object.keys(config).filter((room) => room !== 'Technical')
      .flatMap((room) => Object.values(config[room]))
      .map((entry) => entry.resource)
      .filter((resource) => resource && resource.startsWith('/'));
    assert.equal(named.length, 3);
    for (const resource of named) assert.ok(packed.has(resource.slice(1)), 'missing ' + resource);
  });

  test(flavor + ': no objects, all images given: same paths as before, music included', () => {
    const second = { resource: '/g/a.jpg', resource_type: 'image' };
    const given = ['/g/i.jpg', '/g/a.jpg'];
    // What describe() returned before it read the manifest: the entries with no
    // room content, with the given images and the music in the gallery-file slot.
    const music = { music: 'music.mp3' };
    const expected = entriesOf(flavor, configWith({}, music), []).map((e) => e.path)
      .flatMap((path) => path === 'music.mp3' ? ['g/i.jpg', 'g/a.jpg', path] : [path]);
    const actual = entriesOf(flavor, configWith({ second, image }, music), given).map((e) => e.path);
    assert.deepEqual(actual, expected);
  });
}

test('order: imagePaths as given, then manifest-only paths, then music', () => {
  const config = configWith({ object, image, future }, { music: 'music.mp3' });
  assert.deepEqual(galleryFiles('cloud', config, ['/g/z.jpg', '/g/i.jpg']),
    ['g/z.jpg', 'g/i.jpg', 'g/v.glb', 'g/clip.xyz', 'music.mp3']);
});

test('a path named more than once appears once', () => {
  const config = configWith({ image, object, again: { ...object }, future, futureAgain: { ...future } });
  assert.deepEqual(galleryFiles('cloud', config, ['/g/v.glb', '/g/i.jpg']),
    ['g/v.glb', 'g/i.jpg', 'g/clip.xyz']);
});

test('bare names add no entry', () => {
  const config = configWith({ image, shared: { resource: 'vitrine.glb', resource_type: '3dfile' } });
  assert.deepEqual(entriesOf('cloud', config, ['/g/i.jpg']).map((e) => e.path),
    ['building_v2.json', 'g/i.jpg']);
});
