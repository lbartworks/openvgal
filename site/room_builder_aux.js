async function  doDownload(filename, scene) {
	console.log('start download  ' + filename);
	
	await BABYLON.GLTF2Export.GLBAsync(scene, filename).then((glb) => {
	  glb.downloadFiles();
	  console.log('end download  ' + filename);
	});

}


// Horizontal width of a door plane across its opening, in its parent's space
// (the space the title is placed and scaled in). Returns 0 if it can't be measured.
var door_width=function(mesh, normal){
	var side = new BABYLON.Vector3(normal.z, 0, -normal.x);
	if (side.length() < 1e-6) return 0;
	side.normalize();
	mesh.computeWorldMatrix(true);
	var toParent = mesh.parent ? BABYLON.Matrix.Invert(mesh.parent.computeWorldMatrix(true)) : BABYLON.Matrix.Identity();
	var min = Infinity, max = -Infinity;
	mesh.getBoundingInfo().boundingBox.vectorsWorld.forEach(function(v){
		var d = BABYLON.Vector3.Dot(BABYLON.Vector3.TransformCoordinates(v, toParent), side);
		min = Math.min(min, d);
		max = Math.max(max, d);
	});
	return max - min;
}

// flat: thin unlit lettering for a wall instead of the solid 3D text. Returns the label mesh.
var text3D_builder=function(name, item_position, vector, parent, scene, maxWidth, flat){
	if (typeof fontContent === 'undefined' || !fontContent) return;	//font failed to load: skip the label
	const north_vector=new BABYLON.Vector3(0, 0, 1);
	var maxLength = maxWidth > 0 ? maxWidth * 0.9 : 1.3;

	var texto=name.replace("root", "Hall");
	texto=texto.replace(/d_(.+)_\d+/, "$1");

	//the label font lacks a glyph (e.g. CJK): draw it on a canvas plane instead
	if (Array.from(texto).some(function(c){ return !fontContent.glyphs[c]; })) {
		return canvasLabel_builder(texto, maxLength, item_position, vector, parent, scene, flat);
	}

	var makeLine = function(t){
		return BABYLON.MeshBuilder.CreateText("T_" + texto, t, fontContent, {
			size: 0.2,
			resolution: 5,
			depth: flat ? 0.01 : 0.075,
			sideOrientation:2 }, scene);
	};
	// text runs along local X
	var widthOf = function(m){
		var b = m.getBoundingInfo();
		return b.maximum.x - b.minimum.x;
	};

	var myText = makeLine(texto);

	//too wide: split at the space nearest the middle into two centered lines
	//(CreateText supports "\n" but left-aligns each line, so build them separately)
	if (widthOf(myText) > maxLength) {
		var mid = texto.length / 2, cut = -1;
		for (var i = 0; i < texto.length; i++) {
			if (texto[i] === " " && (cut < 0 || Math.abs(i - mid) < Math.abs(cut - mid))) cut = i;
		}
		if (cut > 0) {
			var top = makeLine(texto.slice(0, cut));
			var bottom = makeLine(texto.slice(cut + 1));
			top.position.y = 0.13;
			bottom.position.y = -0.13;
			myText.dispose();
			myText = BABYLON.Mesh.MergeMeshes([top, bottom], true);
			myText.name = "T_" + texto;
		}
	}

	//still too wide: scale it to fit the door width
	var textWidth = widthOf(myText);
	if (textWidth > maxLength) {
		var scaleFactor = maxLength / textWidth;
		myText.scaling.x = scaleFactor;
		myText.scaling.y = scaleFactor;
	}
	
	//place it
	myText.parent=parent;
	myText.position=new BABYLON.Vector3(item_position.x, item_position.y, item_position.z);
	
	//rotate
	var crossProduct = BABYLON.Vector3.Cross(north_vector, vector);
	// Calculate the dot product and use it to find the angle between vectors
    let dotProduct = BABYLON.Vector3.Dot(north_vector, vector);
    let angle = Math.acos(dotProduct);
	
	// Adjust the angle based on the direction of the cross product
    if (crossProduct.y < 0) {
        angle = -angle;
    }
	//let angle=Math.acos(BABYLON.Vector3.Dot(north_vector, vector)) * Math.sign(crossProduct.y);
		
	myText.rotate(BABYLON.Axis.Y, angle  , BABYLON.Space.LOCAL);
	
	//assign material
	if (flat) {
		myText.material = new BABYLON.StandardMaterial("T_mat_" + texto, scene);
		myText.material.specularColor = new BABYLON.Color3(0, 0, 0);
		myText.material.emissiveColor = new BABYLON.Color3(0.1, 0.1, 0.1);
		myText.material.disableLighting = true;
		myText.isPickable = false;
	} else {
		myText.material = BJS_materials["BJS_black_metal"];
	}
	return myText;
}

// Door label drawn with the system fonts, for names the 3D label font can't render.
// Same rules as text3D_builder: 0.2 m letters, two centred lines 0.26 m apart when too
// wide (split at the space nearest the middle, or the middle character when there is
// no space), then scaled to fit. Unlit, so it stays readable once the bake turns the
// runtime lights off; the T_ name keeps it out of the bake occluders.
var canvasLabel_builder=function(texto, maxLength, item_position, vector, parent, scene, flat){
	var EM_PX = 128, LINE_PX = Math.round(EM_PX * 0.26 / 0.2), PAD_PX = 8;
	var pxToWorld = 0.2 / EM_PX;
	var font = EM_PX + 'px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans", "Microsoft YaHei", "Malgun Gothic", sans-serif';

	var measureCtx = document.createElement("canvas").getContext("2d");
	measureCtx.font = font;
	var widthOf = function(t){ return measureCtx.measureText(t).width; };

	var lines = [texto];
	if (widthOf(texto) * pxToWorld > maxLength) {
		var chars = Array.from(texto);
		var mid = chars.length / 2, cut = -1;
		for (var i = 0; i < chars.length; i++) {
			if (chars[i] === " " && (cut < 0 || Math.abs(i - mid) < Math.abs(cut - mid))) cut = i;
		}
		if (cut > 0) lines = [chars.slice(0, cut).join(""), chars.slice(cut + 1).join("")];
		else if (chars.length > 1) {
			cut = Math.ceil(mid);
			lines = [chars.slice(0, cut).join(""), chars.slice(cut).join("")];
		}
	}

	var texW = Math.ceil(Math.max.apply(null, lines.map(widthOf))) + 2 * PAD_PX;
	var texH = lines.length * LINE_PX + 2 * PAD_PX;
	var dynTex = new BABYLON.DynamicTexture("T_tex_" + texto, {width: texW, height: texH}, scene, true);
	var ctx = dynTex.getContext();
	ctx.clearRect(0, 0, texW, texH);
	ctx.font = font;
	ctx.fillStyle = "#1a1a1a";
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	lines.forEach(function(t, k){ ctx.fillText(t, texW / 2, PAD_PX + (k + 0.5) * LINE_PX); });
	dynTex.update();
	dynTex.hasAlpha = true;

	var mat = new BABYLON.StandardMaterial("T_mat_" + texto, scene);
	if (flat) {	//letters as a stencil, so emissiveColor is the ink
		mat.opacityTexture = dynTex;
		mat.emissiveColor = new BABYLON.Color3(0.1, 0.1, 0.1);
	} else {
		mat.diffuseTexture = dynTex;
		mat.emissiveTexture = dynTex;
	}
	mat.specularColor = new BABYLON.Color3(0, 0, 0);
	mat.disableLighting = true;
	mat.useAlphaFromDiffuseTexture = true;
	mat.transparencyMode = BABYLON.Material.MATERIAL_ALPHABLEND;

	//XY plane like CreateText: the room side is the back face (+Z), so it gets the
	//unmirrored UVs; the front face's are mirrored so both sides read left-to-right
	var plane = BABYLON.MeshBuilder.CreatePlane("T_" + texto, {
		width: texW * pxToWorld,
		height: texH * pxToWorld,
		sideOrientation: BABYLON.Mesh.DOUBLESIDE,
		frontUVs: new BABYLON.Vector4(1, 0, 0, 1),
		backUVs: new BABYLON.Vector4(0, 0, 1, 1)
	}, scene);
	plane.material = mat;
	plane.isPickable = false;

	//still too wide: scale it to fit the door width
	var textWidth = (texW - 2 * PAD_PX) * pxToWorld;
	if (textWidth > maxLength) {
		var scaleFactor = maxLength / textWidth;
		plane.scaling.x = scaleFactor;
		plane.scaling.y = scaleFactor;
	}

	//place and rotate exactly like the 3D text
	plane.parent = parent;
	plane.position = new BABYLON.Vector3(item_position.x, item_position.y, item_position.z);
	var angle = Math.acos(BABYLON.Vector3.Dot(new BABYLON.Vector3(0, 0, 1), vector));
	if (BABYLON.Vector3.Cross(new BABYLON.Vector3(0, 0, 1), vector).y < 0) angle = -angle;
	plane.rotate(BABYLON.Axis.Y, angle, BABYLON.Space.LOCAL);
	return plane;
}

// Titles painted on the wall above the door (Technical.titles_on_wall).
// Looks at the room geometry straight above a door, from the room side, and returns the
// lowest patch of flat wall that fits a width x height title clear of trim, exit signs, etc,
// shrinking the title if it has to: {position, scale, mesh, uv}, position in the door's
// parent space. Null when there is none.
var wall_spot_above_door=function(door, normal, width, height, scene){
	var PAD = 0.07, GAP = 0.18, STEP = 0.03, REACH = 1.5, DEPTH = 0.6;	//GAP: clear wall between the title and the door, trim or sign below it
	var n = new BABYLON.Vector3(normal.x, 0, normal.z).normalize();
	var side = new BABYLON.Vector3(n.z, 0, -n.x);
	var toParent = door.parent ? BABYLON.Matrix.Invert(door.parent.computeWorldMatrix(true)) : BABYLON.Matrix.Identity();
	var dot = BABYLON.Vector3.Dot, transform = BABYLON.Vector3.TransformCoordinates;

	door.computeWorldMatrix(true);
	var corners = door.getBoundingInfo().boundingBox.vectorsWorld.map(function(v){ return transform(v, toParent); });
	var center = corners.reduce(function(a, b){ return a.add(b); }, BABYLON.Vector3.Zero()).scale(1 / corners.length);
	var top = Math.max.apply(null, corners.map(function(v){ return v.y; }));

	//grid over the wall: x across the door, y up from its top, z towards the room
	var left = -width / 2 - PAD;
	var cols = Math.ceil((width + 2 * PAD) / STEP) + 1, rows = Math.ceil(REACH / STEP) + 1;
	var front = new Array(cols * rows).fill(null);	//what the room sees at each grid point
	var toGrid = toParent.multiply(BABYLON.Matrix.FromValues(
		side.x, 0, n.x, 0,
		0, 1, 0, 0,
		side.z, 0, n.z, 0,
		-dot(center, side), -top, -dot(center, n), 1));
	var outside = function(a, b, c){	//triangle, or box when c is omitted
		if (!c) c = a;
		return Math.max(a.x, b.x, c.x) < left || Math.min(a.x, b.x, c.x) > -left
			|| Math.max(a.y, b.y, c.y) < 0 || Math.min(a.y, b.y, c.y) > REACH
			|| Math.max(a.z, b.z, c.z) < -DEPTH || Math.min(a.z, b.z, c.z) > DEPTH;
	};

	scene.meshes.forEach(function(mesh){
		if (!mesh.isVisible || !mesh.isEnabled() || /^(d_|Occupancy_|door_title$)/.test(mesh.name)) return;
		var matrix = mesh.computeWorldMatrix(true).multiply(toGrid);
		var box = mesh.getBoundingInfo().boundingBox.vectorsWorld.map(function(v){ return transform(v, toGrid); });
		if (outside(box.reduce(function(p, v){ return BABYLON.Vector3.Minimize(p, v); }), box.reduce(function(p, v){ return BABYLON.Vector3.Maximize(p, v); }))) return;
		var positions = mesh.getVerticesData(BABYLON.VertexBuffer.PositionKind), indices = mesh.getIndices();
		if (!positions || !indices) return;
		var pts = [];
		for (var i = 0; i < positions.length; i += 3) {
			pts.push(transform(new BABYLON.Vector3(positions[i], positions[i + 1], positions[i + 2]), matrix));
		}
		for (var t = 0; t + 2 < indices.length; t += 3) {
			var a = pts[indices[t]], b = pts[indices[t + 1]], c = pts[indices[t + 2]];
			if (outside(a, b, c)) continue;
			var area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
			if (Math.abs(area) < 1e-9) continue;	//seen edge-on
			var c0 = Math.max(0, Math.ceil((Math.min(a.x, b.x, c.x) - left) / STEP - 1e-6));
			var c1 = Math.min(cols - 1, Math.floor((Math.max(a.x, b.x, c.x) - left) / STEP + 1e-6));
			var r0 = Math.max(0, Math.ceil(Math.min(a.y, b.y, c.y) / STEP - 1e-6));
			var r1 = Math.min(rows - 1, Math.floor(Math.max(a.y, b.y, c.y) / STEP + 1e-6));
			for (var r = r0; r <= r1; r++) for (var q = c0; q <= c1; q++) {
				var x = left + q * STEP - a.x, y = r * STEP - a.y;
				var wb = (x * (c.y - a.y) - (c.x - a.x) * y) / area;
				var wc = ((b.x - a.x) * y - x * (b.y - a.y)) / area;
				if (wb < -1e-6 || wc < -1e-6 || wb + wc > 1 + 1e-6) continue;
				var z = a.z + wb * (b.z - a.z) + wc * (c.z - a.z);
				var seen = front[r * cols + q];
				if (Math.abs(z) <= DEPTH && (!seen || z > seen.z)) front[r * cols + q] = {z: z, mesh: mesh, t: t, wb: wb, wc: wc};
			}
		}
	});

	//lowest flat patch; at each size the second tolerance accepts gently curved walls
	var tries = [[1, 0.015], [1, 0.06], [0.8, 0.015], [0.8, 0.06], [0.6, 0.015], [0.6, 0.06]];
	for (var k = 0; k < tries.length; k++) {
		var scale = tries[k][0];
		var need = Math.ceil((height * scale + GAP + PAD) / STEP) + 1;
		var skip = Math.floor(width * (1 - scale) / 2 / STEP);	//columns a smaller title leaves free each side
		for (var r = 0; r + need <= rows; r++) {
			var patch = front.slice(r * cols, (r + need) * cols).filter(function(p, i){
				return i % cols >= skip && i % cols < cols - skip;
			});
			if (patch.indexOf(null) >= 0) continue;
			var lo = Infinity, hi = -Infinity;
			patch.forEach(function(p){ lo = Math.min(lo, p.z); hi = Math.max(hi, p.z); });
			if (hi - lo > tries[k][1]) continue;

			var hit = front[(r + (need >> 1)) * cols + (cols >> 1)];
			var uvs = hit.mesh.getVerticesData(BABYLON.VertexBuffer.UVKind), ids = hit.mesh.getIndices();
			var uvAt = function(o){
				return uvs[2 * ids[hit.t] + o] * (1 - hit.wb - hit.wc) + uvs[2 * ids[hit.t + 1] + o] * hit.wb + uvs[2 * ids[hit.t + 2] + o] * hit.wc;
			};
			var position = center.add(n.scale(hi + 0.012));
			position.y = top + r * STEP + GAP + height * scale / 2;
			return {position: position, scale: scale, mesh: hit.mesh, uv: uvs ? [uvAt(0), uvAt(1)] : null};
		}
	}
	return null;
}

// Paint a wall title light or dark, whichever reads on the wall colour behind it.
var ink_for_wall=async function(label, spot){
	var wall = spot.mesh.material;
	var rgb = null;
	try {
		var tex = (typeof _findAlbedoTexture === 'function') ? _findAlbedoTexture(wall) : null;
		if (tex && spot.uv) {
			await new Promise(function(resolve){ BABYLON.BaseTexture.WhenAllReady([tex], resolve); });
			//a small mip is enough: each of its pixels already averages a piece of wall
			var size = tex.getSize(), internal = tex.getInternalTexture();
			var level = internal && internal.generateMipMaps ? Math.max(0, Math.floor(Math.log2(Math.min(size.width, size.height) / 64))) : 0;
			var w = Math.max(1, size.width >> level), h = Math.max(1, size.height >> level);
			var pixels = await tex.readPixels(0, level);
			var wrap = function(v){ return v - Math.floor(v); };
			var px = Math.min(w - 1, Math.floor(wrap(spot.uv[0] * (tex.uScale || 1) + (tex.uOffset || 0)) * w));
			var py = Math.min(h - 1, Math.floor(wrap(spot.uv[1] * (tex.vScale || 1) + (tex.vOffset || 0)) * h));
			var at = (py * w + px) * 4;
			if (pixels) rgb = [pixels[at] / 255, pixels[at + 1] / 255, pixels[at + 2] / 255];
		} else if (typeof _findAlbedoColor === 'function') {
			var flat = _findAlbedoColor(wall);
			if (flat) rgb = [flat.r, flat.g, flat.b];
		}
	} catch (e) {
		console.warn("wall colour not readable, keeping the dark title", e);
	}
	if (!rgb || label.isDisposed()) return;
	if (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] < 0.45) label.material.emissiveColor = new BABYLON.Color3(0.88, 0.87, 0.84);
}

// Title of one door: on the wall above it when asked and there is room, floating otherwise.
var door_title_builder=function(name, door, normal, onWall, scene){
	var width = door_width(door, normal);
	if (onWall) {
		var label = text3D_builder(name, door.position, normal, door.parent, scene, width, true);
		if (!label) return;
		var box = label.getBoundingInfo();
		var spot = wall_spot_above_door(door, normal, (box.maximum.x - box.minimum.x) * label.scaling.x,
			(box.maximum.y - box.minimum.y) * label.scaling.y, scene);
		if (spot) {
			label.scaling.x *= spot.scale;
			label.scaling.y *= spot.scale;
			label.position = spot.position;
			label.position.y -= (box.maximum.y + box.minimum.y) / 2 * label.scaling.y;
			ink_for_wall(label, spot);
			return;
		}
		label.dispose(false, true);
	}
	text3D_builder(name, door.position, normal, door.parent, scene, width);
}

// Artwork `metadata` is either "Title\nSubtitle" (legacy "ID #N " prefix stripped)
// or { title, subtitle, fields: { id: text } } (docs/gallery-json.md § Metadata).
// Returns { title, subtitle, fields: [{ label, text }], panel }: fields follow the order
// of infoFields (Technical.info_fields, first 5 only) and skip empty values. panel is a
// text panel's words as plain text ('' for other entries). Output stops after 2,000
// code points across title, subtitle, field texts and panel.
var METADATA_MAX_FIELDS = 5;
var METADATA_MAX_CHARS = 2000;

// Text panel Markdown (docs/gallery-json.md § Text panels) without its markers, read
// the way site/js/text-panel.js renders it: "# "/"## " line prefixes, and paired
// *italic*, **bold**, ***both***. An asterisk without a partner stays as typed.
function panelPlainText(text) {
	function inline(s) {
		var out = '', i = 0, j;
		function closeSingle(from) {
			for (var k = from; k < s.length; k++) {
				if (s.charAt(k) !== '*') continue;
				if (s.charAt(k + 1) === '*') { k++; continue; }
				return k;
			}
			return -1;
		}
		while (i < s.length) {
			if (s.substr(i, 3) === '***' && (j = s.indexOf('***', i + 3)) > i + 3) {
				out += inline(s.slice(i + 3, j)); i = j + 3; continue;
			}
			if (s.substr(i, 2) === '**' && (j = s.indexOf('**', i + 2)) > i + 2) {
				out += inline(s.slice(i + 2, j)); i = j + 2; continue;
			}
			if (s.charAt(i) === '*' && s.charAt(i + 1) !== '*' && (j = closeSingle(i + 1)) > i + 1) {
				out += inline(s.slice(i + 1, j)); i = j + 1; continue;
			}
			out += s.charAt(i);
			i++;
		}
		return out;
	}
	return String(text).replace(/\r\n?/g, '\n').split('\n').map(function(line) {
		return inline(line.replace(/^#{1,2}\s+/, '').replace(/\s+$/, ''));
	}).join('\n').trim();
}

function readArtworkMetadata(metadata, infoFields) {
	var title = '', subtitle = '', values = {}, panel = '';
	if (typeof metadata === 'string') {
		var lines = metadata.replace(/^ID\s*#\d+\s*/, '').split('\n');
		title = lines[0] || '';
		subtitle = lines[1] || '';
	} else if (metadata && typeof metadata === 'object') {
		if (typeof metadata.title === 'string') title = metadata.title;
		if (typeof metadata.subtitle === 'string') subtitle = metadata.subtitle;
		if (metadata.fields && typeof metadata.fields === 'object') values = metadata.fields;
		if (metadata.panel && typeof metadata.panel.text === 'string') panel = panelPlainText(metadata.panel.text);
	}

	var budget = METADATA_MAX_CHARS;
	function clamp(s) {
		var chars = Array.from(s).slice(0, budget);
		budget -= chars.length;
		return chars.join('');
	}

	var result = { title: clamp(title), subtitle: clamp(subtitle), panel: clamp(panel), fields: [] };
	var listed = Array.isArray(infoFields) ? infoFields.slice(0, METADATA_MAX_FIELDS) : [];
	listed.forEach(function(f) {
		if (!f || typeof f.id !== 'string' || typeof f.label !== 'string') return;
		var value = values[f.id];
		if (typeof value !== 'string' || !value.trim() || budget <= 0) return;
		result.fields.push({ label: f.label, text: clamp(value) });
	});
	return result;
}

var plaque_builder = function(name, item_position, item_size, vector, metadata, scene) {
	// Renders an optional museum-style plaque below artwork using DynamicTexture

	var meta = readArtworkMetadata(metadata);
	if (!(meta.title + meta.subtitle).trim()) return;

	var titleText = meta.title;
	var subtitleText = meta.subtitle;

	// Plaque height is a fixed physical size, matching what an M-bucket artwork
	// (120 cm longest edge = 2.5 babylon m) used to produce — the text is drawn
	// off texH, so it never grows with the image. The width follows the artwork,
	// up to its full span; a line that still doesn't fit is shrunk to fit.
	var baseW = 2.5 * 0.38;
	var plaqueH = baseW * 0.3;
	var texH = Math.round(512 * 0.3);
	// Clamp to what a 2048 px texture can cover at this height, so the texture
	// aspect always matches the plane and the text is never stretched.
	var plaqueW = Math.min(item_size.width, plaqueH * (2048 / texH));
	var texW = Math.round(texH * (plaqueW / plaqueH));
	var maxTextW = texW * 0.96;

	var dynTex = new BABYLON.DynamicTexture("plaqueTex_" + name, {width: texW, height: texH}, scene, false);
	var ctx = dynTex.getContext();

	// Transparent background — only the text is painted, the wall shows through
	ctx.clearRect(0, 0, texW, texH);

	// Sets the font at `size`, shrinking it if `text` is wider than the plaque
	var fitFont = function(text, size, weight) {
		ctx.font = weight + size + "px Inter, Arial, sans-serif";
		var w = ctx.measureText(text).width;
		if (w > maxTextW) {
			size = Math.floor(size * maxTextW / w);
			ctx.font = weight + size + "px Inter, Arial, sans-serif";
		}
	};

	// Title — soft dark-gray text, centered
	var titleSize = Math.round(texH * 0.32);
	fitFont(titleText, titleSize, "bold ");
	ctx.fillStyle = "#5a5a5a";
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";
	var centerX = texW / 2;
	var centerY = subtitleText ? (texH * 0.38) : (texH / 2);
	ctx.fillText(titleText, centerX, centerY);

	// Subtitle — soft dark-gray text, centered
	if (subtitleText) {
		var subSize = Math.round(texH * 0.22);
		fitFont(subtitleText, subSize, "");
		ctx.fillStyle = "#5a5a5a";
		ctx.fillText(subtitleText, centerX, centerY + titleSize * 0.9);
	}

	dynTex.update();
	dynTex.hasAlpha = true;

	var plaqueMat = new BABYLON.StandardMaterial("plaqueMat_" + name, scene);
	plaqueMat.diffuseTexture = dynTex;
	plaqueMat.emissiveTexture = dynTex;
	plaqueMat.specularColor = new BABYLON.Color3(0, 0, 0);
	plaqueMat.disableLighting = true;
	plaqueMat.useAlphaFromDiffuseTexture = true;
	plaqueMat.transparencyMode = BABYLON.Material.MATERIAL_ALPHABLEND;

	var base_vector = new BABYLON.Vector3(0, 0, 0);
	var abstractPlane = BABYLON.Plane.FromPositionAndNormal(base_vector, vector);

	var plaquePlane = BABYLON.MeshBuilder.CreatePlane("lbl_plaque_" + name, {
		sourcePlane: abstractPlane,
		width: plaqueW,
		height: plaqueH,
		sideOrientation: BABYLON.Mesh.SINGLESIDE
	}, scene);

	// Position: centered below frame
	var plaqueOffsetDown = (item_size.height / 2 + margin / 2 + plaqueH / 2 + 0.03);

	plaquePlane.position = new BABYLON.Vector3(item_position.x, item_position.y, item_position.z)
		.add(vector.scale(3 * item_separation / 2))
		.subtract(new BABYLON.Vector3(0, plaqueOffsetDown, 0));

	plaquePlane.material = plaqueMat;
	plaquePlane.isPickable = false;

	// Each plaque keeps its own DynamicTexture, so merging them into one mesh saves
	// no draw calls (a MultiMaterial still draws one submesh per texture) — it only
	// risked cross-wiring the textures. Keep plaques as individual meshes (like the
	// artwork image planes) and parent them to a single node so visibility toggles
	// with one setEnabled() call.
	var plaquesRoot = scene.getTransformNodeByName('plaques_root');
	if (!plaquesRoot) plaquesRoot = new BABYLON.TransformNode('plaques_root', scene);
	plaquePlane.parent = plaquesRoot;
}

// The frame (or mount) behind one artwork, at the position of the base vector with the
// plane's rotation. Shared by item_builder and the placement mode's frame rebuild.
// frame_width: rim on each side; mat_width: passepartout between rim and artwork. The panel
// behind mat and artwork is recessed, so the rim stands in front of the picture; without
// a rim the whole mount ends at that depth. Sizes in metres. Every face is a quad with its own 4 vertices, and its
// UV2 holds its size in metres until pack_frame_uv2 lays the merged mesh out.
var FRAME_MAT_RECESS = 0.02;
// Artwork plane distance from the wall: 3 mm in front of the recessed panel, which is at
// item_separation - 0.001 - FRAME_MAT_RECESS.
var ART_WALL_OFFSET = 0.032;
var frame_box = function(name, item_position, item_size, vector, frame_width, mat_width, scene){
	const data = new BABYLON.VertexData();
	data.positions = []; data.normals = []; data.indices = []; data.uvs = []; data.uvs2 = [];

	// Corner p, edges u and v (axis-aligned); the visible side is the one u x v points to.
	function quad(p, u, v){
		const n = data.positions.length / 3;
		const normal = BABYLON.Vector3.Cross(u, v).normalize();
		[p, p.add(u), p.add(u).add(v), p.add(v)].forEach(c => {
			data.positions.push(c.x, c.y, c.z);
			data.normals.push(normal.x, normal.y, normal.z);
		});
		data.indices.push(n, n+2, n+1, n, n+3, n+2);
		data.uvs.push(0,0, 1,0, 1,1, 0,1);
		data.uvs2.push(0,0, u.length(),0, u.length(),v.length(), 0,v.length());
	}
	const V = (x, y, z) => new BABYLON.Vector3(x, y, z);
	// Rectangle of half size (x, y) facing the room at depth z.
	const face = (x, y, z) => quad(V(-x, -y, z), V(2*x, 0, 0), V(0, 2*y, 0));
	// Four walls around that rectangle from depth z0 to z1, facing out (dir 1) or in (dir -1).
	function walls(x, y, z0, z1, dir){
		const d = V(0, 0, z1 - z0);
		quad(V( dir*x, -y, z0), V(0, 2*y, 0), d);
		quad(V(-dir*x,  y, z0), V(0, -2*y, 0), d);
		quad(V( x,  dir*y, z0), V(-2*x, 0, 0), d);
		quad(V(-x, -dir*y, z0), V(2*x, 0, 0), d);
	}

	const front = item_separation/2 - (frame_width > 0 ? 0 : FRAME_MAT_RECESS);
	const x = item_size.width/2 + mat_width + frame_width;
	const y = item_size.height/2 + mat_width + frame_width;
	walls(x, y, -item_separation/2, front, 1);
	if (frame_width > 0){
		const ix = x - frame_width, iy = y - frame_width, w = frame_width;
		quad(V(-x, -y, front), V(2*x, 0, 0), V(0, w, 0));
		quad(V(-x, iy, front), V(2*x, 0, 0), V(0, w, 0));
		quad(V(-x, -iy, front), V(w, 0, 0), V(0, 2*iy, 0));
		quad(V(ix, -iy, front), V(w, 0, 0), V(0, 2*iy, 0));
		walls(ix, iy, front - FRAME_MAT_RECESS, front, -1);
		face(ix, iy, front - FRAME_MAT_RECESS);
	} else {
		face(x, y, front);
	}

	const box = new BABYLON.Mesh(name, scene);
	data.applyToMesh(box, true);
	box.position = new BABYLON.Vector3(item_position.x, item_position.y, item_position.z).add(vector.scale(item_separation/2-0.001));
	// Full-circle yaw so frames orient correctly on walls at any angle, not only N/S/E/W.
	box.rotate(BABYLON.Axis.Y, Math.atan2(vector.x, vector.z), BABYLON.Space.LOCAL);
	return box;
}

// Lays the merged frames' quads out in one 0..1 UV2 square, so the lightmap bake lights the
// frames like any other mesh. Quads sit in rows, tallest first, at one common scale.
function pack_frame_uv2(mesh){
	const GAP = 0.0625;	// metres between quads: 2 texels at the bake's 32 px/m
	const MIN = 0.09;	// thin sides are stretched to about 3 texels
	const uv = mesh.getVerticesData(BABYLON.VertexBuffer.UV2Kind);
	const quads = [];
	let area = 0, side = 0;
	for (let i = 0; i < uv.length; i += 8){
		const w = uv[i+4], h = uv[i+5];	// third corner = the quad's size
		const q = { i: i, turned: h > w, w: Math.max(w, h, MIN) + GAP, h: Math.max(Math.min(w, h), MIN) + GAP };
		quads.push(q);
		area += q.w * q.h;
		side = Math.max(side, q.w);
	}
	quads.sort((a, b) => b.h - a.h || b.w - a.w);

	function fits(size){
		let x = 0, y = 0, row = 0;
		for (const q of quads){
			if (x + q.w > size){ x = 0; y += row; row = 0; }
			if (y + q.h > size) return false;
			q.x = x; q.y = y;
			x += q.w;
			row = Math.max(row, q.h);
		}
		return true;
	}
	side = Math.max(side, Math.sqrt(area)) * 1.0001;
	while (!fits(side)) side *= 1.03;

	quads.forEach(q => {
		const x0 = (q.x + GAP/2) / side, x1 = (q.x + q.w - GAP/2) / side;
		const y0 = (q.y + GAP/2) / side, y1 = (q.y + q.h - GAP/2) / side;
		const corners = q.turned ? [x0,y0, x0,y1, x1,y1, x1,y0] : [x0,y0, x1,y0, x1,y1, x0,y1];
		for (let k = 0; k < 8; k++) uv[q.i + k] = corners[k];
	});
	mesh.setVerticesData(BABYLON.VertexBuffer.UV2Kind, uv);
}

// A text panel (metadata.panel, docs/gallery-json.md § Text panels) hangs as bare
// lettering: no mount, frame, shadow or plaque, and its PNG's alpha shows the wall.
function isTextPanel(entry) {
	var m = entry && entry.metadata;
	return !!(m && typeof m === 'object' && m.panel);
}
var PANEL_WALL_OFFSET = 0.01;	// a bare panel plane's distance from the wall

var item_builder= function(name, item_position, item_size, vector, material,scene, item_shadow_material=null, frame_margin=margin, bare=false){
	//places artwork as an image texture
	//adds a frame and both elements have a customizable separation from the wall
	//the thickness of the frame is half the separation
	//bare: the plane alone, close to the wall (text panels)
	
	const shadow_scale=1.3;
	var base_vector=new BABYLON.Vector3(0, 0, 0);
	const north_vector=new BABYLON.Vector3(0, 0, 1);
	var abstractPlane = BABYLON.Plane.FromPositionAndNormal(base_vector,vector );
	var item = BABYLON.MeshBuilder.CreatePlane(name, {sourcePlane: abstractPlane, width:item_size.width, height: item_size.height, sideOrientation: BABYLON.Mesh.SINGLESIDE},scene);

	//create the item shadow
	if (item_shadow_material!=null) {
		var item_shadow = BABYLON.MeshBuilder.CreatePlane("shadow", {sourcePlane: abstractPlane, width:item_size.width*shadow_scale, height: item_size.height*shadow_scale, sideOrientation: BABYLON.Mesh.SINGLESIDE},scene);
		item_shadow.position=new BABYLON.Vector3(item_position.x, item_position.y, item_position.z).add(vector.scale(0.01));
		item_shadow.material=item_shadow_material;
		
		let existing_shadow_object=scene.getMeshByName('shadows');
		if (existing_shadow_object){
			var merged_mesh = BABYLON.Mesh.MergeMeshes([existing_shadow_object, item_shadow], true);
			merged_mesh.name="shadows";
		} else {
			item_shadow.name="shadows";
		}

	}
	
	
	//the position is shifted away from the wall in the direction of the item vector (normal)
	item.position=new BABYLON.Vector3(item_position.x, item_position.y, item_position.z).add(vector.scale(bare ? PANEL_WALL_OFFSET : ART_WALL_OFFSET));
	item.checkCollisions= true;
	if (material!=  undefined){
		item.material=material;
		item.material.specularColor=new BABYLON.Color3(0,0,0);

	}
	if (bare) return item;



	let item2 = frame_box("box" + name, item_position, item_size, vector, frame_margin/2, 0, scene);


	//check if the mesh that merges all the frames is already created
	let existing_frame_object=scene.getMeshByName('frames');
	if (existing_frame_object){
		var merged_mesh = BABYLON.Mesh.MergeMeshes([existing_frame_object, item2], true);
		merged_mesh.name="frames";
	} else {
		item2.name="frames";
	}





	return item
}

// Builds an artwork's diffuse texture and reports when it is ready.
//
// Artwork textures are the largest memory cost in a big gallery: each arrives at
// 1024 px on the long edge and costs ~5.6 MB of VRAM, so 88 pieces is ~310 MB -
// past the per-tab ceiling on iOS. On touch devices we draw the image into a
// smaller DynamicTexture as it lands, so the full-size bitmap never reaches the
// GPU. That makes the texture asynchronous, hence onLoaded instead of the caller
// hooking onLoadObservable itself.
// alpha: keep the image's transparency (text panels).
var artwork_texture = function(url, material, scene, onLoaded, alpha){
	// The material is frozen before it has a texture, so re-point it and refreeze.
	var apply = function(tex){
		material.unfreeze();
		material.diffuseTexture = tex;
		material.freeze();
	};

	var cap = (typeof isTouchDevice !== 'undefined' && isTouchDevice
		&& typeof max_artwork_px !== 'undefined') ? max_artwork_px : 0;

	// Count a failed image as done, or one bad URL leaves the loading bar short
	// and the hall never opens.
	var onFailed = function(){
		console.warn("Artwork image failed to load: " + url);
		onLoaded();
	};

	if (!cap){
		var full = new BABYLON.Texture(url, scene, false, true, BABYLON.Texture.TRILINEAR_SAMPLINGMODE, null, function(){
			// Drop the broken texture so the material stays ready: a blank white plane.
			apply(null);
			full.dispose();
			onFailed();
		});
		full.hasAlpha = !!alpha;
		apply(full);
		full.onLoadObservable.add(onLoaded);
		return;
	}

	// A frozen material that has already drawn never recompiles its shader, so one
	// rendered before its image arrives would stay untextured (black) for good. A 1x1
	// placeholder from the start keeps the diffuse texture in the shader; the real
	// image then only swaps the sampler, which Babylon re-binds every frame.
	var placeholder = new BABYLON.DynamicTexture("artPlaceholder", {width: 1, height: 1}, scene, false);
	if (alpha) placeholder.hasAlpha = true;	// transparent until the image lands
	else placeholder.getContext().fillRect(0, 0, 1, 1);
	placeholder.update();
	apply(placeholder);

	var img = new Image();
	// The asset host sends Access-Control-Allow-Origin, so this keeps the
	// DynamicTexture's canvas untainted and therefore uploadable to WebGL.
	img.crossOrigin = "anonymous";
	img.onerror = onFailed;
	img.onload = function(){
		var scale = Math.min(1, cap / Math.max(img.width, img.height));
		var w = Math.max(1, Math.round(img.width * scale));
		var h = Math.max(1, Math.round(img.height * scale));
		var tex = new BABYLON.DynamicTexture(url, {width: w, height: h}, scene, true);
		tex.hasAlpha = !!alpha;
		tex.getContext().drawImage(img, 0, 0, w, h);
		tex.update();
		apply(tex);
		placeholder.dispose();
		onLoaded();
	};
	img.src = url;
};

// Models that would overlap are slid apart sideways, in manifest order; walls are not checked.
const MODEL_GAP_M = 0.3;

// Smallest slide along the unit direction (dx, dz) that takes the box clear of every
// placed box: 0 if it already is. Boxes are {min, max} vectors; only x and z count.
function _modelSlide(box, placed, dx, dz) {
	var slides = [0];
	placed.forEach(function (p) {
		if (Math.abs(dx) > 0.01) slides.push((p.max.x + MODEL_GAP_M - box.min.x) / dx, (p.min.x - MODEL_GAP_M - box.max.x) / dx);
		if (Math.abs(dz) > 0.01) slides.push((p.max.z + MODEL_GAP_M - box.min.z) / dz, (p.min.z - MODEL_GAP_M - box.max.z) / dz);
	});
	slides.sort((a, b) => Math.abs(a) - Math.abs(b));
	return slides.find(s => !placed.some(p =>
		box.min.x + s * dx < p.max.x && box.max.x + s * dx > p.min.x &&
		box.min.z + s * dz < p.max.z && box.max.z + s * dz > p.min.z)) || 0;
}

// Manifest "3dfile" items: a GLB placed like an image (location + vector, optional
// uniform scale), standing on the floor whatever its location z. A resource starting
// with "/" loads from the gallery's own folder, like images ("/gallery1/bust.glb");
// a bare file name from the shared library, <cdn>/models/ ("vitrine_white.glb").
// Called with the template, before the bake, so models cast baked shadows; their own
// meshes are studio-lit and never baked (see _isStudioLitMesh). They are plain scene
// content, so the room dispose on navigation takes them and their materials too.
async function load_models(config_file, room_name, scene) {
	var gallery = config_file[room_name];
	var names = Object.keys(gallery).filter(key => gallery[key]["resource_type"] == "3dfile");
	var library = ((typeof cdn_base !== 'undefined' && cdn_base) ? cdn_base : openvgal_location) + '/models/';
	var models = await Promise.all(names.map(async function (name) {
		var item = gallery[name];
		var res = String(item["resource"] || '');
		var url = res.startsWith('/') ? window.resolveImageUrl(res) : library + res;
		var split = url.startsWith('blob:') ? 0 : url.lastIndexOf('/') + 1;
		var container;
		try {
			container = await BABYLON.SceneLoader.LoadAssetContainerAsync(url.slice(0, split), url.slice(split), scene, null, '.glb');
		} catch (e) {
			console.error('[openvgal] model "' + name + '" failed to load from ' + url, e);
			return;
		}
		// a model brings no lights or cameras into the room
		container.lights.forEach(l => l.dispose());
		container.lights.length = 0;
		container.cameras.forEach(c => c.dispose());
		container.cameras.length = 0;
		container.meshes.forEach(m => { m.metadata = Object.assign({}, m.metadata, { ovgal_model: name }); });
		if (typeof applyStudioMaterial === 'function') container.materials.forEach(mat => applyStudioMaterial(mat, scene));
		container.addAllToScene();

		var holder = new BABYLON.TransformNode('model_' + name, scene);
		container.rootNodes.forEach(n => { n.parent = holder; });
		var location = JSON.parse(item["location"] || '[0,0,0]');
		var vector = JSON.parse(item["vector"] || '[0,1]');
		holder.scaling.setAll(Number(item["scale"]) || 1);
		//the model's front (+Z in Babylon, -Y in Blender) faces the vector; y and z are flipped
		holder.rotation.y = Math.atan2(vector[0], vector[1]);
		holder.position.set(location[0], 0, location[1]);
		holder.computeWorldMatrix(true);
		holder.getChildMeshes(false).forEach(m => m.computeWorldMatrix(true));
		var bounds = holder.getHierarchyBoundingVectors(true);
		return { name: name, holder: holder, bounds: bounds };
	}));

	var placed = [];
	models.filter(Boolean).forEach(function (model) {
		var name = model.name, holder = model.holder, bounds = model.bounds;
		var dx = Math.cos(holder.rotation.y), dz = -Math.sin(holder.rotation.y);   // the model's own sideways
		var slide = _modelSlide(bounds, placed, dx, dz);
		var shift = new BABYLON.Vector3(slide * dx, -bounds.min.y, slide * dz);   // y: lowest point to the floor
		holder.position.addInPlace(shift);
		bounds.min.addInPlace(shift);
		bounds.max.addInPlace(shift);
		placed.push(bounds);
		if (slide) console.warn('[openvgal] model "' + name + '" overlapped another one, moved ' + Math.abs(slide).toFixed(2) + ' m sideways');

		// visitors collide with one invisible box around the model, not its triangles
		var size = bounds.max.subtract(bounds.min);
		var collider = BABYLON.MeshBuilder.CreateBox('col_model_' + name, { width: size.x, height: size.y, depth: size.z }, scene);
		collider.position = bounds.min.add(bounds.max).scale(0.5);
		collider.isVisible = false;
		collider.metadata = { ovgal_model: name, ovgal_collider: true };
	});
}

function populate_template(config_file, room_name,scene){

    var showPlaques = config_file["Technical"]["show_plaques"] === true;
    // show_frames off collapses the frame margin, leaving a mount the exact size of the artwork
    var frame_margin = config_file["Technical"]["show_frames"] === false ? 0 : margin;
    // width/height in the JSON are real cm. Babylon scene units don't read 1:1 to
    // real-world — a longest-edge of 2.5 babylon m reads as ~120 cm to the viewer.
    const SCENE_M_PER_CM = 2.5 / 120;
	
	const vector_n=new BABYLON.Vector3(0, 0, 1);
	const vector_s=new BABYLON.Vector3(0, 0, -1);
	const vector_e=new BABYLON.Vector3(1, 0, 0);
	const vector_w=new BABYLON.Vector3(-1, 0, 0);
	
	//position the items
	// get all the non image items
	var gallery=config_file[room_name];
	var dict_items=Object.keys(gallery).filter(key => gallery[key]["resource_type"]== "image");
	num_items=dict_items.length;

	//get frame shadow material
	var shadow_texture = new BABYLON.Texture(materials_folder +"/shadow.png", scene, false, BABYLON.Texture.LINEAR_LINEAR);
	shadow_texture.hasAlpha=true;
	
	var item_shadow_material = new BABYLON.StandardMaterial("shadow_mat", scene);
	item_shadow_material.specularColor=new BABYLON.Color3(0,0,0);
	item_shadow_material.diffuseTexture = shadow_texture;
	item_shadow_material.useAlphaFromDiffuseTexture = true;
	
	let i=3
	for (var item of dict_items){
		//get location
		let location=JSON.parse(gallery[item]["location"]);

		let panel = isTextPanel(gallery[item]);

		//get material
		let items_material=new BABYLON.StandardMaterial("item_mat_"+ item);
		items_material.useAlphaFromDiffuseTexture = panel;
		items_material.freeze();
		items_material.specularColor=new BABYLON.Color3(0,0,0);
		items_material.maxSimultaneousLights=max_lights;
		//texture + loading-bar tick, assigned to the material by artwork_texture
		artwork_texture(window.resolveImageUrl(gallery[item]["resource"]), items_material, scene, ((j) => {
			return() => {
				percentage_artwork=percentage_artwork + j;
				if (Math.round(percentage_artwork) >= 100){
					markArtworksDone();
				}
			};
		})(100/num_items), panel);
		items_material.emissiveColor=new BABYLON.Color3(1, 1, 1);
		items_material.disableLighting=true;

		//get orientation
		let orientation=JSON.parse(gallery[item]["vector"])
		orientation=new BABYLON.Vector3(orientation[0], 0, orientation[1])

		//width/height are real cm; convert to babylon scene meters
		scaled_width = Number(gallery[item]["width"]) * SCENE_M_PER_CM;
		scaled_height = Number(gallery[item]["height"]) * SCENE_M_PER_CM;

		//notice that y and z are flippped
		let artwork_plane = item_builder(item + "_" + i ,{x:location[0], y:location[2], z:location[1]}, {width:scaled_width, height:scaled_height}, orientation, items_material, scene, null, frame_margin, panel);

		// Tag the plane with its position among the gallery's image items. The viewer
		// uses this to drive click→navigate, so the index can never drift even when the
		// template GLB contains decorative meshes whose names also end in _<digits>
		// (Fixture_0, Col_*_1, …). i starts at 3, so i-3 is the 0-based dict_items index.
		// ovgal_text_panel keeps a panel out of the lightmap bake (see _isBakeOccluder).
		if (artwork_plane) artwork_plane.metadata = panel ? { ovgal_artwork_idx: i - 3, ovgal_text_panel: true } : { ovgal_artwork_idx: i - 3 };

		//plaque below artwork (only if metadata has content beyond the ID prefix)
		if (gallery[item]["metadata"] && !panel) {
			plaque_builder(item + "_" + i, {x:location[0], y:location[2], z:location[1]}, {width:scaled_width, height:scaled_height}, orientation, gallery[item]["metadata"], scene);
		}

		//update loading bar in sync loop so browser can paint
		const round_per=Math.round(((i - 2) / num_items) * 100);
		document.getElementById("percentLoaded_artwork").textContent = `${round_per}%`;
		document.getElementById("loadingBar_artwork").style.width =`${round_per}%`;


		i=i+1;
	}
	
	if (dict_items.length>0)	{
		let framesMesh=scene.getMeshByName("frames");	// absent when every item is a text panel
		if (framesMesh) {
			framesMesh.createNormals(true);
			pack_frame_uv2(framesMesh);
			framesMesh.material=BJS_materials["frames"];
			framesMesh.alwaysSelectAsActiveMesh=true;
		}
		let shadowMesh=scene.getMeshByName("shadows");
		if (shadowMesh) shadowMesh.alwaysSelectAsActiveMesh=true;
	} else {
		markArtworksDone();
	}

	// Set plaque visibility from toggle state (one node parents every plaque)
	var plaquesRoot = scene.getTransformNodeByName("plaques_root");
	if (plaquesRoot) plaquesRoot.setEnabled(showPlaques);
	

	
	//locate doors in the json file
	var renamed_doors=0;
	var spare_doors=[];
	var titled_doors=[];
	dict_items=Object.keys(gallery).filter(key => gallery[key]["resource_type"]== "door");
	max_doors=dict_items.length;
	
	//go through the mesh check for doors and replace materials
	scene.meshes.map((mesh) => {

		if ((mesh.material != null) && mesh.material.name.startsWith("BJS_")){
			console.log("updating material " + mesh.material.name);
			let temp_name=mesh.material.name;
			mesh.material=BJS_materials[temp_name];
			mesh.alwaysSelectAsActiveMesh=true;
		}
		
		if (regul_exp_door.test(mesh.name)){
			if (renamed_doors >= max_doors){ //spare placeholder this room doesn't use: removed after the loop
				spare_doors.push(mesh);
			} else {
				mesh.name="d_" + dict_items[renamed_doors] + "_" + renamed_doors;
				normals = mesh.getVerticesData(BABYLON.VertexBuffer.NormalKind);
				normal = new BABYLON.Vector3(normals[0], normals[1], normals[2]);

				titled_doors.push({name: dict_items[renamed_doors].replace("#", " "), mesh: mesh, normal: normal});
			}
			renamed_doors++;
		}
	});
	// Disposed outside the loop: disposing mutates scene.meshes mid-iteration.
	spare_doors.forEach((mesh) => mesh.dispose());

	//put text (after the loop: wall titles need every wall to have its final material)
	const titles_on_wall = config_file["Technical"]["titles_on_wall"] === true;
	titled_doors.forEach((d) => door_title_builder(d.name, d.mesh, d.normal, titles_on_wall, scene));
	
	if (renamed_doors < max_doors){
		console.log("ERROR: Some doors in the json are not present in the template");
	}

		

	
	//remove replaced materials
	scene.materials.forEach(material => {
		if (material.name.startsWith('BJS_'))
			material.dispose(); 
		
	});
	

}	


function reset_loadbar(){
	percentage_materials=0;
	percentage_template=0;
	percentage_artwork=0;
	document.getElementById("loader").style.display = "none";
	document.getElementById("loader").id= "loaded";
	document.getElementById("percentLoaded_template").textContent = `${percentage_template}%`;
	document.getElementById("loadingBar_template").style.width =`${percentage_template}%`;
	document.getElementById("percentLoaded_materials").textContent = `${percentage_materials}%`;
	document.getElementById("loadingBar_materials").style.width =`${percentage_materials}%`;
	document.getElementById("percentLoaded_artwork").textContent = `${percentage_artwork}%`;
	document.getElementById("loadingBar_artwork").style.width =`${percentage_artwork}%`;
	setLightsProgress(0);
}

// Load-phase coordinator for template galleries. Artworks and the lightmap bake
// finish asynchronously and independently, so the loader must stay up until BOTH
// are done — otherwise the "Setting up lights" bar is hidden before (or without)
// the bake completing. Non-template paths never call beginTemplateLoad, so
// markArtworksDone falls back to hiding the loader immediately, as before.
var _loadPhase = { artworks: false, lights: false, active: false };

function beginTemplateLoad(){
	_loadPhase = { artworks: false, lights: false, active: true };
	setLightsProgress(0);
}

function setLightsProgress(p){
	var bar = document.getElementById("loadingBar_lights");
	var txt = document.getElementById("percentLoaded_lights");
	if (bar) bar.style.width = `${p}%`;
	if (txt) txt.textContent = `${p}%`;
}

function markArtworksDone(){
	if (!_loadPhase.active){ reset_loadbar(); return; }
	_loadPhase.artworks = true;
	_maybeFinishLoad();
}

function markLightsDone(){
	setLightsProgress(100);
	_loadPhase.lights = true;
	_maybeFinishLoad();
}

function _maybeFinishLoad(){
	if (_loadPhase.active && _loadPhase.artworks && _loadPhase.lights){
		_loadPhase.active = false;
		// Bake committed and artworks hung: capture reflections for live materials.
		if (typeof setupLiveReflections === 'function') setupLiveReflections();
		reset_loadbar();
		if (typeof postRoomEntered === 'function') postRoomEntered();
	}
}

