/**
 * OpenVGAL Gallery Generator
 * Builds building_v2.json from a folder of images using catalog.json:
 *   - shapes:        per-shape Occupancy strips (precomputed via site/tools/catalog-manager.html;
 *                    falls back to runtime GLB probe if missing)
 *   - selectionOrder: smallest → largest fitting order
 *   - styles:        visual variants (each provides a glb per shape)
 */

const IMAGE_TYPES = ['jpg', 'jpeg', 'png', 'webp'];

// Extensions a user plausibly meant as artwork. Anything outside this set
// (README.txt, .DS_Store, sidecar files) is ignored in silence; anything inside
// it that fails screenImageFiles is reported back by name.
const CANDIDATE_IMAGE_TYPES = IMAGE_TYPES.concat(
  ['tif', 'tiff', 'heic', 'heif', 'bmp', 'gif', 'avif', 'svg', 'jfif']
);

// "3dfile" items: a .glb in a folder becomes an object on the floor in front of a
// wall slot, MODEL_CLEARANCE_M between its back and the wall.
const MODEL_TYPES = ['glb'];
const MODEL_CLEARANCE_M = 0.3;

// Viewer convention: 1 babylon m = 120/2.5 cm. Mirror of room_builder_aux.js SCENE_M_PER_CM.
const SCENE_M_PER_CM = 2.5 / 120;
// Pictures are drawn at SCENE_M_PER_CM, about 2.08 times real size. Models are
// exported at real size in metres and enlarged by the same factor.
const MODEL_ENLARGEMENT = 100 * SCENE_M_PER_CM;
// Slack left when a model is held to its slot, so rounded sizes still fit a re-layout.
const MODEL_FIT_SLACK_M = 0.01;
// Default longest edge for new artworks; produces 2.5 babylon m at scale.
const DEFAULT_LONGEST_CM = 120;

const DEFAULTS = {
  minSpacing: 0.5, // babylon m, gap between consecutive items on a wall
  itemHeight: 2    // babylon m, eye-level Y for item centers
};

// Fallback door-slot count for the root hub template, used only when the
// catalog has no rootDoors for the style and the GLB probe fails. With more
// top-level galleries than slots, extra hubs (root#1, root#2, …) are chained:
// root keeps (doors-1) galleries plus a door to root#1; each extra hub holds
// (doors-2) plus doors to prev/next.
const DEFAULT_DOORS_ROOT = 10;

// === Catalog loader (cached per cdn base) ===
let _catalogPromise = null;
let _catalogPromiseBase = null;

async function loadCatalog(cdnBase = '') {
  if (_catalogPromise && _catalogPromiseBase === cdnBase) return _catalogPromise;
  _catalogPromiseBase = cdnBase;
  _catalogPromise = fetch(cdnBase + '/templates/catalog.json').then(function(r) {
    if (!r.ok) throw new Error('Failed to fetch catalog.json (' + r.status + ')');
    return r.json();
  });
  return _catalogPromise;
}

// Resolve occupancies for a (shape, style). Prefers precomputed catalog.shapes data;
// falls back to runtime GLB probe so we work even before the manager has been run.
async function getOccupanciesForShape(catalog, shape, styleKey, cdnBase = '', scriptBase = '../') {
  const cached = catalog.shapes && catalog.shapes[shape] && catalog.shapes[shape].occupancies;
  if (cached && cached.length > 0) return cached;
  const style = catalog.styles && catalog.styles[styleKey];
  const glbName = style && style.glbs && style.glbs[shape];
  if (!glbName) return [];
  const url = cdnBase + '/templates/' + glbName;
  return await extractOccupanciesFromGLB(url, scriptBase);
}

// === Width-aware fit assignment ===
// items: [{ widthM, ... }]; occupancies: [{ center, normal, width }]
// Density-balanced spread, capacity = sum(widths) + (n-1)*minSpacing ≤ wall.width.
function tryFitItems(occupancies, items, minSpacing) {
  const used = occupancies.map(function() { return []; });
  const assignments = new Array(items.length);

  for (let i = 0; i < items.length; i++) {
    const w = items[i].widthM;
    let bestIdx = -1, bestDensity = Infinity;
    for (let j = 0; j < occupancies.length; j++) {
      const widths = used[j];
      const newCount = widths.length + 1;
      let sumW = w;
      for (let k = 0; k < widths.length; k++) sumW += widths[k];
      const totalSpan = sumW + (newCount - 1) * minSpacing;
      if (totalSpan > occupancies[j].width) continue;
      const density = widths.length / occupancies[j].width;
      if (density < bestDensity) { bestDensity = density; bestIdx = j; }
    }
    if (bestIdx === -1) return null;
    used[bestIdx].push(w);
    assignments[i] = bestIdx;
  }
  return { assignments };
}

// Largest in-order prefix of items that fits the given shape; used for overflow split.
function maxPrefixFit(occupancies, items, minSpacing) {
  const used = occupancies.map(function() { return []; });
  for (let i = 0; i < items.length; i++) {
    const w = items[i].widthM;
    let bestIdx = -1, bestDensity = Infinity;
    for (let j = 0; j < occupancies.length; j++) {
      const widths = used[j];
      const newCount = widths.length + 1;
      let sumW = w;
      for (let k = 0; k < widths.length; k++) sumW += widths[k];
      const totalSpan = sumW + (newCount - 1) * minSpacing;
      if (totalSpan > occupancies[j].width) continue;
      const density = widths.length / occupancies[j].width;
      if (density < bestDensity) { bestDensity = density; bestIdx = j; }
    }
    if (bestIdx === -1) return i;
    used[bestIdx].push(w);
  }
  return items.length;
}

// Distribute items along each occupancy with equal gaps (edges + interior).
// Falls back to a centered tight pack at minSpacing when even-spread would dip below the floor.
// Returns positions (JSON convention: [worldX, worldZ, worldY]) and vectors ([Nx, Nz]).
function placeItems(occupancies, items, assignments, minSpacing, itemHeight) {
  const positions = new Array(items.length).fill(null);
  const vectors = new Array(items.length).fill(null);
  const UP_Y = [0, 1, 0];

  for (let occIdx = 0; occIdx < occupancies.length; occIdx++) {
    const occ = occupancies[occIdx];
    const itemList = [];
    for (let i = 0; i < assignments.length; i++) if (assignments[i] === occIdx) itemList.push(i);
    if (itemList.length === 0) continue;

    const widths = itemList.map(function(i) { return items[i].widthM; });
    const n = widths.length;
    let sumW = 0;
    for (let k = 0; k < n; k++) sumW += widths[k];

    // Equal margins and interior gaps: n+1 equal spaces share the free room.
    // If that gap would fall below minSpacing, lock at minSpacing and center the pack.
    let gap = (occ.width - sumW) / (n + 1);
    let edgeMargin = gap;
    if (gap < minSpacing) {
      gap = minSpacing;
      const compactSpan = sumW + (n - 1) * minSpacing;
      edgeMargin = (occ.width - compactSpan) / 2;
    }

    // along-wall axis = normalize(cross(N, up_y))
    const N = occ.normal;
    const ax = N[1] * UP_Y[2] - N[2] * UP_Y[1];
    const ay = N[2] * UP_Y[0] - N[0] * UP_Y[2];
    const az = N[0] * UP_Y[1] - N[1] * UP_Y[0];
    const aLen = Math.hypot(ax, ay, az) || 1;
    const a = [ax / aLen, ay / aLen, az / aLen];

    let cursor = -occ.width / 2 + edgeMargin;
    for (let k = 0; k < n; k++) {
      const itemIdx = itemList[k];
      const w = widths[k];
      const t = cursor + w / 2;
      const wx = occ.center[0] + a[0] * t;
      const wz = occ.center[2] + a[2] * t;
      positions[itemIdx] = [wx, wz, itemHeight];
      vectors[itemIdx] = [N[0], N[2]];
      cursor += w + gap;
    }
  }
  return { positions, vectors };
}

// The style's shapes that have wall slots, smallest first, with their occupancies.
async function resolveShapes(catalog, styleKey, cdnBase, scriptBase) {
  const style = catalog.styles && catalog.styles[styleKey];
  if (!style) throw new Error('Unknown style: ' + styleKey);

  const order = (catalog.selectionOrder || []).filter(function(s) {
    return style.glbs && style.glbs[s];
  });
  if (order.length === 0) throw new Error('Style "' + styleKey + '" has no glbs matching selectionOrder');

  // Pre-resolve occupancies for each shape (parallel).
  const shapeOccs = {};
  await Promise.all(order.map(async function(shape) {
    shapeOccs[shape] = await getOccupanciesForShape(catalog, shape, styleKey, cdnBase, scriptBase);
  }));
  // Drop shapes without occupancies (e.g., no Occupancy_* meshes in the GLB).
  const usableOrder = order.filter(function(s) { return shapeOccs[s] && shapeOccs[s].length > 0; });
  if (usableOrder.length === 0) throw new Error('No usable occupancies for style ' + styleKey);
  return { usableOrder: usableOrder, shapeOccs: shapeOccs };
}

// Turn measured model sizes into drawn sizes. A model that only the enlargement
// makes wider than the largest room's widest slot gets the largest scale that
// fits; one too wide at real size is left at real size.
function enlargeModels(models, shapes) {
  const largest = shapes.shapeOccs[shapes.usableOrder[shapes.usableOrder.length - 1]];
  const widest = Math.max.apply(null, largest.map(function(o) { return o.width; })) - MODEL_FIT_SLACK_M;
  models.forEach(function(it) {
    it.modelScale = Math.max(1, Math.min(MODEL_ENLARGEMENT, widest / it.widthM));
    it.widthM *= it.modelScale;
    it.depthM *= it.modelScale;
  });
}

/**
 * Pack items into one or more rooms using selectionOrder.
 * @param {Array}  items     – [{ widthM, ... }] in display order. Original ordering is preserved.
 * @param {Object} catalog
 * @param {string} styleKey
 * @param {Object} settings  – { minSpacing, itemHeight }
 * @param {string} cdnBase
 * @param {string} scriptBase – babylon.js script base for fallback probe
 * @returns {Promise<Array<{ shape, glbName, occupancies, positions, vectors, indices, scale }>>}
 *   indices are positions back into the input `items` array; `scale` is 1 except
 *   in one-room mode (settings.oneRoomPerGallery), where a batch that fits no
 *   shape at natural size comes back as a single largest-shape room whose items
 *   were uniformly scaled by `scale` to fit — callers must scale written sizes by it.
 */
async function packIntoRooms(items, catalog, styleKey, settings, cdnBase, scriptBase) {
  const minSpacing = (settings && settings.minSpacing) || catalog.minSpacing || DEFAULTS.minSpacing;
  const itemHeight = (settings && settings.itemHeight) || DEFAULTS.itemHeight;
  const { usableOrder, shapeOccs } = await resolveShapes(catalog, styleKey, cdnBase, scriptBase);
  const style = catalog.styles[styleKey];

  // One room per gallery (folder): never overflow into chained rooms. The
  // smallest shape that fits at natural size wins; if none does, the largest
  // shape takes everything at a uniform scale below 1 (aspect ratios and
  // relative sizes preserved), found by binary search on tryFitItems. The
  // caller writes sizes back multiplied by the returned `scale`, so what the
  // viewer hangs matches the scaled widths packed here. When the spacing alone
  // overflows the largest room, spacing shrinks by the same factor as the art.
  if (settings && settings.oneRoomPerGallery) {
    const tagged = items.map(function(it, idx) { return Object.assign({}, it, { _origIdx: idx }); });
    for (let s = 0; s < usableOrder.length; s++) {
      const shape = usableOrder[s];
      const fit = tryFitItems(shapeOccs[shape], tagged, minSpacing);
      if (!fit) continue;
      const { positions, vectors } = placeItems(shapeOccs[shape], tagged, fit.assignments, minSpacing, itemHeight);
      return [{
        shape: shape,
        glbName: style.glbs[shape],
        occupancies: shapeOccs[shape],
        positions: positions,
        vectors: vectors,
        indices: tagged.map(function(r) { return r._origIdx; }),
        scale: 1
      }];
    }
    const largest = usableOrder[usableOrder.length - 1];
    const occs = shapeOccs[largest];
    const scaled = function(s) {
      return tagged.map(function(it) { return Object.assign({}, it, { widthM: it.widthM * s }); });
    };
    const shrinkSpacing = !tryFitItems(occs, scaled(0), minSpacing);
    const spacingAt = function(s) { return shrinkSpacing ? minSpacing * s : minSpacing; };
    let lo = 0, hi = 1;
    for (let iter = 0; iter < 50; iter++) {
      const mid = (lo + hi) / 2;
      if (tryFitItems(occs, scaled(mid), spacingAt(mid))) lo = mid; else hi = mid;
    }
    const fitItems = scaled(lo);
    const fit = tryFitItems(occs, fitItems, spacingAt(lo));
    const { positions, vectors } = placeItems(occs, fitItems, fit.assignments, spacingAt(lo), itemHeight);
    return [{
      shape: largest,
      glbName: style.glbs[largest],
      occupancies: occs,
      positions: positions,
      vectors: vectors,
      indices: tagged.map(function(r) { return r._origIdx; }),
      scale: lo
    }];
  }

  const rooms = [];
  // Tag with original indices so we can report them back even after slicing.
  let remaining = items.map(function(it, idx) { return Object.assign({}, it, { _origIdx: idx }); });

  while (remaining.length > 0) {
    let placed = false;
    for (let s = 0; s < usableOrder.length; s++) {
      const shape = usableOrder[s];
      const occs = shapeOccs[shape];
      const fit = tryFitItems(occs, remaining, minSpacing);
      if (fit) {
        const { positions, vectors } = placeItems(occs, remaining, fit.assignments, minSpacing, itemHeight);
        rooms.push({
          shape: shape,
          glbName: style.glbs[shape],
          occupancies: occs,
          positions: positions,
          vectors: vectors,
          indices: remaining.map(function(r) { return r._origIdx; }),
          scale: 1
        });
        remaining = [];
        placed = true;
        break;
      }
    }
    if (placed) continue;

    // Even the largest didn't fit — split off the largest prefix that does.
    const largest = usableOrder[usableOrder.length - 1];
    const occs = shapeOccs[largest];
    const cut = maxPrefixFit(occs, remaining, minSpacing);
    if (cut === 0) {
      throw new Error('A single item exceeds capacity in shape "' + largest + '" (item width too large)');
    }
    const prefix = remaining.slice(0, cut);
    const fit = tryFitItems(occs, prefix, minSpacing);
    if (!fit) throw new Error('Internal: maxPrefixFit reported ' + cut + ' but tryFitItems failed');
    const { positions, vectors } = placeItems(occs, prefix, fit.assignments, minSpacing, itemHeight);
    rooms.push({
      shape: largest,
      glbName: style.glbs[largest],
      occupancies: occs,
      positions: positions,
      vectors: vectors,
      indices: prefix.map(function(r) { return r._origIdx; }),
      scale: 1
    });
    remaining = remaining.slice(cut);
  }

  return rooms;
}

// === GLB probe (fallback path; results cached by URL) ===

const _occupancyCache = {};
let _babylonLoadPromise = null;

function _loadScript(src) {
  return new Promise(function(resolve, reject) {
    const s = document.createElement('script');
    s.src = src;
    s.onload = function() { resolve(); };
    s.onerror = function() { reject(new Error('Failed to load ' + src)); };
    document.head.appendChild(s);
  });
}

async function _ensureBabylonLoaded(scriptBase) {
  scriptBase = scriptBase || '../';
  if (typeof BABYLON !== 'undefined' && typeof BABYLON.GLTFFileLoader !== 'undefined') return;
  if (_babylonLoadPromise) return _babylonLoadPromise;
  _babylonLoadPromise = (async function() {
    if (typeof BABYLON === 'undefined') {
      await _loadScript(scriptBase + 'babylon.js');
    }
    if (typeof BABYLON.GLTFFileLoader === 'undefined') {
      await _loadScript(scriptBase + 'babylonjs.loaders.min.js');
    }
  })();
  return _babylonLoadPromise;
}

// Count door meshes (viewer convention: names starting with d_, see
// declarations.js regul_exp_door) in a template GLB. Cached by URL.
const _doorCountCache = {};

async function countDoorsInGLB(templateUrl, scriptBase) {
  if (_doorCountCache[templateUrl] != null) return _doorCountCache[templateUrl];
  await _ensureBabylonLoaded(scriptBase);

  const engine = new BABYLON.NullEngine();
  const scene = new BABYLON.Scene(engine);
  try {
    const lastSlash = templateUrl.lastIndexOf('/');
    await BABYLON.SceneLoader.AppendAsync(templateUrl.slice(0, lastSlash + 1), templateUrl.slice(lastSlash + 1), scene);
    const count = scene.meshes.filter(function(m) { return /^d_/.test(m.name); }).length;
    _doorCountCache[templateUrl] = count;
    return count;
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

async function extractOccupanciesFromGLB(templateUrl, scriptBase) {
  if (_occupancyCache[templateUrl]) return _occupancyCache[templateUrl];
  await _ensureBabylonLoaded(scriptBase);

  const engine = new BABYLON.NullEngine();
  const scene = new BABYLON.Scene(engine);
  try {
    const lastSlash = templateUrl.lastIndexOf('/');
    const rootUrl = templateUrl.slice(0, lastSlash + 1);
    const fileName = templateUrl.slice(lastSlash + 1);
    await BABYLON.SceneLoader.AppendAsync(rootUrl, fileName, scene);

    const meshes = scene.meshes.filter(function(m) { return /^Occupancy_\d+/i.test(m.name); });
    meshes.sort(function(a, b) {
      const na = parseInt(a.name.replace(/^Occupancy_/i, ''), 10) || 0;
      const nb = parseInt(b.name.replace(/^Occupancy_/i, ''), 10) || 0;
      return na - nb;
    });

    const result = [];
    for (const mesh of meshes) {
      mesh.computeWorldMatrix(true);
      mesh.refreshBoundingInfo();
      const worldMatrix = mesh.getWorldMatrix();
      const bb = mesh.getBoundingInfo().boundingBox;
      const center = bb.centerWorld;

      const normalsData = mesh.getVerticesData(BABYLON.VertexBuffer.NormalKind);
      if (!normalsData || normalsData.length < 3) continue;
      const localN = new BABYLON.Vector3(normalsData[0], normalsData[1], normalsData[2]);
      const worldN = BABYLON.Vector3.TransformNormal(localN, worldMatrix);
      worldN.normalize();

      const alongAxis = BABYLON.Vector3.Cross(worldN, BABYLON.Axis.Y);
      if (alongAxis.length() < 1e-6) continue;
      alongAxis.normalize();

      const positions = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind);
      let minProj = Infinity, maxProj = -Infinity;
      for (let i = 0; i < positions.length; i += 3) {
        const v = BABYLON.Vector3.TransformCoordinates(
          new BABYLON.Vector3(positions[i], positions[i + 1], positions[i + 2]),
          worldMatrix
        );
        const p = BABYLON.Vector3.Dot(v, alongAxis);
        if (p < minProj) minProj = p;
        if (p > maxProj) maxProj = p;
      }
      result.push({
        name: mesh.name,
        center: [center.x, center.y, center.z],
        normal: [worldN.x, worldN.y, worldN.z],
        width: maxProj - minProj
      });
    }
    _occupancyCache[templateUrl] = result;
    return result;
  } finally {
    scene.dispose();
    engine.dispose();
  }
}

// === Model helpers ===

// Footprint of a .glb as the viewer will stand it (unrotated, scale 1): widthM
// along its local x (lies along the wall), depthM along its local z (its front).
async function measureModelFile(file, scriptBase) {
  await _ensureBabylonLoaded(scriptBase);
  const engine = new BABYLON.NullEngine();
  const scene = new BABYLON.Scene(engine);
  const url = URL.createObjectURL(file);
  try {
    const container = await BABYLON.SceneLoader.LoadAssetContainerAsync(url, '', scene, null, '.glb');
    container.addAllToScene();
    const holder = new BABYLON.TransformNode('measure', scene);
    container.rootNodes.forEach(function(n) { n.parent = holder; });
    holder.computeWorldMatrix(true);
    holder.getChildMeshes(false).forEach(function(m) { m.computeWorldMatrix(true); });
    const b = holder.getHierarchyBoundingVectors(true);
    const widthM = b.max.x - b.min.x, depthM = b.max.z - b.min.z;
    if (!(widthM > 0) || !(depthM > 0)) throw new Error('no geometry');
    return { widthM: widthM, depthM: depthM };
  } finally {
    URL.revokeObjectURL(url);
    scene.dispose();
    engine.dispose();
  }
}

// A model stands off the wall slot by half its depth plus the clearance, on the floor.
function modelLocation(pos, vec, depthM) {
  const off = depthM / 2 + MODEL_CLEARANCE_M;
  return '[' + (pos[0] + vec[0] * off).toFixed(3) + ',' + (pos[1] + vec[1] * off).toFixed(3) + ',0.000]';
}

// === Image helpers ===

async function getImageDimensions(file) {
  return new Promise(function(resolve, reject) {
    const img = new Image();
    img.onload = function() {
      resolve({ width: img.naturalWidth, height: img.naturalHeight, name: file.name });
      URL.revokeObjectURL(img.src);
    };
    img.onerror = function() {
      reject(new Error('Failed to load image: ' + file.name));
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);
  });
}

function fileExtension(file) {
  return file.name.split('.').pop().toLowerCase();
}

function filterImageFiles(files) {
  return Array.from(files).filter(function(file) {
    return IMAGE_TYPES.indexOf(fileExtension(file)) !== -1;
  });
}

function isModelFile(file) {
  return MODEL_TYPES.indexOf(fileExtension(file)) !== -1;
}

// Everything a folder contributes to its room: images and 3dfile models.
function filterGalleryFiles(files) {
  return Array.from(files).filter(function(file) {
    return isModelFile(file) || IMAGE_TYPES.indexOf(fileExtension(file)) !== -1;
  });
}

// Container sniff on the first bytes. An extension says nothing about what is
// actually inside — a HEIC or TIFF renamed to .jpg passes every name check and
// then fails to decode in the browser, which is how an image ends up in the ZIP
// but not on a wall. Only the three containers the viewer can show pass here.
function isSupportedImageHeader(head) {
  if (head.length >= 8 &&
      head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47 &&
      head[4] === 0x0D && head[5] === 0x0A && head[6] === 0x1A && head[7] === 0x0A) return true; // PNG
  if (head.length >= 3 && head[0] === 0xFF && head[1] === 0xD8 && head[2] === 0xFF) return true; // JPEG
  if (head.length >= 12 &&
      head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 &&   // 'RIFF'
      head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return true; // 'WEBP'
  return false;
}

// Binary glTF: 'glTF' magic.
function isGlbHeader(head) {
  return head.length >= 4 && head[0] === 0x67 && head[1] === 0x6C && head[2] === 0x54 && head[3] === 0x46;
}

/**
 * Split picked files into what can be packed and what cannot. A file is kept
 * only when its extension is one we ship (the name reaches the server as-is, so
 * it decides the served content type) AND its first bytes are a PNG/JPEG/WebP
 * container. Files with no image-ish extension at all are dropped silently.
 *
 * @param {File[]|FileList} files
 * @returns {Promise<{accepted: File[], rejected: string[]}>} rejected = names
 */
async function screenImageFiles(files) {
  const accepted = [];
  const rejected = [];
  for (const file of Array.from(files)) {
    const ext = fileExtension(file);
    if (MODEL_TYPES.indexOf(ext) !== -1) {
      let glb = false;
      try { glb = isGlbHeader(new Uint8Array(await file.slice(0, 4).arrayBuffer())); } catch (e) { glb = false; }
      if (glb) accepted.push(file); else rejected.push(file.name);
      continue;
    }
    if (CANDIDATE_IMAGE_TYPES.indexOf(ext) === -1) continue;
    let ok = false;
    if (IMAGE_TYPES.indexOf(ext) !== -1) {
      try {
        ok = isSupportedImageHeader(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
      } catch (e) {
        ok = false;
      }
    }
    if (ok) accepted.push(file); else rejected.push(file.name);
  }
  return { accepted: accepted, rejected: rejected };
}

function getGalleryName(file) {
  const parts = file.webkitRelativePath.split('/');
  return parts.length > 1 ? parts[parts.length - 2] : 'gallery';
}

function groupFilesByFolder(files) {
  const groups = {};
  files.forEach(function(file) {
    const parts = file.webkitRelativePath.split('/');
    const folderPath = parts.slice(0, -1).join('/');
    const folderName = parts.length > 1 ? parts[parts.length - 2] : 'root';
    if (!groups[folderPath]) {
      groups[folderPath] = { name: folderName, path: folderPath, files: [] };
    }
    groups[folderPath].files.push(file);
  });
  return Object.values(groups);
}

// "1_" to "999_" at the start of a filename fixes the image's place in its
// folder's sequence. Four digits are not a prefix, so "2024_dusk.jpg" stays
// unnumbered instead of jumping to the end.
const SEQUENCE_PREFIX = /^(\d{1,3})_(?=.)/;

function sequenceNumber(name) {
  const m = SEQUENCE_PREFIX.exec(name);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Order one folder's files by numeric prefix; unnumbered files follow in name
 * order. A folder with no numbered file keeps its order and reports nothing.
 *
 * @param {File[]} files
 * @returns {{files: File[], sequence: null|{numbered: number, total: number,
 *            unnumbered: string[], duplicates: string[]}}}
 */
function orderBySequence(files) {
  const byName = function(a, b) { return a.name.localeCompare(b.name, undefined, { numeric: true }); };
  const numbered = [];
  const unnumbered = [];
  files.forEach(function(f) { (sequenceNumber(f.name) === null ? unnumbered : numbered).push(f); });
  if (numbered.length === 0) return { files: files, sequence: null };

  numbered.sort(function(a, b) { return (sequenceNumber(a.name) - sequenceNumber(b.name)) || byName(a, b); });
  unnumbered.sort(byName);
  const duplicates = numbered.filter(function(f, i) {
    const n = sequenceNumber(f.name);
    return (i > 0 && sequenceNumber(numbered[i - 1].name) === n) ||
           (i < numbered.length - 1 && sequenceNumber(numbered[i + 1].name) === n);
  });
  return {
    files: numbered.concat(unnumbered),
    sequence: {
      numbered: numbered.length,
      total: files.length,
      unnumbered: unnumbered.map(function(f) { return f.name; }),
      duplicates: duplicates.map(function(f) { return f.name; })
    }
  };
}

/**
 * Preview-only copy of a manifest with each image's sequence prefix put back
 * in front of its title, so the user can see which number landed where.
 * The saved manifest keeps clean titles.
 */
function withSequencePrefixes(config) {
  const copy = JSON.parse(JSON.stringify(config));
  for (const room in copy) {
    if (room === 'Technical') continue;
    for (const key in copy[room]) {
      const item = copy[room][key];
      if (!item || item.resource_type !== 'image' || !item.metadata) continue;
      const m = SEQUENCE_PREFIX.exec(item.resource.split('/').pop());
      if (!m) continue;
      // An untitled entry stays untitled: a bare prefix would draw a plaque.
      if (typeof item.metadata === 'object') {
        const title = typeof item.metadata.title === 'string' ? item.metadata.title : '';
        if (title && title.indexOf(m[0]) !== 0) item.metadata.title = m[0] + title;
        continue;
      }
      if (typeof item.metadata !== 'string') continue;
      const parts = /^(ID\s*#\d+\s*)?([\s\S]*)$/.exec(item.metadata);
      if (!parts[2] || parts[2].charAt(0) === '\n' || parts[2].indexOf(m[0]) === 0) continue;
      item.metadata = (parts[1] || '') + m[0] + parts[2];
    }
  }
  return copy;
}

// Compute default cm dimensions for a fresh image (longest edge = 120 cm).
function defaultCmDims(natWidth, natHeight) {
  const aspectRatio = natHeight / natWidth;
  if (aspectRatio <= 1) {
    return { wCm: DEFAULT_LONGEST_CM, hCm: DEFAULT_LONGEST_CM * aspectRatio };
  }
  return { wCm: DEFAULT_LONGEST_CM / aspectRatio, hCm: DEFAULT_LONGEST_CM };
}

function cmToBabylon(cm) { return parseFloat(cm) * SCENE_M_PER_CM; }

// === Main builder ===

/**
 * @param {Array}    galleries    – [{ name, folderName, files }]
 * @param {Function} onProgress   – (current, total, message) → void
 * @param {Object}   styleConfig  – the catalog style entry { name, root, glbs, ... }
 * @param {Object}   options      – { cdnBase, scriptBase }
 */
async function buildGalleryJSON(galleries, onProgress, styleConfig, options) {
  options = options || {};
  const cdnBase = options.cdnBase != null ? options.cdnBase : (typeof window !== 'undefined' && window.openvgal_cdn_base) || '';
  const scriptBase = options.scriptBase || '../';

  const catalog = await loadCatalog(cdnBase);
  const styleKey = _resolveStyleKey(catalog, styleConfig);
  const settings = (typeof GallerySettings !== 'undefined') ? GallerySettings.getValues() : {};

  const building = {};

  // Manifest keys must be unique: rooms are keyed by name, and a room's
  // artworks and doors share one object with its parent/resource/template fields.
  function freeKey(obj, key) {
    let k = key, n = 2;
    while (k in obj) k = key + ' (' + (n++) + ')';
    return k;
  }
  // Names the manifest uses itself; a folder may not take them.
  const usedRoomNames = { root: 1, none: 1, Technical: 1, parent: 1, resource: 1, template: 1 };
  function uniqueRoomName(name) {
    let k = name, n = 2;
    while (k in usedRoomNames || /^root#\d+$/.test(k)) k = name + ' (' + (n++) + ')';
    usedRoomNames[k] = 1;
    return k;
  }

  const topLevelCount = galleries.filter(function(g) {
    return filterGalleryFiles(g.files).length > 0;
  }).length;

  // Hub-less: one folder and the switch on means that folder's first room is the
  // entrance (parent 'none') and no hall is emitted at all. The hall carries the
  // brand sign, so skipping it drops the branding with it — that is the trade the
  // switch makes. It also removes the only place the style was recoverable from
  // (root.template), which is why Technical.style is written below.
  const skipHub = settings.skip_hub === true && topLevelCount === 1;

  if (!skipHub) {
    building['root'] = {
      parent: 'none',
      resource: 'root.glb',
      template: catalog.styles[styleKey].root
    };
  }

  // Resolve the root template's door-slot count: catalog first, GLB probe as
  // fallback. Only needed when overflow chaining could trigger.
  let doorsRoot = DEFAULT_DOORS_ROOT;
  if (topLevelCount > 2) {
    const styleEntry = catalog.styles[styleKey];
    if (styleEntry.rootDoors > 0) {
      doorsRoot = styleEntry.rootDoors;
    } else {
      try {
        const probed = await countDoorsInGLB(cdnBase + '/templates/' + styleEntry.root, scriptBase);
        if (probed > 0) doorsRoot = probed;
      } catch (e) {
        console.warn('Root door probe failed, assuming ' + DEFAULT_DOORS_ROOT + ' doors: ' + e.message);
      }
    }
    if (doorsRoot < 3 && topLevelCount > doorsRoot) {
      // Chaining needs parent + next + at least one gallery per hub.
      console.warn('Root template has only ' + doorsRoot + ' doors; hub chaining needs 3. Assuming 3.');
      doorsRoot = 3;
    }
  }
  let topIdx = 0;

  // Hub for the next top-level gallery; creates overflow hub entries on demand.
  function nextHubParent() {
    topIdx++;
    if (skipHub) return 'none';
    if (topLevelCount <= doorsRoot || topIdx <= doorsRoot - 1) return 'root';
    const j = Math.ceil((topIdx - (doorsRoot - 1)) / (doorsRoot - 2));
    const hubName = 'root#' + j;
    if (!building[hubName]) {
      building[hubName] = {
        parent: j === 1 ? 'root' : 'root#' + (j - 1),
        resource: 'root.glb',
        template: catalog.styles[styleKey].root
      };
    }
    return hubName;
  }

  const totalImages = galleries.reduce(function(sum, g) { return sum + g.files.length; }, 0);
  let processedImages = 0;

  for (const gallery of galleries) {
    const imageFiles = filterGalleryFiles(gallery.files);
    if (imageFiles.length === 0) continue;

    const galleryDisplayName = uniqueRoomName(gallery.name);
    const folderName = gallery.folderName || gallery.name;

    if (onProgress) onProgress(processedImages, totalImages, 'Processing ' + galleryDisplayName + '...');

    const items = [];
    for (const file of imageFiles) {
      if (isModelFile(file)) {
        try {
          const fp = await measureModelFile(file, scriptBase);
          items.push({ file: file, name: file.name, model: true, widthM: fp.widthM, depthM: fp.depthM });
        } catch (e) {
          console.warn('Skipping model ' + file.name + ': ' + e.message);
        }
        processedImages++;
        if (onProgress) onProgress(processedImages, totalImages, 'Loading ' + file.name + '...');
        continue;
      }
      try {
        const dims = await getImageDimensions(file);
        // A file may arrive with a starting width (cm) and starting metadata,
        // which replace the defaults derived from its pixels and filename.
        const start = file.openvgalStart || {};
        const cm = start.width > 0
          ? { wCm: start.width, hCm: start.width * dims.height / dims.width }
          : defaultCmDims(dims.width, dims.height);
        items.push({
          file: file,
          name: dims.name,
          cmWidth: cm.wCm,
          cmHeight: cm.hCm,
          widthM: cmToBabylon(cm.wCm),
          metadata: start.metadata !== undefined ? JSON.parse(JSON.stringify(start.metadata)) : undefined
        });
        processedImages++;
        if (onProgress) onProgress(processedImages, totalImages, 'Loading ' + file.name + '...');
      } catch (e) {
        console.warn('Skipping ' + file.name + ': ' + e.message);
        processedImages++;
      }
    }
    if (items.length === 0) continue;

    const models = items.filter(function(it) { return it.model; });
    if (models.length > 0) enlargeModels(models, await resolveShapes(catalog, styleKey, cdnBase, scriptBase));

    const packSettings = Object.assign({}, settings, {
      oneRoomPerGallery: settings.one_room_per_gallery === true
    });
    const rooms = await packIntoRooms(items, catalog, styleKey, packSettings, cdnBase, scriptBase);
    const folderBaseNames = new Set(items.map(function(it) { return it.name.replace(/\.[^/.]+$/, ''); }));

    let lastParent = nextHubParent();
    rooms.forEach(function(room, subIdx) {
      const galleryName = subIdx === 0 ? galleryDisplayName : galleryDisplayName + '#' + subIdx;
      building[galleryName] = {
        parent: lastParent,
        resource: galleryName + '.glb',
        template: room.glbName
      };

      room.indices.forEach(function(itemIdx, k) {
        const item = items[itemIdx];
        const baseName = item.name.replace(/\.[^/.]+$/, '');
        // The sequence prefix is ordering, not title. Keep it when the stripped
        // name is taken: another file in the folder, or a key already in the room.
        let key = baseName.replace(SEQUENCE_PREFIX, '');
        if (key !== baseName && (folderBaseNames.has(key) || key in building[galleryName])) key = baseName;
        const resourcePath = ('/' + folderName + '/' + item.name).normalize('NFC');
        const pos = room.positions[k];
        const vec = room.vectors[k];
        const title = key;
        key = freeKey(building[galleryName], key);
        // One-room shrink-to-fit: the manifest must carry the scaled sizes the
        // packer actually placed, or the viewer would hang them at natural size.
        const scale = room.scale || 1;
        if (item.model) {
          // width/depth: footprint in cm (same unit as images), what a relayout re-packs by.
          // scale: what the viewer applies to the file, enlargement included.
          building[galleryName][key] = {
            resource: resourcePath,
            resource_type: '3dfile',
            width: (item.widthM * scale / SCENE_M_PER_CM).toFixed(2),
            depth: (item.depthM * scale / SCENE_M_PER_CM).toFixed(2),
            scale: String(parseFloat((item.modelScale * scale).toFixed(4))),
            location: modelLocation(pos, vec, item.depthM * scale),
            vector: '[' + vec[0].toFixed(1) + ',' + vec[1].toFixed(1) + ']',
            metadata: title
          };
          return;
        }
        building[galleryName][key] = {
          resource: resourcePath,
          resource_type: 'image',
          width: (item.cmWidth * scale).toFixed(2),
          height: (item.cmHeight * scale).toFixed(2),
          location: '[' + pos[0].toFixed(3) + ',' + pos[1].toFixed(3) + ',' + pos[2].toFixed(3) + ']',
          vector: '[' + vec[0].toFixed(1) + ',' + vec[1].toFixed(1) + ']',
          metadata: item.metadata !== undefined ? item.metadata : title
        };
      });

      lastParent = galleryName;
    });
  }

  // Doors between rooms (parent ↔ child)
  // A door is keyed by the room it leads to; an artwork already holding that
  // key moves aside instead of being overwritten.
  function setDoor(room, target) {
    if (target in room) room[freeKey(room, target)] = room[target];
    room[target] = { resource: target + '.glb', resource_type: 'door' };
  }
  for (const galleryName of Object.keys(building)) {
    const parent = building[galleryName].parent;
    if (parent && parent !== 'none') {
      setDoor(building[parent], galleryName);
      setDoor(building[galleryName], parent);
    }
  }

  // `style` is the manifest's own record of what it was built on. Shape GLBs are
  // shared between styles (classic and modern use the same ones), so a hub-less
  // manifest has no other unambiguous anchor. Written on every manifest, hub or not.
  building['Technical'] = { ambientLight: 0.5, pointLight: 50, style: styleKey };
  Object.assign(building['Technical'], settings);
  // Record what was actually built, not what was asked for: the switch is ignored
  // when more than one folder has images, and a stored `true` would then contradict
  // the structure on re-import.
  building['Technical'].skip_hub = skipHub;
  // A packing choice for this build only, not a property of the gallery.
  delete building['Technical'].one_room_per_gallery;

  if (onProgress) onProgress(totalImages, totalImages, 'Done!');
  return building;
}

function _resolveStyleKey(catalog, styleConfig) {
  if (!styleConfig) return Object.keys(catalog.styles)[0];
  // Caller passed a style entry directly — reverse-look the key. The caller's
  // entry usually comes from a separately fetched catalog, so compare content;
  // root alone is ambiguous (several styles share T_root_B.glb).
  const keys = Object.keys(catalog.styles);
  const wanted = JSON.stringify(styleConfig);
  for (const k of keys) {
    if (catalog.styles[k] === styleConfig || JSON.stringify(catalog.styles[k]) === wanted) return k;
  }
  for (const k of keys) {
    if (styleConfig.root && catalog.styles[k].root === styleConfig.root) return k;
  }
  return keys[0];
}

/**
 * Re-fit the items in an existing room. Returns one or more room descriptors.
 *   roomEntries: array of { key, entry } pairs (entry has cm width/height + metadata)
 *   styleConfig: the style entry from catalog.styles[*]
 * Returns: [{ shape, glbName, items: [{ key, entry, location, vector }] }, ...]
 */
async function relayoutRoom(roomEntries, styleConfig, settings, options) {
  options = options || {};
  const cdnBase = options.cdnBase != null ? options.cdnBase : (typeof window !== 'undefined' && window.openvgal_cdn_base) || '';
  const scriptBase = options.scriptBase || '../';
  const catalog = await loadCatalog(cdnBase);
  const styleKey = _resolveStyleKey(catalog, styleConfig);

  const items = roomEntries.map(function(re) {
    return {
      key: re.key,
      entry: re.entry,
      cmWidth: parseFloat(re.entry.width),
      widthM: parseFloat(re.entry.width) * SCENE_M_PER_CM
    };
  });

  const rooms = await packIntoRooms(items, catalog, styleKey, settings, cdnBase, scriptBase);
  return rooms.map(function(room) {
    return {
      shape: room.shape,
      glbName: room.glbName,
      items: room.indices.map(function(origIdx, k) {
        const it = items[origIdx];
        const pos = room.positions[k];
        const vec = room.vectors[k];
        const isModel = it.entry.resource_type === '3dfile';
        return {
          key: it.key,
          entry: it.entry,
          location: isModel
            ? modelLocation(pos, vec, parseFloat(it.entry.depth || 0) * SCENE_M_PER_CM)
            : '[' + pos[0].toFixed(3) + ',' + pos[1].toFixed(3) + ',' + pos[2].toFixed(3) + ']',
          vector: '[' + vec[0].toFixed(1) + ',' + vec[1].toFixed(1) + ']'
        };
      })
    };
  });
}

// Every path the manifest references as artwork (images and gallery-folder models).
function collectImagePaths(config) {
  const paths = new Set();
  for (const roomName of Object.keys(config || {})) {
    const room = config[roomName];
    if (!room || typeof room !== 'object') continue;
    for (const key of Object.keys(room)) {
      const entry = room[key];
      if (entry && typeof entry === 'object' && (entry.resource_type === 'image' || entry.resource_type === '3dfile') && entry.resource) {
        paths.add(entry.resource);
      }
    }
  }
  return paths;
}

/**
 * Map manifest image path → File, for preview blob URLs and for the ZIP.
 *
 * Pass the built manifest as `config`: the pack then carries exactly what the
 * layout placed. Without it this walks extensions alone, which reads no bytes
 * and so cannot know that buildGalleryJSON dropped a file it couldn't decode —
 * that file would be absent from the manifest and present in the archive.
 */
function buildFileMap(galleries, config) {
  const wanted = config ? collectImagePaths(config) : null;
  const fileMap = {};
  for (const gallery of galleries) {
    const folderName = gallery.folderName || gallery.name;
    const imageFiles = filterGalleryFiles(gallery.files);
    for (const file of imageFiles) {
      // NFC: macOS file pickers give decomposed names (e + U+0301); servers and
      // unzip tools usually store composed ones, so the manifest URL must match.
      const path = ('/' + folderName + '/' + file.name).normalize('NFC');
      if (wanted && !wanted.has(path)) continue;
      fileMap[path] = file;
    }
  }
  return fileMap;
}

function downloadJSON(data, filename) {
  filename = filename || 'building_v2.json';
  const json = JSON.stringify(data, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildGalleryJSON,
    relayoutRoom,
    loadCatalog,
    packIntoRooms,
    buildFileMap,
    filterImageFiles,
    screenImageFiles,
    isSupportedImageHeader,
    groupFilesByFolder,
    orderBySequence,
    withSequencePrefixes,
    getImageDimensions,
    extractOccupanciesFromGLB,
    countDoorsInGLB,
    downloadJSON,
    SCENE_M_PER_CM,
    DEFAULT_LONGEST_CM,
    IMAGE_TYPES
  };
}
