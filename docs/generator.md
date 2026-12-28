# Generator, ZIP & Local Development

The browser generator at `/create` turns image folders into a deployable gallery. This covers the build/ZIP flow, the Customize editor, and how to run everything locally without a round-trip.

← Back to [Architecture index](../ARCHITECTURE.md)

---

## Generator & ZIP flow

The generator builds a complete, self-contained deployment package:

1. User drops image folders into the generator (drop-zone wiring in `js/gallery-page.js`).
2. Generator fetches `cdn/templates/catalog.json` and the selected style's GLBs.
3. Each image is sized at a default 120 cm longest edge (cm preserved in the JSON); the user can adjust per-artwork in the [Customize editor](#customize-editor) before download. A `.glb` in a folder becomes a [3D object](gallery-json.md#3d-object-item-experimental) (experimental). See [3D objects](#3d-objects-experimental).
4. Layout runs (`packIntoRooms`, see [Layout & Catalog](layout-and-catalog.md)) — overflow rooms spawn automatically, unless **Shrink to fit in 1 room** is on in Gallery settings: then each folder hangs in a single room (one folder → entrance hall, one door, one room with the photos; several folders → one door per folder, every room holding its photos), artworks shrinking uniformly to fit the largest room when needed. The setting only shapes this first layout: it is not stored in the manifest, and a Customize re-layout packs as usual.
5. Everything is packaged into a ZIP:

```
gallery.zip/
  viewer.html
  babylon.js
  babylonjs.loaders.min.js
  room_builder_aux.js
  declarations.js          (openvgal_location = '.')
  overlay.html
  overlay.js
  overlay.css
  building_v2.json
  templates/
    T_root.glb  T_pannels.glb  T_nopannels.glb  T_small.glb
  materials/
    BJS_*.json  logo.png  shadow.png  concrete-23/  rust2/  Wallpaper/
  gallery1/
    image1.jpg  image2.jpg
  gallery2/ ...
  icons/ ...
  README.md
```

The ZIP uses relative paths (`openvgal_location = '.'`), so it works in any subfolder on any web server without configuration.

After **Download ZIP** (or the JSON-only download), the generator opens `/ready.html?name=<firstRoom>` in a new tab — a lightweight post-save page with a free-hosting walkthrough, a coming-soon "host it for me" CTA (`/hosting.html`), and Web-Share / X / Facebook / Instagram-caption-copy buttons. The window is opened synchronously inside the click handler so mobile browsers don't drop it as a deferred popup.

**Starting values.** A `File` handed to `buildGalleryJSON` may carry `file.openvgalStart = { width, metadata }`. `width` (cm) replaces the default 120 cm longest edge, with the height following from the image's aspect ratio. `metadata` replaces the title derived from the filename and is written as given. A file without it is sized and titled as above, so a gallery with no such file builds the same manifest as before.

---

## 3D objects (experimental)

A `.glb` dropped with a folder's images becomes a `3dfile` item in that folder's room.

- **Screening:** the file must start with the binary glTF header. A broken one is listed with the rejected files.
- **Size:** export the model at its real size, in metres. Don't enlarge it by eye.
- **Measuring:** the generator loads the model once to read its footprint: width along its local x, depth along its front (local z).
- **Enlarging:** the model is drawn about 2.08 times its real size, like the pictures, and the factor goes into its [`scale`](gallery-json.md#3d-object-item-experimental). One that would then be wider than the largest room's widest wall slot gets the largest scale that fits. Doors and ceilings don't follow the factor: a 1.8 m statue is drawn 3.75 m high.
- **Placing:** the model takes a wall slot like an artwork as wide as it is drawn. It stands on the floor in front of that slot, facing into the room, with 30 cm between its back and the wall (`MODEL_CLEARANCE_M`).
- **Packing:** the file is copied into the ZIP next to the images and resolved the same way in the preview. The standard ZIP also carries `materials/studio.env`, which lights models.
- **Customize:** a re-layout re-packs models with the images, so a template change carries them along.

Not yet supported: moving a model by hand. The plan is floor drag with a snap-to-wall facing in placement mode, with no free rotation or scale handles. Models from the shared library are not copied into a standard ZIP; the generator only writes models from the gallery's own folders.

## Text panels

Panels are added in the [Customize editor](#customize-editor): each room's list of artworks starts with a dashed **+ Add text panel** button. It opens a tool with a text area, font (serif / sans), alignment (left / center), text colour (dark / light), width (S 60, M 120, L 180 cm), a live preview and a **Download PNG** link. **Add panel** adds an image entry to the room with `metadata: { title: '', subtitle: '', panel }`, its width the chosen size and its height from the PNG's aspect and no fixed place: the room is re-laid out on Apply and the panel hangs wherever the packer puts it, like any artwork. The PNG gets a filename unique in the room (`text-panel.png`, `text-panel-2.png`, …) and goes into the host's file map (`window.openvgal_fileMap`), so the preview and the ZIP carry it. Panels are rendered at their final size and skip the downsizing step. The PNG has a transparent background; the viewer hangs it as bare lettering on the wall ([format](gallery-json.md#text-panels)).

The renderer is `site/js/text-panel.js`, a standalone script with no gallery or upload code, so other editors can load it from the CDN (`core/js/text-panel.js`):

```js
TextPanel.render({ text, font, align, scheme, size: 'S' | 'M' | 'L', name })
  // → Promise<{ file, width, height, widthCm, heightCm, panel }>
```

- `file` is a PNG `File` named `<name>.png`, rendered at 3,200 px on its longest edge. `width`/`height` are its pixels.
- `panel` is the value to store as `metadata.panel` ([format](gallery-json.md#text-panels)).
- It refuses, with an `Error` carrying `code`, text that is empty (`empty`), longer than 2,000 characters (`too_long`), or taller than 250 cm at the chosen width (`too_tall`). No file is produced.
- Type sizes are fixed in centimetres, so a wider panel holds more per line and comes out shorter.
- Fonts (Source Serif 4 and Inter, OFL, in `site/fonts/` with their licences) load through the FontFace API from `../fonts/` relative to the script's own URL. Set `TextPanel.fontBase` to load them from elsewhere.

Another front end can instead pass the result to the generator as [starting values](#generator--zip-flow): `{ width: widthCm, metadata: { title: '', subtitle: '', panel } }`.

---

## Customize editor

`site/create/customize.html` + `customize.js` load on demand the first time the user clicks **Customize**. The editor mounts inside the result section, hides the rest of the page while open, and operates on a **deep copy** of the generated JSON — so closing without re-laying-out leaves the underlying state untouched.

Per artwork it exposes:

- **Title and subtitle**, written back into `metadata` as `"<title>\n<subtitle>"` (a legacy `ID #N` prefix from older galleries is preserved, and ignored on display).
- **Size:** S / M / L bucket buttons (60 / 120 / 180 cm longest edge) plus a free slider capped at 250 cm. Display unit toggles cm ↔ inches; aspect ratio is preserved from the source image.

- **Text panels** (see [Text panels](#text-panels)): a panel row shows the start of its text with **Edit text** (reopens the tool with the stored text and replaces the PNG) and **Remove**, in place of the title, subtitle and info inputs. Title, subtitle and info batches skip panels. Cancel discards every panel change; on Apply the host keeps only the files the edited manifest still references, so a removed panel's PNG never reaches the ZIP.

Sizes are stored as cm strings in `width` / `height`. Re-laying-out after a size change calls `relayoutRoom`, which feeds the same `packIntoRooms` packer and emits new `location` / `vector` strings.

---

## Local Development

### Viewer dev mode

Add `?dev=1` to the viewer URL to skip the ZIP/generator round-trip and load the checked-in fixture directly.

1. From the repo root, run any static server (e.g. `python -m http.server 8080`).
2. Open `http://localhost:8080/site/viewer.html?dev=1`.

`?dev=1` sets:

- `window.openvgal_location = '/examples'` — viewer reads `/examples/building_v2.json` and image folders directly.
- `window.openvgal_cdn_base = '/cdn'` — templates and materials come from the local `cdn/` folder, not the deployed CDN.

Add `&folder=<name>` to load `examples/<name>/building_v2.json` instead, a test gallery with its own manifest (e.g. `?dev=1&folder=vitrine_test`).

`overlay.js` fetches `cdn_base + '/core/overlay.html'` first and falls back to local `overlay.html` if that 404s. `cdn/core/` is built by CI and is absent locally, so the fallback is what makes dev mode work end-to-end.

Edit any file under `site/`, `cdn/`, or `examples/` and refresh — no ZIP, no second server, no generator UI. Same code paths as production; only the source URLs change.

### Generator dev mode

`create/index.html?dev=1` applies the same trick to the generator: `CDN_BASE` is rewritten to `/cdn`, so the style picker, ZIP bundler, and `extractOccupanciesFromGLB` all read from the local `cdn/` folder. The preview iframe inherits `openvgal_cdn_base` from `window.parent`, so the rendered scene also uses your local templates.

```
http://localhost:8080/site/create/index.html?dev=1
```

Use this when iterating on `Occupancy_*` planes, fixture geometry, materials, or any other template-time asset the generator consumes before the viewer runs. Workflow: edit `cdn/templates/*.glb` in Blender → save → drop image folders → Build → Preview. No CDN upload.

---

## Headless pack command (Node)

`tools/pack/` builds the **cloud pack** (the kernel: `building_v2.json` at the root, images at `room/filename`; see `site/js/pack-definition.js`) from a folder on disk, with no browser. It has its own `package.json`; the static site, the ZIPs and the CDN build don't use it.

```
cd tools/pack && npm install          # once (jszip)
node tools/pack/pack.js <folder> --style classic --out gallery-cloud.zip
```

| Option | Meaning |
|--------|---------|
| `<folder>` | Each direct subfolder is one room; its PNG/JPEG/WebP files are the artworks. Loose files and deeper folders are ignored. |
| `--style` | Required. A style key from `templates/catalog.json`. An unknown key fails and lists the known ones. |
| `--out` | ZIP to write. Default `openvgal-gallery-cloud.zip`. |
| `--cdn` | Where templates come from: a local cdn folder (default: the repo's `cdn/`) or a URL such as `https://cdn.openvgal.com`. |

**It runs the generator's own code.** `node-env.js` loads `site/babylon.js`, the loaders, `gallery-settings.js`, `pack-definition.js` and `gallery-generator.js` unchanged. It only supplies the browser APIs they call: `fetch` for `file:` URLs, a minimal `XMLHttpRequest` so Babylon's `SceneLoader` can read the GLBs for the `NullEngine` occupancy probe, and an `Image` that measures the file. Folders are screened and ordered the way the drop zone does it (`screenImageFiles`, `orderBySequence`), and layout is `buildGalleryJSON` with the default settings. So the manifest matches what `/create` builds from the same input.

**Dimensions are orientation-corrected**, as a browser `<img>` reports them. A JPEG with EXIF orientation 5–8 has its axes swapped, so a phone photo stored sideways with orientation 6 measures as portrait (`width < height`). The backend relies on this when it bakes the rotation into the pixels. PNG and WebP are measured as stored.

**Order is the one difference from the browser.** The command takes room folders, and the unnumbered files inside each, in name order. A browser takes them in whatever order the OS lists the dropped folder. Room order decides which hub door each room hangs on. Use `1_`…`999_` file prefixes to pin the order inside a room.

Text fields (exhibition title, description, per-artwork info) are not written. The manifest's titles are the file names, as in the generator.

---

## See also

- [Layout & Catalog](layout-and-catalog.md) — the packer the generator runs.
- [Creating Custom Templates](creating-templates.md) — the assets the generator bundles.
- [Viewer & Runtime](viewer-runtime.md) — preview mode and path resolution.
