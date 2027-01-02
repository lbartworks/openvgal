# Gallery JSON Format

`building_v2.json` is the single file that describes a gallery: its rooms, how they connect, and what hangs on the walls. Everything the viewer renders comes from this file (plus the GLB templates and materials it references).

← Back to [Architecture index](../ARCHITECTURE.md)

---

## Mental model

A gallery is a **tree of halls**. Exactly one hall is the **entrance** (`parent: "none"`); every other hall hangs off a parent via a door. Usually the entrance is a dedicated `root` hub with no artwork, but a single-folder gallery may skip it, in which case the one gallery hall is itself the entrance. Each hall either:

- loads a **fully designed GLB** (its `resource`), rendered as-is, or
- falls back to a **template GLB** (`template`) that the viewer furnishes at runtime with the artworks listed in the JSON.

The file has three nesting levels:

```
{ hall: { item: { ...fields } } }
  │       │
  │       └─ Level 3 — items (artworks or doors)
  └───────── Level 2 — hall properties
────────────  Level 1 — the hall list
```

---

## Level 1 — Hall list

The top level is a flat map of hall name → hall object. Order is not significant; the tree is reconstructed from each hall's `parent`.

```json
{
  "root":     { "parent": "none", ... },
  "gallery1": { "parent": "root", ... },
  "gallery2": { "parent": "gallery1", ... },
  "Technical": { ... }
}
```

`Technical` is a reserved key (see [Technical section](#technical-section)); every other key is a hall.

---

## Level 2 — Hall properties

| Field | Required | Description |
|-------|----------|-------------|
| `parent` | Yes | Name of the parent hall. `"none"` marks the entrance — exactly one hall has it, and that is where the viewer starts. |
| `resource` | Yes | GLB filename for a fully designed hall. If the file exists it loads as-is and the template is bypassed. If it doesn't exist, the viewer falls back to `template`. |
| `template` | Yes | Template GLB filename (prefixed `T_`), used when `resource` is absent. See [Creating Custom Templates](creating-templates.md). |
| `item_N` | No | Items in the hall — artworks or doors. Keys are arbitrary; only the `item`-vs-door distinction matters (via `resource_type`). |

```json
"gallery1": {
  "parent": "root",
  "resource": "gallery1.glb",
  "template": "T_pannels.glb",
  "item1": { ... },
  "item2": { ... }
}
```

> **resource vs template.** `resource` is tried first. This is what lets a gallery ship either as auto-furnished template rooms *or* as hand-designed GLBs, without changing the viewer. A missing `resource` GLB is not an error — it's the signal to furnish the `template`.

---

## Level 3 — Items

Every item is an **artwork**, a **door** or (experimental) a **3D object**, distinguished by `resource_type`.

### Door item

A door connects the current hall to another hall. The `resource` names the destination hall's GLB; clicking the door in the viewer loads that hall.

```json
"gallery1": {
  "resource": "gallery1.glb",
  "resource_type": "door"
}
```

### Artwork item

```json
"item1": {
  "resource": "gallery1/photo.jpg",
  "resource_type": "image",
  "width": 120.00,
  "height": 88.80,
  "location": [15.0, -14.6, 2.0],
  "vector": [-1.0, 0.0],
  "metadata": "Beach bike"
}
```

| Field | Description |
|-------|-------------|
| `resource` | Path to the image file, relative to the gallery root (e.g. `room/image.jpg`). For doors, the destination GLB name instead. |
| `resource_type` | `"image"` for artwork, `"door"` for a doorway. |
| `width`, `height` | Real-world dimensions in **centimetres**. See [Sizes and units](#sizes-and-units). |
| `location` | `[x, y, z]` position. **Z is up** in this file. See [Coordinate conventions](#coordinate-conventions). |
| `vector` | `[x, y]` normal — the vector to indicate from what direction should be visible. |
| `metadata` | Artwork sheet and plaque text: a `"Title\nSubtitle"` string, or an object with info fields. See [Metadata](#metadata-title-subtitle-and-info-fields). |

Supported image formats: `jpg`, `jpeg`, `png`, `webp`.

### 3D object item (experimental)

A `.glb` model standing on the floor, such as a vitrine or a sculpture.

```json
"vitrine": {
  "resource": "/gallery1/vitrine_white.glb",
  "resource_type": "3dfile",
  "width": "125.00",
  "depth": "62.00",
  "scale": "2.0833",
  "location": "[4.0,-14.2,0.0]",
  "vector": "[0.0,1.0]",
  "metadata": "Vitrine\nTest exhibit"
}
```

| Field | Description |
|-------|-------------|
| `resource` | Starting with `/`: from the gallery's own folders, like images. A bare file name loads from the shared model library (`models/` next to `templates/`). |
| `location` | `[x, y, z]` as for artworks. `z` is ignored: the model always stands on the floor. |
| `vector` | The direction the model's front faces. Its front is glTF +Z (Blender −Y). |
| `scale` | Optional uniform scale the viewer applies to the file, default `1` (1 m in the file is 1 scene metre). The generator writes `2.0833`, the factor pictures are drawn at (see [Sizes and units](#sizes-and-units)), times the room's shrink when one room per gallery shrinks everything to fit. A model that would then be wider than any wall gets the largest scale that fits. |
| `width`, `depth` | Footprint in real centimetres, like a picture's `width`, written by the generator (smaller than the real object when its `scale` was reduced to fit). The viewer ignores them; a re-layout packs by them. |
| `metadata` | One info box for the whole model, same format as artworks. |

In the viewer:

- The model loads with the room template, before the bake, so it casts baked shadows. It is not baked itself: its materials are lit by the studio environment (see [Lighting → Studio-lit objects](lighting.md#studio-lit-objects-ibl_--unlit_)).
- Lights and cameras inside the GLB are dropped.
- Visitors collide with one invisible box around the model. Clicking any part of it opens its info box and moves the camera in front of it at eye height, far enough back to show all of it unless a wall or panel is in the way.
- Leaving the room disposes the model with the rest of the room.

Limits for now: only rooms built on a template show models. Placement mode shows them but cannot move them. Mesh names starting with `d_` would be taken for doors, and `BJS_` materials are swapped for the shared ones, as in templates.

---

## Sizes and units

`width` / `height` are stored in **real-world centimetres**, not normalized units.

- Default longest edge is **120 cm** (the "M" bucket). The Customize editor offers **S = 60**, **M = 120**, **L = 180**, plus a free slider capped at **250 cm**.
- The viewer converts cm → Babylon scene metres with a single global factor of **`2.5 / 120`**. So a 120 cm artwork renders at the same on-screen size as the old 2.5 m default, and every other size scales proportionally.
- 3D objects are modelled in metres, so the generator records the same enlargement in their `scale`: `100 × 2.5 / 120`, about 2.08. A 1 m sculpture is drawn as large as a 1 m picture. The viewer adds no factor of its own, so a gallery keeps the `scale` it was built with.
- Aspect ratio is preserved from the source image; the editor sets the longest edge and derives the other dimension.

> **Migrating pre-3.4 files:** older galleries stored `width`/`height` as normalized values (longest edge = `1.00`). Those render at ~2.5 cm in a 3.4+ viewer. Rescale them with the [migration tool](https://openvgal.com/tools/migrate-pre34.html).

---

## Coordinate conventions

This is the most common source of confusion, because the JSON and the Babylon scene use different axis orders.

- **`location` is `[x, y, z]` with Z up.** In the Babylon scene, Y is up. The viewer maps JSON `[x, y, z]` → Babylon world `{ x, y: z, z: y }` (y and z are swapped).
- **`vector` is `[x, y]`** — the horizontal (floor-plane) normal the artwork faces. The frame is yawed by `atan2(vector.x, vector.y)` so artworks face into the room on walls at any angle, not only the four cardinal directions.

When a template is furnished automatically, the generator writes both of these for you from each `Occupancy_*` strip (see [Layout & Catalog](layout-and-catalog.md)). You only hand-author `location` / `vector` when placing artwork in a bespoke GLB.

---

## Metadata: title, subtitle and info fields

`metadata` is either a string or an object.

**String** (the original form; valid forever, never migrated). A newline (`\n`) separates the **title** from the **subtitle**:

```json
"metadata": "Beach bike\nOil on canvas, 2021"
```

Older galleries may carry a legacy `ID #N ` prefix; it is stripped on display and preserved by the Customize editor.

**Object**, used when the gallery declares info fields and at least one has a value:

```json
"metadata": {
  "title": "Beach bike",
  "subtitle": "Oil on canvas, 2021",
  "fields": { "f1": "Painted on site.\nPrivate collection." }
}
```

An object `title` never carries the `ID #N` prefix.

**Info fields** are declared per gallery in `Technical.info_fields`, an ordered list of up to 5 entries:

```json
"Technical": {
  "info_fields": [
    { "id": "f1", "label": "Description" },
    { "id": "f2", "label": "Provenance" }
  ]
}
```

- `label`: at most 24 characters.
- `id`: a new field gets `f(N+1)`, where `N` is the highest `fN` in `Technical.info_fields` or in any artwork's `fields`. An id can therefore return only once no artwork holds a value under it. Renaming a label keeps the id, so every artwork's value stays.

**Rules for editors**

- Write the string form when no field has a value and no other key is present (such as [`panel`](#text-panels)), the object form otherwise.
- Keep unknown keys, and `fields` values whose id isn't listed, through a load/save round-trip.
- Limits (enforced by editors, not by hosted storage): 5 fields, 24-character labels, and 2,000 characters per artwork across title + subtitle + all field values, counted as code points (`Array.from(s).length`).
- Values are plain text. Line breaks are kept; no markup, no Markdown. The viewer shows `http://` and `https://` URLs in them as links that open in a new tab.

**What the viewer shows**

- Title and subtitle: the artwork sheet (opens when a visitor clicks an artwork) and the artwork plaque.
- Text panel (`metadata.panel` present): the artwork sheet shows the panel's `text` below the subtitle, as plain selectable text with line breaks kept. The Markdown markers are removed (the leading `# ` or `## ` of a heading line, the asterisks of `*italic*`, `**bold**` and `***both***`); an unpaired asterisk stays, as on the panel itself.
- Info fields: only in the artwork sheet, below the subtitle. Each listed field with a non-empty value, in list order, as a small label heading over its text, line breaks preserved.
- The viewer ignores unknown keys and unlisted field ids, renders at most the first 5 listed fields, and stops rendering an artwork's text after 2,000 characters (panel text included).

### Text panels

A text panel is wall text (an intro, a statement) hung like an artwork. The artist types the text, a tool renders it to a PNG, and the PNG is an ordinary `"image"` entry. What makes it a panel is the reserved `panel` key in its `metadata` object, which keeps the typed text so an editor can re-render it later:

```json
"intro": {
  "resource": "/gallery1/text-panel.png",
  "resource_type": "image",
  "width": "120.00",
  "height": "70.31",
  "location": "[8.021,14.922,2.000]",
  "vector": "[0.0,-1.0]",
  "metadata": {
    "title": "",
    "subtitle": "",
    "panel": { "text": "# On water\n\nThese works…", "font": "serif", "align": "left", "scheme": "light" }
  }
}
```

An entry is a panel exactly when `metadata.panel` is present.

| Field | Values |
|-------|--------|
| `text` | The text as typed, at most **2,000 characters** (code points). A small Markdown subset: a line starting `# ` is a heading, `## ` a subheading, a blank line separates paragraphs, `*italic*` and `**bold**` inline. Anything else renders as typed. |
| `font` | `"serif"` (Source Serif 4) or `"sans"` (Inter). |
| `align` | `"left"` or `"center"`. |
| `scheme` | `"light"` (dark text, for light walls) or `"dark"` (light text, for dark walls). The PNG background is always transparent. |

- The `title` stays empty, so the viewer draws no plaque under the panel.
- The panel's width is the entry's `width` (60, 120 or 180 cm when made); the height follows from the text, at most 250 cm.
- Nothing is stored inside the PNG: hosted storage strips image metadata, so `metadata.panel` is the only copy of the text.
- **Editors must keep `panel` through a load/save round-trip, and write the object form of `metadata` whenever it is present**, even when no info field has a value.
- The viewer draws a panel frameless and transparent: a bare plane at `width` × `height`, close to the wall, using the PNG's alpha. No mount, frame margin, shadow or plaque, whatever `show_frames` says, and the lightmap bake ignores it (it neither occludes the wall nor receives a lightmap). Clicking it opens the artwork sheet like any image.

The tool is `site/js/text-panel.js`, also served from the CDN as `core/js/text-panel.js` with its fonts in `core/fonts/` (see [Generator](generator.md#text-panels)).

---

## Technical section (currently obsolete)

A reserved `Technical` block carries gallery-wide defaults. These are fallbacks — templates can override the ambient values via named empties (see [Lighting](lighting.md)).

```json
"Technical": {
  "ambientLight": 0.5,
  "pointLight": 50,
  "verticalPosition": 0.4
}
```

| Field | Description |
|-------|-------------|
| `ambientLight` | Default intensity for the hemispheric ambient lights. The lower hemisphere defaults to half this value. |
| `pointLight` | Default intensity for template point lights that don't encode their own `_I{value}`. |
| `verticalPosition` | Vertical placement hint used during layout. |
| `style` | Catalog style key the gallery was built on (`classic`, `dark`, `modern`). How the pack builder knows which templates to ship: styles share shape GLBs, so the filenames alone cannot identify one. Written by the generator on every manifest; older files fall back to matching `root.template`. |
| `title` | Optional exhibition title, at most 120 characters, shown at the top of the viewer's gallery map. Set from the builder's **Exhibition title** field in every mode; an embed host may override it on export (`docs/embed.md`). Hosted storage rejects a longer title. |
| `description` | Optional exhibition description, at most 1,000 characters (the builder's cap), shown under the title in the gallery map. Newlines are kept. The map clamps it to four lines with a "more" toggle. Neither field set → the map shows only the halls, as before. |
| `music` | Optional background track, one per gallery. A relative value (`"music.mp3"`) is an MP3 at the gallery root, resolved against the gallery's location like the images, and an exported pack bundles it. An absolute URL is streamed as-is and removed from exported packs. The viewer shows a music-note toggle only when the field is set; the track starts at the visitor's first click or key press and loops. The builder writes `"music.mp3"` from its **Background music** field. |
| `info_fields` | Optional ordered list of up to 5 `{ "id", "label" }` entries shown in the artwork sheet. See [Metadata](#metadata-title-subtitle-and-info-fields). |
| `skip_hub` | `true` when the gallery was built without an entrance hall. A record of what was built, not a runtime switch — the viewer reads the structure, not this flag. |
| `hand_placed` | `true` when artworks in the gallery were placed by hand in the viewer's [placement mode](viewer-runtime.md#placement-mode), rather than left where the packer put them. The hosted editor writes it; the viewer ignores it. |

---

## Worked example

A minimal two-hall gallery: a root hub with one door into a room that holds two images.

```json
{
  "root": {
    "parent": "none",
    "resource": "root.glb",
    "template": "T_root.glb",
    "gallery1": {
      "resource": "gallery1.glb",
      "resource_type": "door"
    }
  },
  "gallery1": {
    "parent": "root",
    "resource": "gallery1.glb",
    "template": "T_pannels.glb",
    "item1": {
      "resource": "gallery1/photo1.jpg",
      "resource_type": "image",
      "width": 120.0, "height": 88.8,
      "location": [15.0, -14.6, 2.0],
      "vector": [-1.0, 0.0],
      "metadata": "Beach bike\nOil on canvas"
    },
    "item2": {
      "resource": "gallery1/photo2.jpg",
      "resource_type": "image",
      "width": 60.0, "height": 90.0,
      "location": [10.0, -14.6, 2.0],
      "vector": [-1.0, 0.0],
      "metadata": "Harbour"
    }
  },
  "Technical": {
    "ambientLight": 0.5,
    "pointLight": 50,
    "verticalPosition": 0.4
  }
}
```

You almost never write this by hand — the [generator](generator.md) produces it from your image folders. Author it directly only for full control over placement.

---

## See also

- [Layout & Catalog](layout-and-catalog.md) — how the generator turns image folders into the item positions above.
- [Creating Custom Templates](creating-templates.md) — the GLBs that `template` / `resource` point at.
- [Viewer & Runtime](viewer-runtime.md) — how the viewer reads this file and resolves paths.
