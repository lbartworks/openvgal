# Journey Map

The journey map is the presentation beyond rectangular halls: instead of hanging photos in rooms, it plots them where the journey happened — GPS coordinates on a geographic map, joined in capture order by the route taken. It ships as a standalone `journey.html` in the pack next to `viewer.html`, driven by a `journey.json` next to it, and reuses the same photo files (`room/filename`) as the 3D gallery. Sharing the folder or ZIP shares both presentations.

← Back to [Architecture index](../ARCHITECTURE.md)

---

## journey.json format

```json
{
  "title": "June journey",
  "description": "Paris → Munich → Berlin",
  "photos": [
    {
      "resource": "/Trip/paris.jpg",
      "title": "Paris arrival",
      "lat": 48.8566,
      "lon": 2.3522,
      "taken": "2026-06-10T09:15:00"
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `title`, `description` | Shown in the page header. Optional. |
| `photos[].resource` | Photo path as in `building_v2.json` (leading slash, `room/filename`), resolved relative to `journey.html`. In generator preview it resolves through the same blob URLs the 3D preview uses. |
| `photos[].title` | Marker tooltip, panel heading and filmstrip label. Optional. |
| `photos[].description` | Caption shown under the title in the side panel (line breaks kept). Optional. The generator derives it from the manifest: everything after the title line in string metadata, or the `subtitle` field in object metadata — so words written in Customize appear here. |
| `photos[].lat`, `photos[].lon` | Decimal degrees. Required — photos without both are not plotted (the page ignores them). |
| `photos[].taken` | Capture time, ISO 8601 local datetime (offset allowed). The page sorts by it (untimed last, file order otherwise) and draws the route in that order. |
| `route` | Optional `[{ lat, lon }, …]` — the road actually travelled, drawn as the route line instead of straight photo-to-photo segments. Supply waypoints along the roads (a long overland leg like Nairobi → Cape Town needs them; straight lines would cross country the road doesn't). The generator does not compute one — route it in the producer (your Immich-side integration, a routing service, or by hand) and the page fits it into view along with the photos. |

Unknown fields are ignored, so producers can add their own (an Immich asset id, a caption) without breaking the page.

## Producing journey.json

**From the generator (built in).** When a gallery is built from folders, the generator reads GPS + capture time from each placed photo's JPEG EXIF (`site/js/exif-geo.js`) and writes `journey.json` with the geotagged photos — manifest titles, capture order. Photos without a GPS fix are counted and skipped (the build reports the count; it is stripped from the shipped file). The result section gains a **Journey map** preview button when at least one photo plotted. `Technical.journey: true` records that the manifest was built with one. PNG/WebP carry no EXIF GPS here, so geotagged JPEGs are the supported source.

**From an external integration.** `journey.json` is the whole contract: any producer — e.g. a hosting backend fetching photos from Immich, where assets already carry geo coordinates and capture times — writes the same shape pointing `resource` at wherever it stores the photo files, and `journey.html` renders it unchanged. The pack's `cloud` flavor carries `journey.json` as kernel data for exactly this: the host can render ours or its own map from the same file. Nothing in the page knows about Immich.

## The page

`journey.html` + `journey.js`: a dependency-free slippy map (hand-rolled Web Mercator over OpenStreetMap tiles — tiles need an internet connection, like the CDN flavor needs its CDN; photos stay local). The chrome deliberately mirrors the 3D viewer's overlay (same setup, same vocabulary): full-bleed map, dark-glass floating controls, top-centre "Made with OpenVGal" pill (removable with the anchor, as in the viewer), and a photo sheet styled like the artwork sheet.

- Fit-to-journey on load; drag to pan, wheel/buttons to zoom, ⌂ refits. Title/description sit in a glass card top-left (pass the gallery-map header treatment); a pill top-right opens the 3D gallery (`viewer.html`) in the same folder.
- Route polyline joins the photos in capture order — or follows `route` waypoints when the producer supplies the road; numbered thumbnail markers sit on each photo's coordinates.
- Picking a photo — marker, filmstrip card, or ←/→ — flies the map to it and opens the sheet (right panel desktop, bottom sheet on phones, ×/Esc closes): photo, title, description, then `Captured`/`Coordinates` info fields, odometer-style counter in the bottom control row.
- The bottom filmstrip is the gallery map's card row turned sideways: thumbnail, name and date per stop, wood-accent ring on the current one.
- **Guided tour** (bottom-row button, indigo while running — the cinematic visit's active state): the map flies stop to stop along the journey, dwelling on each photo long enough to read its description, then continues. Stop with the button, Esc, grabbing the map, or stepping manually — the visitor is back in control immediately.
- Deep links like the viewer's `?gallery=`: `journey.html?photo=<1-based index|resource>` opens on that stop, sheet open at closer zoom; add `?tour=1` to start the guided tour on load.
- No `journey.json` (or none with coordinates) → the viewer's loader-card styling carries a plain "no journey yet" message instead of a broken map. Every full pack ships the page, so a gallery built before this feature still opens — it just says so.

## Pack flavors

| Flavor | Journey files |
|--------|---------------|
| `full` | `journey.html`, `journey.js` bundled (viewer files) + `journey.json` when data exists |
| `cdn` | `journey.html`, `journey.js` referenced from the CDN core (`/core/journey.html`) + `journey.json` |
| `cloud` | `journey.json` only, as kernel data for the host |

Without journey data, `cloud` and `cdn` packs are byte-identical to before; `full` gains the two page files and nothing else.

## Privacy

`journey.json` publishes exact coordinates and capture times for every plotted photo. That is the point of sharing a journey — and it is also a precise record of where someone was, and when. Photo files in a shared pack can carry the same EXIF. Share accordingly.

---

## See also

- [Gallery JSON Format](gallery-json.md) — the 3D presentation and its `Technical` block.
- [Generator & ZIP Flow](generator.md) — where `journey.json` is built and packed.
- [Viewer & Runtime](viewer-runtime.md) — the 3D viewer's preview contract the journey preview reuses.
