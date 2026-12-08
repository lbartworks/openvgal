/**
 * Journey map page logic (docs/journey-map.md).
 *
 * A standalone, dependency-free slippy map over OpenStreetMap tiles: photos
 * from journey.json plotted at their GPS coordinates, joined in capture
 * order by the journey route. This is the non-hall presentation — the same
 * photo files the 3D gallery hangs in rectangular rooms, plotted where the
 * journey actually happened instead.
 *
 * Data: journey.json next to this page ({ title, description, photos:
 * [{ resource, title, lat, lon, taken }] }), or, in generator preview
 * (?preview=iframe), window.parent.openvgal_journey with images resolved
 * through window.parent.openvgal_blobUrls — the same preview contract the
 * 3D viewer uses. External producers (an Immich integration in a host
 * backend) write the same journey.json; this page knows nothing about them.
 *
 * Map tiles need the internet (tile.openstreetmap.org), like the CDN-first
 * flavor needs its CDN; the photos themselves stay where the pack put them.
 */
(function(global) {
  'use strict';

  var TILE_SIZE = 256;
  var MAX_LAT = 85.05112878;
  var MIN_ZOOM = 1, MAX_ZOOM = 18;

  // --- Web Mercator slippy-map math (pure; unit-tested) --------------------

  function project(lat, lon, zoom) {
    var clamped = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
    var scale = TILE_SIZE * Math.pow(2, zoom);
    var sin = Math.sin(clamped * Math.PI / 180);
    return {
      x: (lon + 180) / 360 * scale,
      y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale
    };
  }

  function unproject(x, y, zoom) {
    var scale = TILE_SIZE * Math.pow(2, zoom);
    var n = Math.PI * (1 - 2 * y / scale);
    return {
      lat: Math.atan(Math.sinh(n)) * 180 / Math.PI,
      lon: x / scale * 360 - 180
    };
  }

  // Largest zoom (and centre) at which all points fit a w×h viewport.
  function fitBounds(points, width, height, padding) {
    if (!points.length) return { center: { lat: 0, lon: 0 }, zoom: MIN_ZOOM };
    var pad = padding == null ? 48 : padding;
    var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    points.forEach(function(p) {
      var w = project(p.lat, p.lon, 0);
      minX = Math.min(minX, w.x); maxX = Math.max(maxX, w.x);
      minY = Math.min(minY, w.y); maxY = Math.max(maxY, w.y);
    });
    var spanX = Math.max(maxX - minX, 1), spanY = Math.max(maxY - minY, 1);
    var zoom = Math.floor(Math.log2(Math.min(
      Math.max(width - pad * 2, 1) / spanX,
      Math.max(height - pad * 2, 1) / spanY
    )));
    zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
    if (points.length === 1) zoom = Math.min(MAX_ZOOM, Math.max(zoom, 14));
    var mid = unproject((minX + maxX) / 2 * Math.pow(2, zoom), (minY + maxY) / 2 * Math.pow(2, zoom), zoom);
    return { center: mid, zoom: zoom };
  }

  // The line to draw: the producer's road route when supplied
  // (data.route = [{lat, lon}, ...]), else the photos joined in order.
  function journeyRoute(data) {
    var route = ((data && data.route) || []).filter(function(p) {
      return p && isFinite(p.lat) && isFinite(p.lon);
    });
    if (route.length >= 2) return route;
    return ((data && data.photos) || []).filter(function(p) {
      return p && isFinite(p.lat) && isFinite(p.lon);
    });
  }

  function easeInOut(t) {
    return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
  }

  // One guided-tour leg: the zoom it flies at (both stops in frame, then
  // closer) and the endpoints in world pixels at that zoom.
  function tourLeg(a, b, width, height) {
    var fit = fitBounds([a, b], width || 800, height || 600, 80);
    var zoom = Math.max(MIN_ZOOM, Math.min(13, fit.zoom + 2));
    return {
      zoom: zoom,
      from: project(a.lat, a.lon, zoom),
      to: project(b.lat, b.lon, zoom)
    };
  }

  function tileUrl(x, y, z) {
    var sub = 'abc'[(x + y) % 3];
    return 'https://tile.openstreetmap.org/' + z + '/' + x + '/' + y + '.png';
  }

  global.JourneyMap = {
    project: project,
    unproject: unproject,
    fitBounds: fitBounds,
    journeyRoute: journeyRoute,
    tourLeg: tourLeg,
    easeInOut: easeInOut,
    tileUrl: tileUrl,
    MIN_ZOOM: MIN_ZOOM,
    MAX_ZOOM: MAX_ZOOM
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = global.JourneyMap;
  }

  // --- Page ---------------------------------------------------------------

  if (typeof document === 'undefined' || !document.getElementById('map')) return;

  var mapEl = document.getElementById('map');
  var tilesEl = document.getElementById('tiles');
  var routeEl = document.getElementById('route');
  var markersEl = document.getElementById('markers');
  var stripEl = document.getElementById('strip');

  var photos = [];
  var routePts = [];
  var selected = -1;
  var view = null; // { cx, cy, zoom } centre in world pixels at zoom
  var preview = false;

  function resolveImage(resource) {
    if (preview) {
      try {
        var blobs = window.parent.openvgal_blobUrls || {};
        if (blobs[resource]) return blobs[resource];
      } catch (e) { /* cross-origin parent: fall through to relative path */ }
    }
    return String(resource).replace(/^\//, '');
  }

  function byTaken(a, b) {
    if (a.taken && b.taken) return a.taken < b.taken ? -1 : (a.taken > b.taken ? 1 : 0);
    if (a.taken) return -1;
    if (b.taken) return 1;
    return 0;
  }

  function usable(data) {
    return (data.photos || []).filter(function(p) {
      return p && isFinite(p.lat) && isFinite(p.lon);
    }).sort(byTaken);
  }

  // Screen position of a lat/lon. Tiles live at integer zoom zr; a fractional
  // view.zoom (tour flights) scales the zr rendering by f around the centre.
  // view.cx/cy stay in world pixels at view.zoom, as the pan/zoom math expects.
  function screenOf(lat, lon, zr, f, kw, kh, w, h) {
    var wp = project(lat, lon, zr);
    return { x: w / 2 + (wp.x - kw) * f, y: h / 2 + (wp.y - kh) * f };
  }

  function render() {
    if (!view) return;
    var w = mapEl.clientWidth, h = mapEl.clientHeight;
    var zr = Math.round(view.zoom), f = Math.pow(2, view.zoom - zr);
    var convert = Math.pow(2, zr - view.zoom);
    var kw = view.cx * convert, kh = view.cy * convert;
    var n = Math.pow(2, zr);
    var x0 = Math.max(0, Math.floor((kw - w / 2 / f) / TILE_SIZE));
    var x1 = Math.min(n - 1, Math.floor((kw + w / 2 / f) / TILE_SIZE));
    var y0 = Math.max(0, Math.floor((kh - h / 2 / f) / TILE_SIZE));
    var y1 = Math.min(n - 1, Math.floor((kh + h / 2 / f) / TILE_SIZE));
    var tilePx = Math.round(TILE_SIZE * f);

    var tilesHtml = '';
    for (var ty = y0; ty <= y1; ty++) {
      for (var tx = x0; tx <= x1; tx++) {
        var sx = w / 2 + (tx * TILE_SIZE - kw) * f;
        var sy = h / 2 + (ty * TILE_SIZE - kh) * f;
        tilesHtml += '<img class="tile" alt="" draggable="false" src="' + tileUrl(tx, ty, zr) +
          '" style="left:' + sx.toFixed(1) + 'px;top:' + sy.toFixed(1) + 'px;width:' + tilePx + 'px;height:' + tilePx + 'px">';
      }
    }
    tilesEl.innerHTML = tilesHtml;

    routeEl.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    var pts = routePts.map(function(p) {
      var s = screenOf(p.lat, p.lon, zr, f, kw, kh, w, h);
      return s.x.toFixed(1) + ',' + s.y.toFixed(1);
    }).join(' ');
    routeEl.innerHTML =
      '<polyline points="' + pts + '" fill="none" stroke="#fff" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>' +
      '<polyline points="' + pts + '" fill="none" stroke="#b07d4f" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';

    photos.forEach(function(p, i) {
      var btn = markersEl.children[i];
      if (!btn) return;
      var s = screenOf(p.lat, p.lon, zr, f, kw, kh, w, h);
      btn.style.left = s.x + 'px';
      btn.style.top = s.y + 'px';
      btn.classList.toggle('selected', i === selected);
    });
    Array.prototype.forEach.call(stripEl.children, function(btn, i) {
      btn.classList.toggle('selected', i === selected);
    });
  }

  function fmtDate(taken) {
    if (!taken) return '';
    var d = new Date(taken);
    if (isNaN(d.getTime())) return String(taken).slice(0, 10);
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function fmtWhen(taken) {
    if (!taken) return '';
    var d = new Date(taken);
    if (isNaN(d.getTime())) return taken;
    return d.toLocaleString(undefined, {
      day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  }

  function openSheet() { document.body.classList.add('journey-sheet-open'); }
  function closeSheet() { document.body.classList.remove('journey-sheet-open'); }

  // sheet=false leaves the sheet as-is (initial load, before any pick).
  function select(i, fly, sheet) {
    if (!photos.length) return;
    if (sheet !== false) openSheet();
    selected = ((i % photos.length) + photos.length) % photos.length;
    var p = photos[selected];
    document.getElementById('photo-img').src = resolveImage(p.resource);
    document.getElementById('photo-img').alt = p.title || '';
    document.getElementById('photo-title').textContent = p.title || '';
    document.getElementById('photo-description').textContent = p.description || '';
    document.getElementById('photo-when').textContent = fmtWhen(p.taken);
    document.getElementById('photo-coords').textContent =
      p.lat.toFixed(5) + ', ' + p.lon.toFixed(5);
    document.getElementById('photo-counter').textContent =
      (selected + 1) + ' / ' + photos.length;
    if (fly && view) {
      var w = project(p.lat, p.lon, view.zoom);
      view.cx = w.x; view.cy = w.y;
    }
    var stripBtn = stripEl.children[selected];
    if (stripBtn) stripBtn.scrollIntoView({ block: 'nearest', inline: 'center' });
    render();
  }

  function fitAll() {
    if (!photos.length) return;
    var fit = fitBounds(routePts.concat(photos), mapEl.clientWidth, mapEl.clientHeight);
    var c = project(fit.center.lat, fit.center.lon, fit.zoom);
    view = { cx: c.x, cy: c.y, zoom: fit.zoom };
    render();
  }

  // --- Guided tour: fly stop to stop, dwelling on each photo -------------
  // The map's cinematic visit. Each leg flies at the tourLeg zoom with the
  // centre eased along the straight line between stops; the dwell is where
  // the photo and its description are read. Any grab of the map, the button,
  // Esc, or stepping with prev/next hands control back to the visitor.

  var tour = { playing: false, token: 0, raf: 0, timer: 0 };
  var TOUR_DWELL_MS = 4500;

  function tourBtnLabel() {
    var btn = document.getElementById('tour-btn');
    btn.classList.toggle('active', tour.playing);
    btn.title = tour.playing ? 'Stop guided tour' : 'Guided tour';
    btn.setAttribute('aria-label', btn.title);
  }

  function stopTour() {
    tour.token++;
    tour.playing = false;
    if (tour.raf) cancelAnimationFrame(tour.raf);
    if (tour.timer) clearTimeout(tour.timer);
    tour.raf = 0; tour.timer = 0;
    tourBtnLabel();
  }

  function tourSleep(ms, token) {
    return new Promise(function(resolve) {
      tour.timer = setTimeout(function() {
        tour.timer = 0;
        resolve(token === tour.token);
      }, ms);
    });
  }

  function flyTo(photo, token) {
    return new Promise(function(resolve) {
      if (!view || token !== tour.token) return resolve(false);
      var centre = unproject(view.cx, view.cy, view.zoom);
      var leg = tourLeg(centre, photo, mapEl.clientWidth, mapEl.clientHeight);
      var dist = Math.hypot(leg.to.x - leg.from.x, leg.to.y - leg.from.y);
      var dur = Math.max(2200, Math.min(6000, 1600 + dist * 1.6));
      var zStart = view.zoom;
      var start = performance.now();
      function frame(now) {
        if (token !== tour.token) return resolve(false);
        var t = Math.min(1, (now - start) / dur);
        var e = easeInOut(t);
        view.zoom = zStart + (leg.zoom - zStart) * e;
        var k = Math.pow(2, view.zoom - leg.zoom);
        view.cx = (leg.from.x + (leg.to.x - leg.from.x) * e) * k;
        view.cy = (leg.from.y + (leg.to.y - leg.from.y) * e) * k;
        render();
        if (t < 1) {
          tour.raf = requestAnimationFrame(frame);
        } else {
          tour.raf = 0;
          resolve(true);
        }
      }
      tour.raf = requestAnimationFrame(frame);
    });
  }

  async function runTour(token) {
    for (var i = 0; i < photos.length; i++) {
      if (token !== tour.token) return;
      select(i, false, true); // tour opens the sheet on each stop, like the gallery
      if (!(await flyTo(photos[i], token))) return;
      if (!(await tourSleep(TOUR_DWELL_MS, token))) return;
    }
    stopTour();
    fitAll();
  }

  function startTour() {
    if (!photos.length || tour.playing) return;
    tour.token++;
    tour.playing = true;
    tourBtnLabel();
    runTour(tour.token);
  }

  function buildMarkersAndStrip() {
    markersEl.innerHTML = '';
    stripEl.innerHTML = '';
    photos.forEach(function(p, i) {
      var marker = document.createElement('button');
      marker.type = 'button';
      marker.className = 'marker';
      marker.title = p.title || '';
      marker.setAttribute('aria-label', 'Photo ' + (i + 1) + (p.title ? ': ' + p.title : ''));
      marker.innerHTML = '<img alt="" draggable="false" src="' + resolveImage(p.resource) + '">' +
        '<span class="num">' + (i + 1) + '</span>';
      marker.addEventListener('click', function() { select(i, true); });
      markersEl.appendChild(marker);

      var thumb = document.createElement('button');
      thumb.type = 'button';
      thumb.title = p.title || '';
      var timg = document.createElement('img');
      timg.alt = ''; timg.draggable = false; timg.src = resolveImage(p.resource);
      var num = document.createElement('span');
      num.className = 'n'; num.textContent = String(i + 1);
      var name = document.createElement('span');
      name.className = 'card-name'; name.textContent = p.title || '';
      var date = document.createElement('span');
      date.className = 'card-date'; date.textContent = fmtDate(p.taken);
      thumb.appendChild(timg); thumb.appendChild(num);
      thumb.appendChild(name); thumb.appendChild(date);
      thumb.addEventListener('click', function() { select(i, true); });
      stripEl.appendChild(thumb);
    });
  }

  function showJourney(data) {
    photos = usable(data);
    routePts = journeyRoute({ route: data.route, photos: photos });
    if (!photos.length) { showError(); return; }
    document.getElementById('journey-title').textContent = data.title || 'Journey';
    document.getElementById('journey-description').textContent = data.description || '';
    var first = photos[0].taken, last = photos[photos.length - 1].taken;
    document.getElementById('journey-meta').textContent =
      photos.length + (photos.length === 1 ? ' photo' : ' photos') +
      (first && last ? ' · ' + fmtWhen(first) + (first !== last ? ' – ' + fmtWhen(last) : '') : '');
    buildMarkersAndStrip();
    fitAll();
    select(0, false, false);

    // Deep links, like the viewer's ?gallery=: ?photo=<1-based index|resource>
    // opens on that stop (sheet open, closer zoom); ?tour=1 starts the tour.
    var params = new URLSearchParams(window.location.search);
    var deep = params.get('photo');
    if (deep != null) {
      var idx = /^\d+$/.test(deep) ? parseInt(deep, 10) - 1 : -1;
      if (idx < 0) {
        idx = photos.findIndex(function(p) {
          return p.resource === deep || String(p.resource).replace(/^\//, '') === deep;
        });
      }
      if (idx >= 0 && idx < photos.length) {
        view.zoom = Math.max(view.zoom, 11);
        select(idx, true, true);
      }
    }
    if (params.get('tour') === '1') startTour();
  }

  function showError() {
    document.getElementById('layout').style.display = 'none';
    stripEl.style.display = 'none';
    document.getElementById('tour-btn').style.display = 'none';
    document.getElementById('journey-error').hidden = false;
  }

  // --- Interaction: drag pan, wheel/button zoom ---------------------------

  var drag = null;
  mapEl.addEventListener('pointerdown', function(e) {
    if (e.target.closest('.marker') || e.target.closest('.map-controls')) return;
    if (tour.playing) stopTour(); // grabbing the map ends the tour
    drag = { x: e.clientX, y: e.clientY, cx: view.cx, cy: view.cy };
    mapEl.classList.add('dragging');
    mapEl.setPointerCapture(e.pointerId);
  });
  mapEl.addEventListener('pointermove', function(e) {
    if (!drag || !view) return;
    view.cx = drag.cx - (e.clientX - drag.x);
    view.cy = drag.cy - (e.clientY - drag.y);
    render();
  });
  function endDrag() { drag = null; mapEl.classList.remove('dragging'); }
  mapEl.addEventListener('pointerup', endDrag);
  mapEl.addEventListener('pointercancel', endDrag);

  function zoomAt(z2, screenX, screenY) {
    if (!view) return;
    z2 = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z2));
    if (z2 === view.zoom) return;
    var f = Math.pow(2, z2 - view.zoom);
    // Keep the world point under the cursor anchored.
    var wx = view.cx + (screenX - mapEl.clientWidth / 2);
    var wy = view.cy + (screenY - mapEl.clientHeight / 2);
    view.zoom = z2;
    view.cx = wx * f - (screenX - mapEl.clientWidth / 2);
    view.cy = wy * f - (screenY - mapEl.clientHeight / 2);
    render();
  }
  mapEl.addEventListener('wheel', function(e) {
    e.preventDefault();
    var rect = mapEl.getBoundingClientRect();
    zoomAt(view.zoom + (e.deltaY < 0 ? 1 : -1), e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });
  document.getElementById('zoom-in').addEventListener('click', function() {
    zoomAt(view.zoom + 1, mapEl.clientWidth / 2, mapEl.clientHeight / 2);
  });
  document.getElementById('zoom-out').addEventListener('click', function() {
    zoomAt(view.zoom - 1, mapEl.clientWidth / 2, mapEl.clientHeight / 2);
  });
  document.getElementById('zoom-fit').addEventListener('click', fitAll);
  document.getElementById('tour-btn').addEventListener('click', function() {
    if (tour.playing) stopTour(); else startTour();
  });
  document.getElementById('sheet-close').addEventListener('click', closeSheet);
  document.getElementById('photo-prev').addEventListener('click', function() {
    if (tour.playing) stopTour();
    select(selected - 1, true);
  });
  document.getElementById('photo-next').addEventListener('click', function() {
    if (tour.playing) stopTour();
    select(selected + 1, true);
  });
  window.addEventListener('resize', render);
  window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') { if (tour.playing) stopTour(); else closeSheet(); }
    if (e.key === 'ArrowLeft') { if (tour.playing) stopTour(); select(selected - 1, true); }
    if (e.key === 'ArrowRight') { if (tour.playing) stopTour(); select(selected + 1, true); }
  });

  // --- Load -----------------------------------------------------------------

  (async function init() {
    var params = new URLSearchParams(window.location.search);
    preview = params.get('preview') === 'iframe';
    if (preview) {
      try {
        if (window.parent && window.parent.openvgal_journey) {
          showJourney(window.parent.openvgal_journey);
          return;
        }
      } catch (e) { /* fall through to fetch */ }
    }
    try {
      var r = await fetch('journey.json');
      if (!r.ok) throw new Error('journey.json ' + r.status);
      showJourney(await r.json());
    } catch (e) {
      showError();
    }
  })();
})(typeof window !== 'undefined' ? window : globalThis);
