// OpenVGAL Lighting System
// Manages all scene illumination: hemispheric ambient plus the startup lightmap
// bake (sun_/splash_ spots + F_ fixture area lights baked into per-mesh UV2 maps).

var _ovgal_lights = {
	ambientUp: null,
	ambientDown: null
};

// ---------------------------------------------------------------------------
// Bake tuning presets — the fixed bake settings; edit them here. Per-light cone angle/color authored in the GLB
// still override intensity/innerDeg/outerDeg/color at bake time (see _bindBakePass);
// these are the fallback used when nothing is authored.
var BAKE_DEFAULTS = {
	intensity: 0.8,      // spot brightness multiplier
	maxDist: 12.0,       // light reach in meters
	innerDeg: 12.0,      // cone inner angle (full brightness)
	outerDeg: 48.5,      // cone outer angle (falloff to zero)
	color: { r: 1.0, g: 0.97, b: 0.93 },
	ambient: 1.0,        // multiplier on the baked-in hemispheric ambient (1 = match runtime)
	shadowRes: 1024,     // per-light depth map resolution
	shadowDarkness: 0.18,// 0 = black shadow, 1 = no shadow
	shadowBias: 0.04,    // depth-compare bias in meters (acne vs peter-panning)
	aoStrength: 0.36,    // 0 = no AO, 1 = full AO darkening of the ambient
	aoRadius: 1.3,       // meters — only blockers within this reach darken
	aoBias: 0.08,        // normal offset (meters) lifting the march off the surface
	texelDensity: 32,    // target lightmap px per meter of surface (sizes each lightmap)
	minSize: 64,         // smallest lightmap (power of two)
	size: 1024           // largest lightmap (power of two)
};

/**
 * Initializes all lighting in the scene.
 * Call once after scene is created (before galleries load).
 * @param {BABYLON.Scene} scene
 * @param {Object} config - config_file_content (needs Technical.ambientLight)
 */
function initGalleryLighting(scene, config) {
	_ovgal_lights.ambientUp = new BABYLON.HemisphericLight("hemiLight_up", new BABYLON.Vector3(0, 1, 0), scene);
	_ovgal_lights.ambientDown = new BABYLON.HemisphericLight("hemiLight_down", new BABYLON.Vector3(0, -1, 0), scene);

	_ovgal_lights.ambientUp.intensity = config["Technical"]["ambientLight"];
	_ovgal_lights.ambientDown.intensity = config["Technical"]["ambientLight"] / 2;
}

/**
 * Sets up lighting for a newly loaded gallery room.
 * Call after template + artworks are loaded into the scene.
 * @param {BABYLON.Scene} scene
 * @param {Object} config - config_file_content
 */
function setupRoomLighting(scene, config) {
	// Set pointLight intensities: parse _I{value} from name, fall back to Technical.pointLight
	scene.lights.forEach(function(light) {
		if (light.name.startsWith("pointLight")) {
			var match = light.name.match(/_I(\d+(?:\.\d+)?)/);
			if (match) {
				light.intensity = parseFloat(match[1]);
			} else {
				light.intensity = config["Technical"]["pointLight"];
			}
		} else if (light.name.match(/^(?:sun|splash)_\d+/)) {
			// Authoring markers for the lightmap bake: their pose seeds the baked
			// spots, the runtime light itself stays off (zero-runtime-light design).
			light.setEnabled(false);
		} else if (light.name !== 'hemiLight_up' && light.name !== 'hemiLight_down') {
			light.setEnabled(false);
			console.log("Lighting: disabled unmanaged light '" + light.name + "')");
		}
	});

	// Read ambient intensity from template TransformNodes, fall back to Technical.ambientLight
	var ambUpNode = scene.transformNodes.find(function(n) { return n.name.match(/^ambientLightUp_I/i); });
	var ambDownNode = scene.transformNodes.find(function(n) { return n.name.match(/^ambientLightDown_I/i); });
	if (ambUpNode) {
		var m = ambUpNode.name.match(/_I(\d+(?:\.\d+)?)/);
		if (m && _ovgal_lights.ambientUp) {
			_ovgal_lights.ambientUp.intensity = parseFloat(m[1]);
			console.log("Lighting: ambientUp from template = " + m[1]);
		}
	}
	if (ambDownNode) {
		var m = ambDownNode.name.match(/_I(\d+(?:\.\d+)?)/);
		if (m && _ovgal_lights.ambientDown) {
			_ovgal_lights.ambientDown.intensity = parseFloat(m[1]);
			console.log("Lighting: ambientDown from template = " + m[1]);
		}
	}

	// Hide helper meshes from templates. F_ fixtures are decorative geometry only —
	// they seed the baked area lights (see _collectConesFromFixtures); no runtime
	// RectAreaLight is created from them anymore.
	scene.meshes.forEach(function(m) {
		if (m.name.match(/^Occupancy_/) || m.name === 'door_title') m.isVisible = false;
		// Doors (d_) are pure click targets: never drawn, but still picked and still
		// solid to the camera. isVisible = false would kill both (Babylon's default
		// pointer predicates require isVisible, and the active-mesh pass needs it too),
		// so drop them from every camera's layer instead: that skips the draw while
		// leaving picking and checkCollisions untouched.
		else if (m.name.match(/^d_/)) m.layerMask = 0;
	});
}

/**
 * Freezes all BJS_materials — call after lights AND materials are assigned to meshes.
 */
function freezeGalleryMaterials() {
	if (typeof BJS_materials !== 'undefined') {
		for (var matName in BJS_materials) {
			BJS_materials[matName].freeze();
		}
		console.log("Lighting: froze BJS_materials");
	}
}

/**
 * Drops the bake's cached state. Call after disposing a room's AssetContainer:
 * the dispose destroys the bake's ShaderMaterials (they live in scene.materials),
 * and the _ensure* guards would otherwise keep handing out the disposed objects.
 * Everything is rebuilt from BAKE_DEFAULTS on the next setupLightmapBake.
 */
function resetLightmapBakeCache() {
	// Mirrors and the glow material are scene-level, not part of the room's
	// container; drop them here so they never capture the next room.
	var b = _ovgal_bake;
	if (b) {
		for (var k in (b.mirrors || {})) {
			var crt = b.scene.customRenderTargets, i = crt.indexOf(b.mirrors[k]);
			if (i !== -1) crt.splice(i, 1);
			b.mirrors[k].dispose();
		}
		if (b.glowBoost) b.glowBoost.dispose();
		_giDispose();
		_bakeBVHDispose();
		if (b.giMat) b.giMat.dispose();
	}
	_ovgal_bake = null;
	window._bake = null;
}

// =====================================================================
// Spot-light cone collectors — shared by the lightmap bake. Resolve the
// authored spot markers (splash_N glTF spots, F_ fixtures, or a template
// marker spot) into world-space { pos, dir } cones the bake accumulates,
// one render pass per light. BAKE_MAX_LIGHTS caps how many a room may have.
// =====================================================================
var BAKE_MAX_LIGHTS = 100;

// Rect (area) light model. Each F_ fixture panel is baked as a grid of point
// sub-lights stratified across its rectangle, each at 1/samples intensity. The
// offset shadow casters average into a soft penumbra — a true area light, reusing
// the splash pass + per-light depth map with no shader change. Samples per edge
// scale with that edge's length (SPACING), so a long strip fills without a gap and
// a short side isn't over-sampled; MAX_PER_AXIS + BAKE_MAX_LIGHTS cap the total.
var BAKE_RECT_SPACING = 1.0;      // target meters between area-light samples
var BAKE_RECT_MAX_PER_AXIS = 15;  // per-edge sample cap
// Rect sub-lights emulate a Lambertian panel, not a spotlight. Two constraints:
//  (1) a 90-degree "cone" is not a cone: its outer edge is the plane through
//      the light with normal = aim, and that plane hits the floor/walls as a
//      dead-straight HARD LINE when the feather is thin. So the shoulder must
//      be WIDE — flat only within 45 of the aim, then a long smooth ramp — so
//      any cutoff reads as a soft gradient, never an edge.
//  (2) grazing (~90, the concave-corner texels of the adjacent wall) must get
//      a SMALL but nonzero amount: exactly-zero-at-90 leaves the corner strip
//      dark from both panels (dark wedge); full-at-90 over-lights it (bright
//      leak). Outer just past 90 puts grazing at ~10% on the wide ramp — soft
//      corner fill, no wedge either way. The tiny bleed a few degrees behind
//      the plane is visually negligible.
var BAKE_RECT_COS_OUTER = Math.cos(100 * Math.PI / 180);  // ~-0.174 — ~10% fill at grazing
var BAKE_RECT_COS_INNER = Math.cos(45 * Math.PI / 180);   // ~0.707 — wide soft shoulder

// Parse cone origins + aim directions from the F_ fixtures, expanded into the
// rect model's sample grid. Returns { lights, count }.
function _collectConesFromFixtures(scene) {
	var lights = [];   // per-cone { pos, dir } for the shadow bake
	var count = 0;

	function parseCoord(s) {
		if (s.charAt(0) === 'n') return -parseFloat(s.substring(1));
		return parseFloat(s);
	}

	var fixtures = scene.meshes.filter(function (m) { return m.name.match(/^F_\d+/); });

	// Pass 1: resolve each panel's aim + oriented frame + desired grid. Emission
	// waits until the sample budget is settled — the old emit-until-full loop cut
	// a panel off mid-grid (lit on one side only, and under-powered because
	// 1/(nu*nv) assumed the full grid) and left every later panel dark.
	var panels = [];
	for (var i = 0; i < fixtures.length; i++) {
		var fixture = fixtures[i];
		var parts = fixture.name.split("_");
		if (parts.length < 5) continue;

		var bx = parseCoord(parts[2]);
		var by = parseCoord(parts[3]);
		var bz = parseCoord(parts[4]);
		// Blender (x, y, z) -> Babylon (x, z, y), same mapping as the rect lights.
		var axis = new BABYLON.Vector3(bx, bz, by);
		if (axis.length() < 0.01) continue;
		axis.normalize();

		// Emission direction. The panel emits along the LOCAL -Z of a frame oriented
		// from the name vector (yaw = atan2(x,z), pitch = -atan2(-y, horiz)), not the
		// raw vector. Build that rotation and read its -Z, so the aim is derived with
		// no handedness assumption.
		var horizLen = Math.sqrt(axis.x * axis.x + axis.z * axis.z);
		var aimYaw = (horizLen < 0.01) ? 0 : Math.atan2(axis.x, axis.z);
		var aimPitch = -Math.atan2(-axis.y, horizLen);
		var aimRot = BABYLON.Matrix.RotationYawPitchRoll(aimYaw, aimPitch, 0);
		var aim = BABYLON.Vector3.TransformNormal(new BABYLON.Vector3(0, 0, -1), aimRot);
		aim.normalize();

		fixture.computeWorldMatrix(true);
		fixture.refreshBoundingInfo();
		var pos = fixture.getAbsolutePosition();
		var bb = fixture.getBoundingInfo().boundingBox;
		var wm = fixture.getWorldMatrix();
		var half = bb.extendSize;   // local half-sizes (respect the panel's own frame)

		// The panel's three oriented world axes (local X/Y/Z mapped through the world
		// matrix), each with its world half-extent = local half-size × axis scale.
		// Sorting by half-extent, the two largest are the rectangle's in-plane edges;
		// the smallest is its thickness (normal). This follows a rotated/tilted panel
		// exactly — unlike the axis-aligned bounding box, which a rotation skews.
		var ax = [
			{ d: BABYLON.Vector3.TransformNormal(BABYLON.Axis.X, wm), h: half.x },
			{ d: BABYLON.Vector3.TransformNormal(BABYLON.Axis.Y, wm), h: half.y },
			{ d: BABYLON.Vector3.TransformNormal(BABYLON.Axis.Z, wm), h: half.z }
		];
		for (var a = 0; a < 3; a++) { ax[a].h *= ax[a].d.length(); ax[a].d.normalize(); }
		ax.sort(function (p, q) { return q.h - p.h; });
		var U = ax[0], V = ax[1];   // in-plane edges (half-extents U.h, V.h)

		// Samples per edge proportional to its length: a long strip gets many
		// samples along its length (no middle gap) without wasting them across its
		// narrow side. Capped per axis and by the global light budget.
		var nu = Math.min(BAKE_RECT_MAX_PER_AXIS, Math.max(1, Math.round(2 * U.h / BAKE_RECT_SPACING)));
		var nv = Math.min(BAKE_RECT_MAX_PER_AXIS, Math.max(1, Math.round(2 * V.h / BAKE_RECT_SPACING)));
		// Authored per-fixture intensity (F_..._I{value}); null falls back to
		// BAKE_DEFAULTS.intensity in the bake driver.
		var intensity = _parseNameSuffix(fixture.name, "I");
		panels.push({ pos: pos, aim: aim, U: U, V: V, nu: nu, nv: nv, intensity: intensity });
	}

	// Over budget: shrink the densest grid one sample at a time, so every panel
	// keeps a full symmetric grid — just coarser. Only when there are more panels
	// than the budget itself are panels dropped, loudly.
	function _totalSamples() {
		var t = 0;
		for (var p = 0; p < panels.length; p++) t += panels[p].nu * panels[p].nv;
		return t;
	}
	while (_totalSamples() > BAKE_MAX_LIGHTS) {
		var big = panels[0];
		for (var q = 1; q < panels.length; q++) {
			if (panels[q].nu * panels[q].nv > big.nu * big.nv) big = panels[q];
		}
		if (big.nu * big.nv <= 1) {
			console.warn("Lighting: " + panels.length + " F_ panels exceed the bake light budget ("
				+ BAKE_MAX_LIGHTS + ") — panels beyond the budget are dropped");
			panels.length = BAKE_MAX_LIGHTS;
			break;
		}
		if (big.nu >= big.nv) big.nu--; else big.nv--;
	}

	// Pass 2: emit each panel's stratified sample grid.
	for (var k = 0; k < panels.length && count < BAKE_MAX_LIGHTS; k++) {
		var pn = panels[k];
		var rectScale = 1.0 / (pn.nu * pn.nv);   // total energy matches a single panel light
		for (var iu = 0; iu < pn.nu; iu++) {
			for (var iv = 0; iv < pn.nv; iv++) {
				// Cell-center offsets in meters from the panel center, along the
				// oriented edges (full 3D, so a tilted panel's samples follow its plane).
				var du = ((iu + 0.5) / pn.nu - 0.5) * 2 * pn.U.h;
				var dv = ((iv + 0.5) / pn.nv - 0.5) * 2 * pn.V.h;
				// 0.2 m off the panel ALONG THE AIM: identical to the old world -Y drop
				// for the usual down-facing panel, but a wall-mounted panel's samples now
				// sit in front of its face instead of slid down it (where its own mesh
				// shadow-clipped them).
				var sx = pn.pos.x + pn.aim.x * 0.2 + pn.U.d.x * du + pn.V.d.x * dv;
				var sy = pn.pos.y + pn.aim.y * 0.2 + pn.U.d.y * du + pn.V.d.y * dv;
				var sz = pn.pos.z + pn.aim.z * 0.2 + pn.U.d.z * du + pn.V.d.z * dv;
				lights.push({ pos: new BABYLON.Vector3(sx, sy, sz), dir: pn.aim.clone(), scale: rectScale,
					cosOuter: BAKE_RECT_COS_OUTER, cosInner: BAKE_RECT_COS_INNER,
					intensity: (typeof pn.intensity === 'number') ? pn.intensity : undefined });
				count++;
			}
		}
	}

	return { lights: lights, count: count };
}

// Parse an authored _<letter><number> suffix (e.g. _I10, _R6) from a name.
// Anchored: the numeric token must be followed by _ or end-of-string, so it is
// never matched inside an unrelated word. Returns the number (0 is valid), or
// null when the suffix is absent.
function _parseNameSuffix(name, letter) {
	if (!name) return null;
	var m = name.match(new RegExp("_" + letter + "(\\d+(?:\\.\\d+)?)(?=_|$)"));
	return m ? parseFloat(m[1]) : null;
}

// Cone source from glTF SpotLights. With nameFilter (e.g. /^splash_\d+/) it
// selects only the explicitly-authored splash spots; without it, any spot (the
// template's marker). Cone origin = spot world position, axis = spot world
// direction — both resolved by Babylon's glTF loader, so no manual handedness
// math. Static, so the visibility volume bakes once at load.
function _collectConesFromSpotLights(scene, nameFilter) {
	var lights = [];   // per-cone { pos, dir } for the shadow bake
	var count = 0;

	var spots = scene.lights.filter(function (l) {
		// Match on the parent NODE name (the Blender object) — the single source
		// of truth — not l.name (the KHR light DATA-BLOCK name), which authors
		// rarely rename in lockstep. Falls back to l.name when there's no parent.
		var authoredName = (l.parent && l.parent.name) ? l.parent.name : l.name;
		return l.getClassName && l.getClassName() === "SpotLight"
			&& (!nameFilter || nameFilter.test(authoredName));
	});
	for (var i = 0; i < spots.length && count < BAKE_MAX_LIGHTS; i++) {
		var spot = spots[i];
		// Marker lights are parented to their glTF node; refresh that matrix
		// then resolve world-space pos/dir (computeTransformedInformation fills
		// transformedPosition/Direction; locals are the unparented fallback).
		if (spot.parent && spot.parent.computeWorldMatrix) spot.parent.computeWorldMatrix(true);
		spot.computeTransformedInformation();
		var pos = spot.transformedPosition || spot.position;
		var dir = (spot.transformedDirection || spot.direction).clone();
		if (dir.length() < 0.01) continue;
		dir.normalize();

		// Cone aperture authored in the GLB: Babylon's glTF loader stores the
		// KHR_lights_punctual outerConeAngle/innerConeAngle as SpotLight.angle /
		// .innerAngle (FULL cone angles, radians). Our cone math compares against
		// the cosine of the half-angle (dot of fragment dir vs axis), so halve.
		// innerAngle is often 0 (exporters omit it) -> leave cosInner null so the
		// bake falls back to BAKE_DEFAULTS.innerDeg.
		var cosOuter = (typeof spot.angle === 'number' && spot.angle > 0)
			? Math.cos(spot.angle * 0.5) : null;
		var cosInner = (typeof spot.innerAngle === 'number' && spot.innerAngle > 0)
			? Math.cos(spot.innerAngle * 0.5) : null;

		// Per-light suffixes are authored on the Blender OBJECT, which the glTF
		// loader turns into this spot's parent NODE (e.g. "splash_0_I2_R0"). That
		// node name is the SINGLE SOURCE OF TRUTH. The KHR light data-block name
		// (spot.name, e.g. "splash_0") is exporter plumbing the user rarely edits,
		// so it is ignored for authoring — falling back to it only when the light
		// has no parent node at all.
		//   _I<value> -> per-light intensity (e.g. _I10). Absent -> null, so the
		//                bake falls back to BAKE_DEFAULTS.intensity.
		//   _R<value> -> per-light reach (splash distance falloff radius, meters).
		//                Absent -> null, so the bake falls back to BAKE_DEFAULTS.maxDist.
		//                Ignored for suns (a sun has no distance falloff by definition).
		// The sun_/splash_ PREFIX chooses the light model: sun = parallel rays along the
		// aim, no cone, no falloff, orthographic shadow; splash = divergent cone + reach.
		var nodeName = (spot.parent && spot.parent.name) ? spot.parent.name : spot.name;
		var intensity = _parseNameSuffix(nodeName, "I");
		var reach = _parseNameSuffix(nodeName, "R");
		var isSun = /^sun_\d+/.test(nodeName);

		// If a suffix was mistakenly authored on the ignored light name and it
		// disagrees with the node, warn — the object name is what counts.
		if (spot.parent && spot.name && spot.name !== nodeName) {
			var lightI = _parseNameSuffix(spot.name, "I");
			var lightR = _parseNameSuffix(spot.name, "R");
			if ((lightI !== null && lightI !== intensity) || (lightR !== null && lightR !== reach)) {
				console.warn("Lighting: suffix on light name '" + spot.name
					+ "' ignored — author _I/_R on the object name ('" + nodeName + "').");
			}
		}

		lights.push({ pos: pos.clone(), dir: dir.clone(), cosOuter: cosOuter, cosInner: cosInner, intensity: intensity, reach: reach, sun: isSun });
		count++;
	}

	return { lights: lights, count: count };
}

// =====================================================================
// Startup lightmap bake (Lightmap V3) — EXPERIMENTAL. Enable with ?bake=1.
// Bakes the contribution of every spot light into a per-mesh UV2 lightmap
// at load time, then displays it. Spot sources in priority order: splash_N
// spots → F_ fixtures → template marker spot, evaluated with analytic cone
// math but baked into texels instead of per-fragment — which is what lets us
// fold in shadows + many lights for ~zero per-frame cost.
//
// Technique: a bake ShaderMaterial whose VERTEX shader writes UV2 as clip
// position (uv2*2-1), so each mesh rasterizes into its own 0..1 lightmap;
// the FRAGMENT shader evaluates the spots at the interpolated world pos and
// writes irradiance to a half-float RTT (float = no banding when many
// lights accumulate). Per-mesh UV2 → one RTT per mesh → the mesh's shared
// GLB material is CLONED so each can carry its own map.
//
// PHASE 3 (this): per-light shadows folded into the bake. The single-pass
// "loop all spots" shader is replaced by ONE render pass per light into a
// ping-pong pair of half-float RTTs: each pass reads the previous accumulation,
// adds this light's cone contribution MULTIPLIED by a shadow term sampled from
// that light's depth map, and writes the sum. Hemispheric ambient is folded
// into the first pass. B toggles the baked view on/off.
//
// Shadows use our own depth map per light (linear distance from the light,
// stored in meters) rendered with a custom depth ShaderMaterial — no dependence
// on Babylon's internal shadow-map encoding. The light view-projection used to
// render each depth map is the SAME matrix sampled in the bake, so the convention
// is self-consistent regardless of handedness / NDC depth range.
// =====================================================================
var _ovgal_bake = null;

// Splash shadow frustum FLOOR. Each splash depth map is sized to its own authored
// outer cone (fov = 2*outer + margin, see _buildShadowMaps), so a cone wider than
// this grows the frustum to match; narrower cones just use this floor. Sun/splash
// texels past the frustum fall back to the voxel-grid march in the bake shader
// (sampleShadow -> voxelShadow); the depth-map FOV is sized from the authored
// cone so the lit ring stays inside the map rather than on the coarse fallback.
var BAKE_SHADOW_FOV = 110 * Math.PI / 180;
// Extra FOV past 2*outer so the 3x3 PCF taps at the cone edge stay inside the map
// (same reasoning as BAKE_RECT_FACE_FOV's 120 for a 109.5 requirement), and a hard
// cap where perspective texels degenerate near 180 (voxelShadow covers wider).
var BAKE_SHADOW_FOV_MARGIN = 10 * Math.PI / 180;
var BAKE_SHADOW_FOV_CAP = 150 * Math.PI / 180;

// Rect sub-lights instead get FULL-coverage shadowing: up to 6 depth maps per
// sub-light, one per world axis ("cube faces"), and one gated bake pass per map
// so every texel is depth-tested against exactly one face — never the voxel
// march. The voxel fallback at ~12 cm quantization was the source of both the
// wall/ceiling staircase (floor() parity made it differ on 2 of 4 edges) and
// the dark corner bands (wall-hugging rays false-hitting the adjacent wall's
// voxel layer). A cube-face region spans up to 54.74 deg off its axis (the
// corner direction), so the face FOV must exceed 109.5 deg for the 3x3 PCF taps
// at the region edge to stay inside the map.
var BAKE_RECT_FACE_FOV = 120 * Math.PI / 180;
var BAKE_RECT_FACE_AXES = [
	[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]
];   // index = face id, must match the dominant-axis pick in the bake shader
var BAKE_SHADOW_NEAR = 0.2;
var BAKE_SHADOW_FAR = 50.0;

// Ambient occlusion (voxel ray-march). The room is voxelized into a coarse solid
// occupancy grid; per surface texel we trace short rays over the hemisphere and
// darken where nearby geometry blocks them. Unlike external depth maps, this sees
// interior objects (the bench, the backs of frames), so it produces real contact
// shadows — corners, skirting, and a pool under the bench — not flat fill.
var BAKE_AO_GRID = 96;    // voxels along the room's longest axis (cubic voxels)
var BAKE_AO_BUF = 256;    // per-mesh AO buffer resolution (AO is low-frequency)
var BAKE_AO_DIRS = 24;    // hemisphere sample rays (sphere dirs, back hemisphere culled)
var BAKE_AO_STEPS = 24;   // max march steps per ray (capped by radius)
// Indirect light: one bounce by default (?gi=N for N bounces, max 3; ?gi=0 turns it
// off): a sparse probe grid. Each probe captures
// the baked room in a small cube map, projected to L1 spherical harmonics; texels
// then gather the 8 surrounding probes, voxel-tested for visibility.
var GI_MODE = (function () {
	var m = /[?&]gi=(\d)\b/.exec(location.search);
	return m ? Math.min(3, +m[1]) : 1;
})();
var GI_DEBUG = /[?&]gidebug=1\b/.test(location.search);   // show the indirect term alone
var GI_SPACING = 1.25;        // probe lattice spacing (m); grown x1.15 until under the cap
var GI_SPACING_TOUCH = 1.75;
var GI_MAX_PROBES = 768;      // active probes (adjacent to geometry)
var GI_MAX_PROBES_TOUCH = 384;
var GI_CUBE = 16;             // capture cube face size (px)
var GI_ATLAS_COLS = 64;       // probes per row in the position / SH atlases
var GI_STRENGTH = 1.0;        // multiplier on the gathered bounce
var GI_BVH_MAX_VISITS = 1024; // node visits per ray (worst template measured: ~400); past it the ray counts as clear
var BAKE_PUSH_OUT = "0.1";  // m: how far behind a neighbouring surface a seam texel may sit and still be moved out
var GI_BVH_TEX_W = 1024;      // row width of the BVH node / triangle textures
var GI_TILE = 128;            // GI apply tile (texels): ~40 ms worst measured on an integrated GPU
var GI_DOWNSCALE = 2;         // indirect light is traced at 1/N lightmap resolution, then upsampled (probes are metres apart)
var GI_MIN_SIZE = 128;        // ...but never below this size
var GI_FRAME_MS = 60;         // GPU work per frame during GI apply before yielding a paint
var GI_MIN_AREA = 1.0;        // m²: lightmaps smaller than this are skipped by probe capture
var BAKE_AO_SS = 6;       // supersample: re-march the ray set rotated by N stratified angles, averaged
var _bakeAoDirsCache = null;

// Evenly distributed unit directions (Fibonacci sphere). Built lazily — BABYLON
// isn't guaranteed loaded at module-parse time, so we keep plain {x,y,z} objects.
function _bakeAODirs() {
	if (_bakeAoDirsCache) return _bakeAoDirsCache;
	var dirs = [];
	var n = BAKE_AO_DIRS;
	var ga = Math.PI * (3 - Math.sqrt(5));   // golden angle
	for (var i = 0; i < n; i++) {
		var y = 1 - (i + 0.5) / n * 2;       // 1 .. -1
		var r = Math.sqrt(Math.max(0, 1 - y * y));
		var phi = i * ga;
		dirs.push({ x: Math.cos(phi) * r, y: y, z: Math.sin(phi) * r });
	}
	_bakeAoDirsCache = dirs;
	return dirs;
}

function _refreshBakeAngles() {
	var b = _ovgal_bake;
	b.cosInner = Math.cos(b.innerDeg * Math.PI / 180);
	b.cosOuter = Math.cos(b.outerDeg * Math.PI / 180);
}

// Define the bake ShaderMaterial once. Vertex remaps UV2 -> clip space so the
// mesh draws into its lightmap; fragment evaluates ONE light (cone * shadow) and
// adds it to the previous accumulation read back from prevTex (ping-pong).
function _ensureBakeMaterial(scene) {
	if (_ovgal_bake.material) return;

	BABYLON.Effect.ShadersStore["ovgalBakeVertexShader"] =
		"precision highp float;\n" +
		"attribute vec3 position;\n" +
		"attribute vec3 normal;\n" +
		"attribute vec2 uv2;\n" +
		"uniform mat4 world;\n" +
		"varying vec3 vPositionW;\n" +
		"varying vec3 vNormalW;\n" +
		"varying vec2 vUV2;\n" +
		"void main(void){\n" +
		"  vec4 wp = world * vec4(position, 1.0);\n" +
		"  vPositionW = wp.xyz;\n" +
		"  vNormalW = normalize((world * vec4(normal, 0.0)).xyz);\n" +
		"  vUV2 = uv2;\n" +                     // sample the previous accumulation at the same texel
		"  vec2 clip = uv2 * 2.0 - 1.0;\n" +    // 0..1 lightmap UV -> NDC; flip Y here if the bake reads upside down
		"  gl_Position = vec4(clip, 0.0, 1.0);\n" +
		"}\n";

	// The voxel grid is read with an explicit LOD. An implicit-gradient texture2D inside
	// the march's branch lets the D3D compiler (Chrome on Windows) flatten the branch
	// and run the 192-step loop for every shadowed texel even though none take it
	// (~8x mesh-pass cost). The grid has no mips, so LOD 0 reads the same value.
	// Babylon rewrites texture2DLodEXT to textureLod on WebGL2; WebGL1 needs the
	// extension, and without it falls back to the old implicit fetch.
	var eng = scene.getEngine();
	var lodOK = eng.webGLVersion > 1 || !!eng.getCaps().textureLOD;
	var lodHeader = (lodOK && eng.webGLVersion < 2) ? "#extension GL_EXT_shader_texture_lod : enable\n" : "";
	var gridFetch = lodOK ? "texture2DLodEXT(aoGrid, gUV, 0.0)" : "texture2D(aoGrid, gUV)";

	BABYLON.Effect.ShadersStore["ovgalBakeFragmentShader"] =
		lodHeader +
		"precision highp float;\n" +
		"varying vec3 vPositionW;\n" +
		"varying vec3 vNormalW;\n" +
		"varying vec2 vUV2;\n" +
		"uniform vec4 bakeGlobals;\n" +    // x=sun flag (>0.5 = directional sun), y=unused, z=intensity, w=reach (splash maxDist; <=0 = no falloff)
		"uniform vec4 bakeColor;\n" +      // rgb=light color
		"uniform vec4 bakeAmbient;\n" +    // x=hemi intensity up, y=hemi intensity down (white, ground=black)
		"uniform vec4 bakeLight;\n" +      // xyz=this light world pos, w=cosInner (per-light)
		"uniform vec4 bakeAxis0;\n" +      // xyz=this light aim dir, w=cosOuter (per-light, from GLB)
		"uniform vec4 shadowParams;\n" +   // x=darkness, y=bias(m), z=isFirstPass, w=texelSize
		"uniform mat4 lightMatrix;\n" +    // this light view-projection (for the shadow UV)
		"uniform vec4 aoParams;\n" +       // x = AO strength (0=off, 1=full), y = voxel size (m), z = 1 when the occupancy grid is bound
		"uniform vec4 faceParams;\n" +     // x = cube-face id this pass covers (-1 = ungated), y = shadow-texel world size per meter of distance
		"uniform vec3 gridMin;\n" +        // occupancy grid corner (shared with the AO pass)
		"uniform vec4 gridN;\n" +          // xyz = voxel counts per axis
		"uniform vec4 gridTile;\n" +       // x=tilesX, y=tilesY, z=texW, w=texH
		"uniform sampler2D prevTex;\n" +   // previous accumulation (ping-pong)
		"uniform sampler2D shadowSampler;\n" + // this light's depth map (linear meters in .r)
		"uniform sampler2D aoSampler;\n" + // this mesh's baked AO (.r = AO, .g = 1)
		"uniform sampler2D aoGrid;\n" +    // room occupancy atlas (voxel-march fallback)
		"float sampleGrid(vec3 P){\n" +
		"  vec3 vc = floor((P - gridMin) / aoParams.y);\n" +
		"  if (vc.x < 0.0 || vc.y < 0.0 || vc.z < 0.0 ||\n" +
		"      vc.x >= gridN.x || vc.y >= gridN.y || vc.z >= gridN.z) return 0.0;\n" +
		"  float tx = mod(vc.z, gridTile.x);\n" +
		"  float ty = floor(vc.z / gridTile.x);\n" +
		"  float px = tx * gridN.x + vc.x + 0.5;\n" +
		"  float py = ty * gridN.y + vc.y + 0.5;\n" +
		"  vec2 gUV = vec2(px / gridTile.z, py / gridTile.w);\n" +
		"  return " + gridFetch + ".r;\n" +
		"}\n" +
		// Coverage fallback for texels outside a light's depth-map frustum, which used
		// to return "fully lit" (light leaked through walls into neighbouring rooms).
		// Only sun/splash lights can land here now — rect sub-lights carry full
		// cube-face map coverage, so they never take this ~voxel-quantized path.
		// Out-of-frustum texels march the room's voxel occupancy grid toward the
		// light instead: coarse, but a wall always blocks. Start lifted off the
		// surface's own voxel layer; stop 2 voxels short of the light so the emitting
		// panel's voxels (the light sits 0.2 m from them) never self-occlude.
		// Corner de-hug: rays from texels near a wall/wall or wall/ceiling junction run
		// parallel to the adjacent surface inside its own voxel layer and false-hit it
		// for meters (staircase bands along corners). A 6-tap occupancy gradient at the
		// texel gives a per-axis "escape" offset (1.5 voxels per hugged surface, not
		// normalized — a corner needs full clearance on every axis). The offset tapers
		// to zero at the light so the far end never drifts into the fixture housing;
		// that matches the geometry, since a hugged surface is closest at the texel
		// and the straight ray gains clearance toward the light.
		"float voxelShadow(vec3 P, vec3 N){\n" +
		"  if (aoParams.z < 0.5) return 1.0;\n" +
		"  vec3 L = bakeLight.xyz - P;\n" +
		"  float dist = length(L);\n" +
		"  vec3 d = L / max(dist, 1e-4);\n" +
		"  float vs = aoParams.y;\n" +
		"  vec2 e = vec2(vs, 0.0);\n" +
		"  vec3 esc = vec3(\n" +
		"    sampleGrid(P - e.xyy) - sampleGrid(P + e.xyy),\n" +
		"    sampleGrid(P - e.yxy) - sampleGrid(P + e.yxy),\n" +
		"    sampleGrid(P - e.yyx) - sampleGrid(P + e.yyx));\n" +
		"  esc -= d * dot(esc, d);\n" +
		"  vec3 off = esc * (vs * 1.5);\n" +
		"  vec3 P0 = P + N * vs * 1.5;\n" +
		"  float end = dist - 2.0 * vs;\n" +
		"  for (int s = 1; s <= 192; s++){\n" +   // 192 * voxel >= grid diagonal
		"    float t = vs * float(s);\n" +
		"    if (t > end) break;\n" +
		"    if (sampleGrid(P0 + d * t + off * (1.0 - t / end)) > 0.5) return shadowParams.x;\n" +
		"  }\n" +
		"  return 1.0;\n" +
		"}\n" +
		// Normal-offset (rect faces only, faceParams.y > 0): lift the receiver off its
		// surface by ~1-3 shadow texels' world size before projecting. At a concave
		// corner the adjacent wall is edge-on to the light, so its stored depths share
		// the receiver's shadow-map texel with a huge gradient no depth bias covers —
		// the classic grazing-blocker seam. Shifting the receiver along its own normal
		// moves its projected UV off that wall's silhouette band instead.
		"float sampleShadow(vec3 P, vec3 N, float ndl){\n" +
		"  float nOff = faceParams.y * length(P - bakeLight.xyz) * (1.0 + 2.0 * (1.0 - ndl));\n" +
		"  nOff = min(nOff, 0.02);\n" +   // cap: a picture frame stands only ~3 cm proud, so an offset larger than that shoves the receiver in front of the frame's lower rail and erases the contact shadow below it. 2 cm still clears corner acne.
		"  vec3 Ps = P + N * nOff;\n" +
		"  vec4 sc = lightMatrix * vec4(Ps, 1.0);\n" +
		"  if (sc.w <= 0.0) return voxelShadow(P, N);\n" +
		"  vec2 uv = (sc.xy / sc.w) * 0.5 + 0.5;\n" +
		"  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return voxelShadow(P, N);\n" +
		"  float cur = length(Ps - bakeLight.xyz);\n" +
		// Slope-scaled bias: a surface the light grazes (small ndl) has steep depth
		// gradients across a depth texel, so a constant bias can't prevent self-acne.
		// Scale the bias up toward grazing angles. Head-on (ndl=1) -> base bias.
		"  float bias = shadowParams.y * (1.0 + 6.0 * (1.0 - clamp(ndl, 0.0, 1.0)));\n" +
		"  float t = shadowParams.w;\n" +
		"  float sh = 0.0;\n" +
		"  for (int dx = -1; dx <= 1; dx++){\n" +
		"    for (int dy = -1; dy <= 1; dy++){\n" +
		"      float stored = texture2D(shadowSampler, uv + vec2(float(dx), float(dy)) * t).r;\n" +
		"      sh += (cur - bias > stored) ? 0.0 : 1.0;\n" +
		"    }\n" +
		"  }\n" +
		"  sh /= 9.0;\n" +
		"  return mix(shadowParams.x, 1.0, sh);\n" +   // occluded -> darkness, lit -> 1
		"}\n" +
		"void main(void){\n" +
		"  vec3 N = normalize(vNormalW);\n" +
		// Vector light->fragment from the light's finite position: always needed for the
		// shadow depth compare, and for a splash's divergent direction + distance falloff.
		"  vec3 L = vPositionW - bakeLight.xyz;\n" +
		"  float dist = length(L);\n" +
		"  vec3 dirPoint = L / max(dist, 1e-4);\n" +
		// sun (bakeGlobals.x > 0.5): parallel rays along the authored aim direction, no
		// cone, no distance falloff — the 5 shafts stay parallel and equally bright, and
		// the openings come purely from the roof shadow. splash: rays fan out from the
		// point with an angular cone + reach falloff.
		"  bool isSun = bakeGlobals.x > 0.5;\n" +
		"  vec3 dir = isSun ? bakeAxis0.xyz : dirPoint;\n" +
		"  float cone = isSun ? 1.0 : smoothstep(bakeAxis0.w, bakeLight.w, dot(dirPoint, bakeAxis0.xyz));\n" +
		"  float radial = isSun ? 1.0 : ((bakeGlobals.w <= 0.0) ? 1.0 : 1.0 - smoothstep(0.0, bakeGlobals.w, dist));\n" +
		"  float ndl = max(dot(N, -dir), 0.0);\n" +
		// Cube-face gate: a rect sub-light runs one pass per face map, and each texel
		// must be lit by exactly one of them — the one whose axis dominates its
		// light->texel direction. The >= tie-breaks are deterministic (same result
		// every pass), so the partition is exact: no double-lit, no gap, no seam.
		"  float gate = 1.0;\n" +
		"  if (faceParams.x > -0.5){\n" +
		"    vec3 aD = abs(dirPoint);\n" +
		"    float f = (aD.x >= aD.y && aD.x >= aD.z) ? (dirPoint.x >= 0.0 ? 0.0 : 1.0)\n" +
		"            : (aD.y >= aD.z) ? (dirPoint.y >= 0.0 ? 2.0 : 3.0)\n" +
		"            : (dirPoint.z >= 0.0 ? 4.0 : 5.0);\n" +
		"    if (abs(f - faceParams.x) > 0.1) gate = 0.0;\n" +
		"  }\n" +
		// Skip the shadow work (9 depth taps or a voxel march) where this light
		// contributes nothing anyway — most texels of most passes with a wide cone.
		"  float occ = 1.0;\n" +
		"  if (gate * cone * radial * ndl > 1e-5) occ = sampleShadow(vPositionW, N, ndl);\n" +
		"  vec3 lit = vec3(gate * cone * radial * ndl) * bakeColor.rgb * bakeGlobals.z * occ;\n" +
		"  vec3 prev;\n" +
		"  if (shadowParams.z > 0.5){\n" +
		"    // first pass: no previous buffer; seed with the baked-in hemi ambient,\n" +
		"    // darkened by baked AO (geometry boxing the point in -> less ambient).\n" +
		"    float hemi = (N.y * 0.5 + 0.5) * bakeAmbient.x\n" +
		"               + (-N.y * 0.5 + 0.5) * bakeAmbient.y;\n" +
		"    vec2 ao2 = texture2D(aoSampler, vUV2).rg;\n" +
		"    float ao = ao2.y > 0.0 ? clamp(ao2.x / ao2.y, 0.0, 1.0) : 1.0;\n" +
		"    float aoF = mix(1.0, ao, aoParams.x);\n" +
		"    prev = vec3(hemi * aoF);\n" +
		"  } else {\n" +
		"    prev = texture2D(prevTex, vUV2).rgb;\n" +
		"  }\n" +
		"  gl_FragColor = vec4(prev + lit, 1.0);\n" +
		"}\n";

	var mat = new BABYLON.ShaderMaterial("ovgalBake", scene,
		{ vertex: "ovgalBake", fragment: "ovgalBake" },
		{
			attributes: ["position", "normal", "uv2"],
			uniforms: ["world", "bakeGlobals", "bakeColor", "bakeAmbient", "bakeLight",
				"bakeAxis0", "shadowParams", "lightMatrix", "aoParams", "faceParams",
				"gridMin", "gridN", "gridTile"],
			samplers: ["prevTex", "shadowSampler", "aoSampler", "aoGrid"]
		});
	// Texture-space winding is arbitrary, so never cull or we drop texels.
	mat.backFaceCulling = false;
	_ovgal_bake.material = mat;
}

// PHASE 5 display shader — shows the baked room through the real camera, NOT a
// debug emissive view: surface albedo (UV1) multiplied by the baked lightmap
// (UV2). Deliberately avoids the BJS_ NodeMaterials — we only READ their albedo
// texture, never rewire the graph. Cloned per mesh so each carries its own
// albedo + lightmap. Falls back to lightmap-only (hasAlbedo=0) when a mesh has
// no recognizable base-color texture.
function _ensureDisplayMaterial(scene) {
	if (_ovgal_bake.displayMat) return;

	BABYLON.Effect.ShadersStore["ovgalDisplayVertexShader"] =
		"precision highp float;\n" +
		"attribute vec3 position;\n" +
		"attribute vec2 uv;\n" +
		"attribute vec2 uv2;\n" +
		"uniform mat4 worldViewProjection;\n" +
		"uniform vec4 uvScaleOffset;\n" +  // xy = albedo uScale/vScale, zw = uOffset/vOffset (KHR_texture_transform)
		"varying vec2 vUV;\n" +
		"varying vec2 vUV2;\n" +
		"void main(void){\n" +
		"  vUV = uv * uvScaleOffset.xy + uvScaleOffset.zw;\n" +  // apply the texture's tiling scale + offset
		"  vUV2 = uv2;\n" +
		"  gl_Position = worldViewProjection * vec4(position, 1.0);\n" +
		"}\n";

	BABYLON.Effect.ShadersStore["ovgalDisplayFragmentShader"] =
		"precision highp float;\n" +
		"varying vec2 vUV;\n" +
		"varying vec2 vUV2;\n" +
		"uniform sampler2D albedoSampler;\n" +
		"uniform sampler2D lightSampler;\n" +
		"uniform float hasAlbedo;\n" +    // 1 = multiply by albedo texture, 0 = use albedoColor
		"uniform vec3 albedoColor;\n" +   // flat base-color fallback (gamma space); white when none
		"uniform vec2 lmTexel;\n" +       // 1/lightmapSize — one texel step in UV2
		// Coverage-weighted bilinear: the lightmap (NEAREST) stores alpha=1 on baked
		// texels, 0 on the uncovered border past each UV island. Manually blend the 4
		// surrounding texels weighting by coverage so uncovered (black) texels never
		// darken the lit edge — this dilates across the seam while staying smooth.
		"vec3 sampleLightmap(vec2 uv){\n" +
		"  vec2 t = lmTexel;\n" +
		"  vec2 p = uv / t - 0.5;\n" +
		"  vec2 base = (floor(p) + 0.5) * t;\n" +
		"  vec2 f = fract(p);\n" +
		"  vec4 c00 = texture2D(lightSampler, base);\n" +
		"  vec4 c10 = texture2D(lightSampler, base + vec2(t.x, 0.0));\n" +
		"  vec4 c01 = texture2D(lightSampler, base + vec2(0.0, t.y));\n" +
		"  vec4 c11 = texture2D(lightSampler, base + t);\n" +
		"  float w00 = (1.0 - f.x) * (1.0 - f.y) * c00.a;\n" +
		"  float w10 = f.x * (1.0 - f.y) * c10.a;\n" +
		"  float w01 = (1.0 - f.x) * f.y * c01.a;\n" +
		"  float w11 = f.x * f.y * c11.a;\n" +
		"  float wsum = w00 + w10 + w01 + w11;\n" +
		"  if (wsum > 1e-4){\n" +
		"    return (c00.rgb*w00 + c10.rgb*w10 + c01.rgb*w01 + c11.rgb*w11) / wsum;\n" +
		"  }\n" +
		// Deep hole (all 4 neighbors uncovered): widen to a ring search for the nearest
		// covered texel. Rare — only fires for fragments well off any UV island.
		"  for (int r = 1; r <= 4; r++){\n" +
		"    for (int dx = -1; dx <= 1; dx++){\n" +
		"      for (int dy = -1; dy <= 1; dy++){\n" +
		"        vec4 n = texture2D(lightSampler, uv + vec2(float(dx*r), float(dy*r)) * t);\n" +
		"        if (n.a > 0.5) return n.rgb;\n" +
		"      }\n" +
		"    }\n" +
		"  }\n" +
		"  return vec3(0.0);\n" +
		"}\n" +
		"void main(void){\n" +
		"  vec3 lm = sampleLightmap(vUV2);\n" +
		"  vec3 alb = hasAlbedo > 0.5 ? texture2D(albedoSampler, vUV).rgb : albedoColor;\n" +
		// Dither by +-half an 8-bit level: soft dark gradients band on screen otherwise.
		"  float dn = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))) - 0.5;\n" +
		"  gl_FragColor = vec4(alb * lm + dn / 255.0, 1.0);\n" +
		"}\n";

	// Template only — every mesh clones this and binds its own samplers.
	_ovgal_bake.displayMat = new BABYLON.ShaderMaterial("ovgalDisplay", scene,
		{ vertex: "ovgalDisplay", fragment: "ovgalDisplay" },
		{
			attributes: ["position", "uv", "uv2"],
			uniforms: ["worldViewProjection", "uvScaleOffset", "hasAlbedo", "albedoColor", "lmTexel"],
			samplers: ["albedoSampler", "lightSampler"]
		});
}

// LIVE MATERIALS (OIP-0018). A BJS_ node material whose name ends in "_live" keeps
// its own graph (roughness, reflection, normal maps) instead of being replaced by
// the display shader. The mesh is still baked; a per-mesh clone of its material
// gets the lightmap on the texture block named LIVE_LM_BLOCK, which the author
// samples with UV2. Flat live floors also get a planar mirror for their
// reflection (setupLiveReflections).
// No live material in a room = none of this runs.
var LIVE_LM_BLOCK = "ovgal_lightmap";

function _isLiveMaterial(mat) {
	return !!mat && typeof mat.getClassName === "function" && mat.getClassName() === "NodeMaterial"
		&& /^r?BJS_.*_live$/.test(mat.name || "");
}

// The display shader fills uncovered lightmap texels at UV island edges while
// sampling (sampleLightmap). A live material samples the lightmap directly, so the
// same fill is done once into a copy: covered texels pass through, uncovered ones
// take the nearest covered texel within 4. The copy is then safe to filter bilinearly.
function _ensureLmDilateShader() {
	if (BABYLON.Effect.ShadersStore["ovgalLmDilateFragmentShader"]) return;
	BABYLON.Effect.ShadersStore["ovgalLmDilateFragmentShader"] =
		"precision highp float;\n" +
		"varying vec2 vUV;\n" +
		"uniform sampler2D lightSampler;\n" +
		"uniform vec2 lmTexel;\n" +
		"void main(void){\n" +
		"  vec4 c = texture2D(lightSampler, vUV);\n" +
		"  if (c.a > 0.5){ gl_FragColor = vec4(c.rgb, 1.0); return; }\n" +
		"  for (int r = 1; r <= 4; r++){\n" +
		"    for (int dx = -1; dx <= 1; dx++){\n" +
		"      for (int dy = -1; dy <= 1; dy++){\n" +
		"        vec4 n = texture2D(lightSampler, vUV + vec2(float(dx*r), float(dy*r)) * lmTexel);\n" +
		"        if (n.a > 0.5){ gl_FragColor = vec4(n.rgb, 1.0); return; }\n" +
		"      }\n" +
		"    }\n" +
		"  }\n" +
		"  gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);\n" +
		"}\n";
}

// Seam-filled copy of one lightmap, for its live meshes. Renders once; _commitBakeView points it
// at the final bake buffer and re-arms it after every bake.
function _makeLiveLightmap(scene, name, size, source) {
	_ensureLmDilateShader();
	var t = new BABYLON.ProceduralTexture("liveLM_" + name, size, "ovgalLmDilate", scene,
		null, false, false, BABYLON.Constants.TEXTURETYPE_HALF_FLOAT);
	t.refreshRate = 0;
	t.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
	t.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
	t.updateSamplingMode(scene.getEngine().getCaps().textureHalfFloatLinearFiltering
		? BABYLON.Texture.BILINEAR_SAMPLINGMODE : BABYLON.Texture.NEAREST_SAMPLINGMODE);
	t.setVector2("lmTexel", new BABYLON.Vector2(1.0 / size, 1.0 / size));
	t.setTexture("lightSampler", source);
	return t;
}

// Per-mesh clone of the live material with the lightmap bound. A material without
// the ovgal_lightmap texture block still renders with its own graph, unlit by the bake.
function _makeLiveMaterial(mesh, orig, lightmap) {
	var b = _ovgal_bake;
	// Not orig.clone(): it re-parses with an empty rootUrl, so relative texture
	// paths resolve against the page instead of the materials folder.
	var rootUrl = (typeof materials_folder !== "undefined") ? materials_folder + "/" : "";
	var mat = BABYLON.NodeMaterial.Parse(orig.serialize(), mesh.getScene(), rootUrl);
	mat.name = mat.id = "bakeLive_" + mesh.name;
	mat.ovgalMirrorBlur = _mirrorBlur(orig);
	// The source is usually already frozen (freezeGalleryMaterials runs while the
	// bake is in flight) and the copy inherits it, so its shader would never pick up
	// the mirror bound later.
	mat.unfreeze();
	var block = mat.getBlockByName(LIVE_LM_BLOCK);
	if (block && block.getClassName() === "TextureBlock") {
		block.texture = lightmap;
		mat.markAsDirty(BABYLON.Material.TextureDirtyFlag);
	} else {
		if (!b.liveWarned) b.liveWarned = {};
		if (!b.liveWarned[orig.name]) {
			b.liveWarned[orig.name] = true;
			console.warn("Live material '" + orig.name.replace(/^r/, "") + "' has no '" + LIVE_LM_BLOCK
				+ "' texture block — it renders without its baked light");
		}
	}
	return mat;
}

// Best-effort base-color texture from a mesh's original material, without
// touching the NodeMaterial graph. StandardMaterial/PBR expose diffuse/albedo
// directly. NodeMaterials (BJS_*) are read via getTextureBlocks() — NOT
// getActiveTextures(), which stays empty until the material's first render and
// so misses the albedo during the startup bake. We pick the block whose name,
// or whose texture URL, reads like a base color (skipping bump/normal maps).
var _ALBEDO_RE = /albedo|color|basecolor|diffuse/i;
function _findAlbedoTexture(material) {
	if (!material) return null;
	if (material.diffuseTexture) return material.diffuseTexture;
	if (material.albedoTexture) return material.albedoTexture;

	var blocks = material.attachedBlocks || (typeof material.getTextureBlocks === "function" ? material.getTextureBlocks() : null);
	if (blocks && blocks.length) {
		// Prefer a block named like a base color (e.g. "albedo"); fall back to a
		// block whose texture URL reads as color (e.g. *_Color.jpg).
		for (var b = 0; b < blocks.length; b++) {
			if (blocks[b].texture && _ALBEDO_RE.test(blocks[b].name || "")) return blocks[b].texture;
		}
		for (var c = 0; c < blocks.length; c++) {
			var bt = blocks[c].texture;
			if (bt && _ALBEDO_RE.test((bt.name || "") + " " + (bt.url || ""))) return bt;
		}
	}

	if (typeof material.getActiveTextures !== "function") return null;
	var texs = material.getActiveTextures();
	for (var i = 0; i < texs.length; i++) {
		var n = (texs[i].name || "") + " " + (texs[i].url || "");
		if (_ALBEDO_RE.test(n)) return texs[i];
	}
	return null;
}

// Flat base-color factor fallback for meshes with no base-color texture — e.g. a
// Blender Principled BSDF whose Base Color is a solid swatch (no image node)
// exports to glTF as baseColorFactor with no texture, loading as a PBRMaterial
// with only albedoColor set. BJS stores albedoColor/diffuseColor in LINEAR space
// (glTF factors are linear); the display shader multiplies the lightmap against
// raw-sampled (sRGB-encoded) albedo textures, so gamma-encode here to match.
function _findAlbedoColor(material) {
	if (!material) return null;
	var c = material.albedoColor || material.diffuseColor;
	return (c && typeof c.toGammaSpace === "function") ? c.toGammaSpace() : c;
}

// Custom depth material: writes linear distance (meters) from the light to the
// fragment. We supply the light view-projection directly (lightVP uniform), so
// the depth render is independent of any camera projection/handedness.
function _ensureDepthMaterial(scene) {
	if (_ovgal_bake.depthMat) return;

	BABYLON.Effect.ShadersStore["ovgalBakeDepthVertexShader"] =
		"precision highp float;\n" +
		"attribute vec3 position;\n" +
		"uniform mat4 world;\n" +
		"uniform mat4 lightVP;\n" +
		"varying vec3 vDw;\n" +
		"void main(void){\n" +
		"  vec4 wp = world * vec4(position, 1.0);\n" +
		"  vDw = wp.xyz;\n" +
		"  gl_Position = lightVP * wp;\n" +
		"}\n";

	BABYLON.Effect.ShadersStore["ovgalBakeDepthFragmentShader"] =
		"precision highp float;\n" +
		"varying vec3 vDw;\n" +
		"uniform vec4 lightInfo;\n" +   // xyz = light world pos
		"void main(void){\n" +
		"  float d = length(vDw - lightInfo.xyz);\n" +
		"  gl_FragColor = vec4(d, d, d, 1.0);\n" +
		"}\n";

	var mat = new BABYLON.ShaderMaterial("ovgalBakeDepth", scene,
		{ vertex: "ovgalBakeDepth", fragment: "ovgalBakeDepth" },
		{ attributes: ["position"], uniforms: ["world", "lightVP", "lightInfo"] });
	// Render both sides: a single-face occluder (e.g. a one-sided beam plane) only
	// casts a shadow if it's drawn regardless of which way its normal faces the light.
	mat.backFaceCulling = false;
	_ovgal_bake.depthMat = mat;
}

// AO material (voxel ray-march). Reuses the bake vertex (rasterizes the mesh into
// its own UV2 buffer). The fragment, for each texel's world position + normal,
// traces a few short hemisphere rays through the room's occupancy grid (a flat-3D
// atlas in a single 2D texture) and writes ambient occlusion = 1 - blocked fraction.
// One pass per mesh, no ping-pong: the result is AO in .r (and 1 in .g so the main
// bake's existing ao = .r/.g read keeps working).
// The BVH variant (ovgalAOBVH) casts the same rays against the exact triangles: the
// voxel march's 0.3 m staircase streaked curved walls. The voxel one stays as the
// fallback when the BVH can't be built (no float textures, over the size limit).
function _ensureAOMaterials(scene) {
	if (_ovgal_bake.aoMat) return;

	var head =
		"precision highp float;\n" +
		"varying vec3 vPositionW;\n" +
		"varying vec3 vNormalW;\n" +
		"uniform vec3 aoDirs[" + BAKE_AO_DIRS + "];\n" + // hemisphere sample rays (sphere set)
		"uniform vec4 aoParams;\n";    // x=radius(m), y=normalOffset(m), z=voxelSize(m), w=stepLen(m)
	BABYLON.Effect.ShadersStore["ovgalAOFragmentShader"] = head +
		"uniform vec3 gridMin;\n" +    // world-space corner of the occupancy grid
		"uniform vec4 gridN;\n" +      // xyz = voxel counts per axis
		"uniform vec4 gridTile;\n" +   // x=tilesX, y=tilesY, z=texW, w=texH (Z-slice atlas layout)
		"uniform sampler2D aoGrid;\n" +
		// Sample the flat-3D occupancy atlas at world point P: 1.0 if that voxel is solid.
		"float sampleGrid(vec3 P){\n" +
		"  vec3 vc = floor((P - gridMin) / aoParams.z);\n" +
		"  if (vc.x < 0.0 || vc.y < 0.0 || vc.z < 0.0 ||\n" +
		"      vc.x >= gridN.x || vc.y >= gridN.y || vc.z >= gridN.z) return 0.0;\n" +
		"  float tx = mod(vc.z, gridTile.x);\n" +              // which Z-slice tile
		"  float ty = floor(vc.z / gridTile.x);\n" +
		"  float px = tx * gridN.x + vc.x + 0.5;\n" +
		"  float py = ty * gridN.y + vc.y + 0.5;\n" +
		"  return texture2D(aoGrid, vec2(px / gridTile.z, py / gridTile.w)).r;\n" +
		"}\n" +
		// P0 is lifted off the surface to skip its own voxel.
		"float aoBlocked(vec3 P0, vec3 d){\n" +
		"  for (int s = 1; s <= " + BAKE_AO_STEPS + "; s++){\n" +
		"    float t = aoParams.w * float(s);\n" +
		"    if (t > aoParams.x) break;\n" +        // past the AO radius -> open
		"    if (sampleGrid(P0 + d * t) > 0.5) return 1.0;\n" +
		"  }\n" +
		"  return 0.0;\n" +
		"}\n" +
		"vec3 aoOrigin(vec3 P, vec3 N){ return P; }\n" +
		_aoMainGLSL();

	var bvh = _bvhGLSL(scene.getEngine());
	BABYLON.Effect.ShadersStore["ovgalAOBVHFragmentShader"] = bvh.header + head + bvh.funcs +
		"float aoBlocked(vec3 P0, vec3 d){ return traceBVH(P0, d, aoParams.x, 0.0); }\n" +
		"vec3 aoOrigin(vec3 P, vec3 N){ return pushOut(P, N); }\n" +
		_aoMainGLSL();

	var amat = new BABYLON.ShaderMaterial("ovgalAO", scene,
		{ vertex: "ovgalBake", fragment: "ovgalAO" },
		{
			attributes: ["position", "normal", "uv2"],
			uniforms: ["world", "aoDirs", "aoParams", "gridMin", "gridN", "gridTile"],
			samplers: ["aoGrid"]
		});
	// Texture-space winding is arbitrary, so never cull or we drop texels.
	amat.backFaceCulling = false;
	_ovgal_bake.aoMat = amat;

	var bmat = new BABYLON.ShaderMaterial("ovgalAOBVH", scene,
		{ vertex: "ovgalBake", fragment: "ovgalAOBVH" },
		{
			attributes: ["position", "normal", "uv2"],
			uniforms: ["world", "aoDirs", "aoParams", "bvhInfo"],
			samplers: ["bvhNodes", "bvhTris"]
		});
	bmat.backFaceCulling = false;
	_ovgal_bake.aoBVHMat = bmat;
}

function _aoMainGLSL() {
	return (
		// Per-texel base angle: any banding left after the supersample averages then
		// decorrelates between neighbours (faint noise instead of coherent rings).
		"float hash12(vec2 p){\n" +
		"  vec3 p3 = fract(vec3(p.xyx) * 0.1031);\n" +
		"  p3 += dot(p3, p3.yzx + 33.33);\n" +
		"  return fract((p3.x + p3.y) * p3.z);\n" +
		"}\n" +
		"void main(void){\n" +
		"  vec3 N = normalize(vNormalW);\n" +
		"  vec3 P0 = aoOrigin(vPositionW + N * aoParams.y, N);\n" +
		"  float base = hash12(gl_FragCoord.xy) * 6.2831853;\n" +
		"  float aoSum = 0.0;\n" +
		// Supersample (ssao's per-sample-rotation trick, baked): re-march the SAME
		// hemisphere set rotated about N by BAKE_AO_SS stratified angles, then average.
		// Rotation preserves dot(N,d), so weights and contact behaviour are identical;
		// it only sweeps each ray's azimuth, so the voxel/direction quantization that
		// bands at large radius lands somewhere different per rotation and averages
		// into a smooth gradient. The occlusion test itself is untouched.
		"  for (int j = 0; j < " + BAKE_AO_SS + "; j++){\n" +
		"    float ang = base + 6.2831853 * float(j) / float(" + BAKE_AO_SS + ");\n" +
		"    float ca = cos(ang); float sa = sin(ang);\n" +
		"    float occ = 0.0;\n" +
		"    float sw = 0.0;\n" +
		"    for (int i = 0; i < " + BAKE_AO_DIRS + "; i++){\n" +
		"      vec3 d0 = aoDirs[i];\n" +
		"      float w = dot(N, d0);\n" +
		"      if (w > 0.0){\n" +                         // only the surface's own hemisphere
		"        sw += w;\n" +
		"        vec3 d = d0 * ca + cross(N, d0) * sa + N * w * (1.0 - ca);\n" +  // Rodrigues rot about N
		"        occ += w * aoBlocked(P0, d);\n" +
		"      }\n" +
		"    }\n" +
		"    aoSum += (sw > 0.0) ? clamp(1.0 - occ / sw, 0.0, 1.0) : 1.0;\n" +
		"  }\n" +
		"  float ao = aoSum / float(" + BAKE_AO_SS + ");\n" +
		"  gl_FragColor = vec4(ao, 1.0, 0.0, 1.0);\n" +
		"}\n");
}

// Studio-lit objects skip the lightmap bake but stay occluders (they cast baked
// shadows). Two sources: template meshes whose material is named IBL_* / UNLIT_*,
// and every mesh of a manifest "3dfile" item (metadata.ovgal_model). UNLIT_* renders
// as authored (texture x vertex colour); the rest are lit by a fixed neutral studio
// environment map (materials/studio.env), keeping real 3D shading and reflections
// without depending on the room's spots.
var _ovgal_ibl = null;
var OVGAL_IBL_INTENSITY = 0.75;
function _getStudioEnv(scene) {
	if (!_ovgal_ibl || _ovgal_ibl.getScene() !== scene || scene.textures.indexOf(_ovgal_ibl) < 0) {
		_ovgal_ibl = BABYLON.CubeTexture.CreateFromPrefilteredData(materials_folder + '/studio.env', scene);
		_ovgal_ibl.name = 'ovgal_studio_env';
	}
	return _ovgal_ibl;
}
function applyStudioMaterial(mat, scene) {
	if (/^UNLIT_/.test(mat.name || '')) {
		if ('unlit' in mat) mat.unlit = true;                            // PBRMaterial
		else if ('disableLighting' in mat) mat.disableLighting = true;   // StandardMaterial
	} else if ('reflectionTexture' in mat && !mat.reflectionTexture) {
		mat.reflectionTexture = _getStudioEnv(scene);
		if ('environmentIntensity' in mat) mat.environmentIntensity = OVGAL_IBL_INTENSITY;
	}
}
function _isStudioLitMesh(m) {
	var mat = m.material;
	if (_isBakedModelMesh(m)) return false;
	var isModel = !!(m.metadata && m.metadata.ovgal_model);
	if (!isModel && !(mat && /^(IBL|UNLIT)_/.test(mat.name || ''))) return false;
	if (mat) applyStudioMaterial(mat, m.getScene());
	return true;
}

// A 3dfile mesh exported with a lightmap UV (UV2) is baked like the room, whatever its
// material prefix, except UNLIT_. It keeps its own material: the lightmap multiplies
// the studio-lit result (_makeModelMaterial), so normal maps and reflections survive.
function _isBakedModelMesh(m) {
	return !!(m.metadata && m.metadata.ovgal_model)
		&& !(m.material && /^UNLIT_/.test(m.material.name || ''))
		&& !!m.isVerticesDataPresent && m.isVerticesDataPresent(BABYLON.VertexBuffer.UV2Kind);
}

// Transparent model parts (a vitrine's glass) would black out what they enclose.
function _isTransparentModelMesh(m) {
	return !!(m.metadata && m.metadata.ovgal_model) && !!m.material
		&& typeof m.material.needAlphaBlending === 'function' && m.material.needAlphaBlending();
}

// Per-mesh copy of a model's material with the baked light multiplied in. The room's
// ambient is in the lightmap, so the runtime hemispheric lights must skip the mesh.
function _makeModelMaterial(mesh, orig, lightmap) {
	var mat = orig.clone("bakeModel_" + mesh.name);
	mat.lightmapTexture = lightmap;
	mat.useLightmapAsShadowmap = true;
	[_ovgal_lights.ambientUp, _ovgal_lights.ambientDown].forEach(function (l) {
		if (l && l.excludedMeshes.indexOf(mesh) < 0) l.excludedMeshes.push(mesh);
	});
	return mat;
}

// A room surface the bake covers (shadow caster, AO receiver, lightmap target):
// any visible mesh that isn't a template helper. Shared by every bake pass so the
// skip list can't drift between them. Doors (d_) are helpers too — invisible click
// targets (see setupRoomLighting), so they must neither cast shadows, darken the AO
// grid, nor receive a lightmap.
function _isBakeableMesh(m) {
	return m.isVisible && !m.name.match(/^Occupancy_/) && !m.name.match(/^d_/) && m.name !== 'door_title';
}

// Plaques are thin unlit label planes floating a few cm off the wall; T_ meshes are
// the 3D destination labels floated in each door opening (text3D_builder). As bake
// occluders they cast shadows (depth maps) and darken ambient (AO grid) onto the
// wall around/behind them — the "ghost shadows". They carry no UV2 so they were
// never bake targets anyway; exclude them from both occlusion passes so they stay
// purely decorative. Text panels (metadata.ovgal_text_panel, set by populate_template)
// are the same kind of bare lettering a centimetre off the wall.
function _isBakeOccluder(m) {
	return _isBakeableMesh(m) && !m.name.match(/^lbl_plaque_/) && !m.name.match(/^T_/) && !_isTextPanelMesh(m)
		&& !_isTransparentModelMesh(m);
}

function _isTextPanelMesh(m) {
	return !!(m.metadata && m.metadata.ovgal_text_panel);
}

// Combined world-space AABB of a mesh list (each mesh's world bounding box unioned).
function _computeRoomAABB(meshes) {
	var min = new BABYLON.Vector3(1e9, 1e9, 1e9);
	var max = new BABYLON.Vector3(-1e9, -1e9, -1e9);
	meshes.forEach(function (m) {
		var bb = m.getBoundingInfo().boundingBox;
		min = BABYLON.Vector3.Minimize(min, bb.minimumWorld);
		max = BABYLON.Vector3.Maximize(max, bb.maximumWorld);
	});
	return { min: min, max: max };
}

// Dispose the pooled depth target(s). Called on a resolution change; the room
// dispose (AssetContainer.moveAllFromScene) handles them on navigation.
function _disposeShadowPool() {
	var b = _ovgal_bake;
	if (!b || !b.shadowPool) return;
	Object.keys(b.shadowPool).forEach(function (r) { b.shadowPool[r].dispose(); });
	b.shadowPool = null;
}

// One reusable depth target per distinct resolution (splash/sun use b.shadowRes,
// rect sub-lights a quarter of it). Created on first use against the caster set
// _buildShadowMaps just captured.
function _shadowMapFor(res) {
	var b = _ovgal_bake;
	if (!b.shadowPool) b.shadowPool = {};
	var dm = b.shadowPool[res];
	if (!dm) {
		dm = new BABYLON.RenderTargetTexture("bakeDepth_" + res, res, b.scene,
			false, true, BABYLON.Constants.TEXTURETYPE_HALF_FLOAT);
		dm.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
		dm.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
		dm.renderList = b.casters;
		b.casters.forEach(function (m) { dm.setMaterialForRendering(m, b.depthMat); });
		b.shadowPool[res] = dm;
	}
	return dm;
}

// Render one pass's depth map from its light's POV into the shared target for its
// resolution, and hand it back for binding. Must run immediately before the pass is
// consumed: the next pass at the same resolution overwrites it.
function _renderShadowPass(ps) {
	var b = _ovgal_bake;
	var dm = _shadowMapFor(ps.res);
	b.depthMat.setMatrix("lightVP", ps.vp);
	b.depthMat.setVector4("lightInfo",
		new BABYLON.Vector4(ps.pos.x, ps.pos.y, ps.pos.z, BAKE_SHADOW_FAR));
	dm.render();
	return dm;
}

// Resolve one bake pass per light (view-projection, resolution, normal offset).
// Geometry-only, so this runs once per room. The depth maps themselves are
// rendered lazily, one at a time, as each pass is consumed.
function _buildShadowMaps(scene) {
	var b = _ovgal_bake;

	// Drop any pooled target (resolution change).
	_disposeShadowPool();
	b.passes = [];   // one per map: {light, faceId, vp, res, pos, texel, normOff}

	// Casters = the room surfaces the bake covers, minus plaques (see _isBakeOccluder).
	// Keep them always-active so the light-POV render isn't culled by the user camera.
	var casters = scene.meshes.filter(_isBakeOccluder);
	casters.forEach(function (m) { m.alwaysSelectAsActiveMesh = true; });
	b.casters = casters;

	// Combined room AABB — a far light (e.g. a sun above a roof opening) sits well
	// beyond the fixed 50 m far plane, so its casters would be clipped out of the
	// depth map and every texel would read as occluded. Push each light's far plane
	// out to cover the whole room from that light's distance. Cached for _buildAOGrid,
	// which runs right after over the same caster set.
	var aabb = _computeRoomAABB(casters);
	var rMin = aabb.min, rMax = aabb.max;
	b.roomAABB = aabb;

	var lh = !scene.useRightHandedSystem;

	// Register a bake pass. The depth map is NOT rendered here: the bake loop is
	// light-outer (each pass is bound once, consumed by every mesh, then never
	// revisited), so one shared target per resolution is re-rendered from each
	// light's POV just in time — see _renderShadowPass. One map per light instead
	// cost ~8 MB each held for the whole session: ~740 MB on the 88-light panels
	// template, enough to push mobile Safari past its per-tab memory limit.
	function _addPass(k, pos, vp, res, faceId, normOff) {
		b.passes.push({ light: k, faceId: faceId, vp: vp, res: res, pos: pos,
			texel: 1.0 / res, normOff: normOff });
	}

	function _lookAt(pos, dir) {
		// Up vector must not be parallel to a near-vertical aim (gallery spots
		// often point straight down) or LookAt degenerates.
		var up = (Math.abs(dir.y) > 0.99) ? new BABYLON.Vector3(0, 0, 1)
			: new BABYLON.Vector3(0, 1, 0);
		var target = pos.add(dir);
		return lh ? BABYLON.Matrix.LookAtLH(pos, target, up)
			: BABYLON.Matrix.LookAtRH(pos, target, up);
	}

	// Farthest room corner from pos + 5% margin, floored at the baseline, so a
	// far source still covers the room.
	function _farFor(pos) {
		var far = BAKE_SHADOW_FAR;
		for (var cx = 0; cx < 2; cx++) for (var cy = 0; cy < 2; cy++) for (var cz = 0; cz < 2; cz++) {
			var corner = new BABYLON.Vector3(cx ? rMax.x : rMin.x, cy ? rMax.y : rMin.y, cz ? rMax.z : rMin.z);
			far = Math.max(far, BABYLON.Vector3.Distance(pos, corner) * 1.05);
		}
		return far;
	}

	for (var k = 0; k < b.lights.length; k++) {
		var pos = b.lights[k].pos;
		var dir = b.lights[k].dir;

		// Rect sub-light: up to 6 world-axis cube-face maps (see BAKE_RECT_FACE_FOV).
		// Quarter-res each — a face map only ever serves 1/6 of the directions, and a
		// panel's many overlapping sub-lights average into the penumbra anyway.
		if (b.lights[k].scale) {
			var res = Math.max(128, b.shadowRes >> 2);
			var normOff = 2 * Math.tan(BAKE_RECT_FACE_FOV / 2) / res;
			var far0 = _farFor(pos);
			var fproj = lh ? BABYLON.Matrix.PerspectiveFovLH(BAKE_RECT_FACE_FOV, 1, BAKE_SHADOW_NEAR, far0)
				: BABYLON.Matrix.PerspectiveFovRH(BAKE_RECT_FACE_FOV, 1, BAKE_SHADOW_NEAR, far0);
			// Skip a face only when its whole region sits beyond the cone's outer
			// angle: angle(axis, aim) - 54.74 (face corner) > outer. For a down-aimed
			// panel that drops just the +Y face.
			var outer = Math.acos((typeof b.lights[k].cosOuter === 'number') ? b.lights[k].cosOuter : b.cosOuter);
			var skipDot = Math.cos(Math.min(Math.PI, outer + 0.9553));
			for (var f = 0; f < 6; f++) {
				var axv = BAKE_RECT_FACE_AXES[f];
				var faceAxis = new BABYLON.Vector3(axv[0], axv[1], axv[2]);
				if (BABYLON.Vector3.Dot(faceAxis, dir) < skipDot) continue;
				_addPass(k, pos, _lookAt(pos, faceAxis).multiply(fproj), res, f, normOff);
			}
			continue;
		}

		var view = _lookAt(pos, dir);
		var proj;
		// Normal-offset for the splash shadow (mirrors the rect-face fix, otherwise gated
		// to rect sub-lights). Set in the splash branch below from this map's own texel
		// size; stays 0 for the sun (parallel/ortho, no grazing texel-sharing seam).
		var splashNormOff = 0;
		if (b.lights[k].sun) {
			// Sun: orthographic (parallel) projection tightly framed to the room in this
			// light's VIEW space. Uniform texel density everywhere means the extreme
			// openings sample the depth map as well as the centre — no perspective
			// foreshortening, so the grazing-angle moiré ("interference rings") is gone.
			var vmin = new BABYLON.Vector3(1e9, 1e9, 1e9);
			var vmax = new BABYLON.Vector3(-1e9, -1e9, -1e9);
			for (var sx = 0; sx < 2; sx++) for (var sy = 0; sy < 2; sy++) for (var sz = 0; sz < 2; sz++) {
				var vc = BABYLON.Vector3.TransformCoordinates(
					new BABYLON.Vector3(sx ? rMax.x : rMin.x, sy ? rMax.y : rMin.y, sz ? rMax.z : rMin.z), view);
				vmin = BABYLON.Vector3.Minimize(vmin, vc);
				vmax = BABYLON.Vector3.Maximize(vmax, vc);
			}
			var mg = 0.2; // meters of padding around the room box
			// View-space depth: LH looks down +z (scene z positive), RH down -z (negative).
			proj = lh
				? BABYLON.Matrix.OrthoOffCenterLH(vmin.x - mg, vmax.x + mg, vmin.y - mg, vmax.y + mg,
					Math.max(BAKE_SHADOW_NEAR, vmin.z - mg), vmax.z + mg)
				: BABYLON.Matrix.OrthoOffCenterRH(vmin.x - mg, vmax.x + mg, vmin.y - mg, vmax.y + mg,
					Math.max(BAKE_SHADOW_NEAR, -vmax.z - mg), -vmin.z + mg);
		} else {
			// Splash: perspective, far enough to cover the room from this light. FOV is
			// sized to this light's authored outer cone so the whole lit disc stays inside
			// the map (mirrors the rect branch's outer resolve, ~line 955), floored at
			// BAKE_SHADOW_FOV and capped at BAKE_SHADOW_FOV_CAP.
			var outer = Math.acos((typeof b.lights[k].cosOuter === 'number') ? b.lights[k].cosOuter : b.cosOuter);
			var fov = Math.max(BAKE_SHADOW_FOV,
				Math.min(2 * outer + BAKE_SHADOW_FOV_MARGIN, BAKE_SHADOW_FOV_CAP));
			proj = lh ? BABYLON.Matrix.PerspectiveFovLH(fov, 1, BAKE_SHADOW_NEAR, _farFor(pos))
				: BABYLON.Matrix.PerspectiveFovRH(fov, 1, BAKE_SHADOW_NEAR, _farFor(pos));
			// Perspective texel world-size per meter of distance (same form as the rect
			// branch's normOff, line ~955). sampleShadow multiplies by distance + grazing
			// factor and caps at 2 cm, so this lifts the door front off the shared
			// grazing-angle depth texel that self-shadows the recessed panel.
			splashNormOff = 2 * Math.tan(fov / 2) / b.shadowRes;
		}
		_addPass(k, pos, view.multiply(proj), b.shadowRes, -1, splashNormOff);
	}
}

// Voxelize the room into a coarse solid-occupancy grid, packed as a flat-3D atlas
// (Z-slices tiled across one 2D R8 texture) so the AO shader can sample it with
// plain texture2D. Surface voxelization: each triangle is sampled finely enough
// (<= half a voxel) that no voxel it crosses is skipped. Depends only on geometry,
// so this runs once — the AO radius/offset are runtime params applied in _runAO.
function _buildAOGrid(scene) {
	var b = _ovgal_bake;
	if (b.aoGridTex) { b.aoGridTex.dispose(); b.aoGridTex = null; }
	_bakeBVHDispose();

	// Plaques are excluded here so they never occlude ambient (see _isBakeOccluder).
	var casters = scene.meshes.filter(_isBakeOccluder);

	// Padded world AABB -> cubic voxel size from the longest axis. Reuse the room
	// AABB _buildShadowMaps just computed over the same caster set (falling back to a
	// fresh compute if the grid is ever built standalone).
	var aabb = b.roomAABB || _computeRoomAABB(casters);
	var min = aabb.min, max = aabb.max;
	var pad = 0.1;
	min = new BABYLON.Vector3(min.x - pad, min.y - pad, min.z - pad);
	max = new BABYLON.Vector3(max.x + pad, max.y + pad, max.z + pad);
	var ext = max.subtract(min);
	var longest = Math.max(ext.x, ext.y, ext.z);

	// Pick the grid resolution, shrinking if the tiled atlas would exceed the
	// texture-size cap (Z-slices are laid out in a roughly-square tile grid).
	var maxTex = scene.getEngine().getCaps().maxTextureSize || 4096;
	var gridLong = BAKE_AO_GRID, vs, Nx, Ny, Nz, tilesX, tilesY, texW, texH;
	while (true) {
		vs = longest / gridLong;
		Nx = Math.max(1, Math.ceil(ext.x / vs));
		Ny = Math.max(1, Math.ceil(ext.y / vs));
		Nz = Math.max(1, Math.ceil(ext.z / vs));
		tilesX = Math.ceil(Math.sqrt(Nz));
		tilesY = Math.ceil(Nz / tilesX);
		texW = tilesX * Nx;
		texH = tilesY * Ny;
		if ((texW <= maxTex && texH <= maxTex) || gridLong <= 16) break;
		gridLong = Math.floor(gridLong * 0.8);
	}

	var data = new Uint8Array(texW * texH);
	function mark(ix, iy, iz) {
		if (ix < 0 || iy < 0 || iz < 0 || ix >= Nx || iy >= Ny || iz >= Nz) return;
		var tx = iz % tilesX, ty = (iz - tx) / tilesX;
		data[(ty * Ny + iy) * texW + (tx * Nx + ix)] = 255;
	}

	var step = vs * 0.5;
	var tmp = new BABYLON.Vector3();
	casters.forEach(function (m) {
		var positions = m.getVerticesData(BABYLON.VertexBuffer.PositionKind);
		var indices = m.getIndices();
		if (!positions || !indices) return;
		m.computeWorldMatrix(true);
		var wm = m.getWorldMatrix();
		// Transform each unique vertex to world space ONCE into a flat scratch array,
		// instead of re-transforming (and allocating a Vector3 for) every shared vertex
		// once per incident triangle. The triangle loop below then reads plain scalars —
		// no per-triangle allocation, no redundant matrix math on the main thread.
		var W = new Float64Array(positions.length);
		for (var vp = 0; vp < positions.length; vp += 3) {
			BABYLON.Vector3.TransformCoordinatesFromFloatsToRef(
				positions[vp], positions[vp + 1], positions[vp + 2], wm, tmp);
			W[vp] = tmp.x; W[vp + 1] = tmp.y; W[vp + 2] = tmp.z;
		}
		for (var t = 0; t < indices.length; t += 3) {
			var i0 = indices[t] * 3, i1 = indices[t + 1] * 3, i2 = indices[t + 2] * 3;
			var v0x = W[i0], v0y = W[i0 + 1], v0z = W[i0 + 2];
			var ax = W[i1] - v0x, ay = W[i1 + 1] - v0y, az = W[i1 + 2] - v0z;
			var bx = W[i2] - v0x, by = W[i2 + 1] - v0y, bz = W[i2 + 2] - v0z;
			var la = Math.sqrt(ax * ax + ay * ay + az * az);
			var lb = Math.sqrt(bx * bx + by * by + bz * bz);
			var ns = Math.min(2048, Math.max(1, Math.ceil(Math.max(la, lb) / step)));
			var inv = 1.0 / ns;
			for (var ii = 0; ii <= ns; ii++) {
				for (var jj = 0; jj <= ns - ii; jj++) {
					var u = ii * inv, w2 = jj * inv;
					mark(
						Math.floor((v0x + ax * u + bx * w2 - min.x) / vs),
						Math.floor((v0y + ay * u + by * w2 - min.y) / vs),
						Math.floor((v0z + az * u + bz * w2 - min.z) / vs));
				}
			}
		}
	});

	var tex = new BABYLON.RawTexture(data, texW, texH,
		BABYLON.Constants.TEXTUREFORMAT_R, scene, false, false,
		BABYLON.Texture.NEAREST_SAMPLINGMODE);
	tex.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
	tex.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
	b.aoGridTex = tex;
	b.aoGridData = GI_MODE ? data : null;   // CPU copy for GI probe placement
	_giDispose();                            // probes follow the grid
	b.aoGrid = {
		min: min, vs: vs, Nx: Nx, Ny: Ny, Nz: Nz,
		tilesX: tilesX, tilesY: tilesY, texW: texW, texH: texH
	};
}

// Run the AO pass into each lightmap's AO buffer (.r = ambient occlusion): rays
// against the room BVH (built here, geometry-only, shared with GI), or the voxel
// march when the BVH is unavailable. Rendered in scissored GI_TILE² tiles, each
// waited on, yielding after ~GI_FRAME_MS, so no single submit nears the driver's
// reset limit on an integrated GPU.
async function _runAO(engine, yieldFn, onFrac) {
	var b = _ovgal_bake;
	if (!b.aoGrid || b.lightmaps.length === 0) return;
	var g = b.aoGrid;
	if (b.bvh === undefined) {
		b.bvh = engine.getCaps().textureFloat ? _bakeBuildBVH(b.scene) : null;
		if (!b.bvh) console.warn("AO: no BVH (float textures / size limit) — voxel march");
	}

	var m;
	var dirs = _bakeAODirs();
	var flat = [];
	for (var i = 0; i < dirs.length; i++) flat.push(dirs[i].x, dirs[i].y, dirs[i].z);
	if (b.bvh) {
		m = b.aoBVHMat;
		m.setVector4("bvhInfo", b.bvh.info);
		m.setTexture("bvhNodes", b.bvh.nodeTex);
		m.setTexture("bvhTris", b.bvh.triTex);
		// Exact triangles: a 1 cm lift clears the texel's own surface.
		m.setVector4("aoParams", new BABYLON.Vector4(b.aoRadius, 0.01, 0, 0));
	} else {
		m = b.aoMat;
		m.setVector3("gridMin", new BABYLON.Vector3(g.min.x, g.min.y, g.min.z));
		m.setVector4("gridN", new BABYLON.Vector4(g.Nx, g.Ny, g.Nz, 0));
		m.setVector4("gridTile", new BABYLON.Vector4(g.tilesX, g.tilesY, g.texW, g.texH));
		m.setTexture("aoGrid", b.aoGridTex);
		// stepLen = one voxel per march step (radius caps how many actually run).
		m.setVector4("aoParams", new BABYLON.Vector4(b.aoRadius, b.aoBias, g.vs, g.vs));
	}
	m.setArray3("aoDirs", flat);

	var t0 = performance.now();
	var texels = _bakeTexels(b.lightmaps, true), texelsDone = 0;
	for (var k = 0; k < b.lightmaps.length; k++) {
		var buf = b.lightmaps[k].aoBuffer, size = buf.getSize();
		buf.renderList.forEach(function (mesh) { buf.setMaterialForRendering(mesh, m); });
		for (var y = 0; y < size.height; y += GI_TILE) {
			for (var x = 0; x < size.width; x += GI_TILE) {
				engine.enableScissor(x, y, Math.min(GI_TILE, size.width - x), Math.min(GI_TILE, size.height - y));
				buf.render();
				engine.disableScissor();
				_bakeGpuSync(engine);
				texelsDone += Math.min(GI_TILE, size.width - x) * Math.min(GI_TILE, size.height - y);
				if (performance.now() - t0 > GI_FRAME_MS) {
					onFrac(texelsDone / texels);
					await yieldFn();
					t0 = performance.now();
				}
			}
		}
	}
}

function _bakeBVHDispose() {
	var b = _ovgal_bake;
	if (!b || !b.bvh) { if (b) b.bvh = undefined; return; }
	b.bvh.nodeTex.dispose();
	b.bvh.triTex.dispose();
	b.bvh = undefined;
}

// One half-float ping-pong accumulation target for a lightmap.
function _makeBakeBuf(lm, tag) {
	var b = _ovgal_bake;
	var rtt = new BABYLON.RenderTargetTexture(
		"bakeRTT_" + lm.name + "_" + tag, lm.size, b.scene,
		false,                                      // generateMipMaps
		true,                                       // doNotChangeAspectRatio
		BABYLON.Constants.TEXTURETYPE_HALF_FLOAT);  // float accumulation target
	rtt.coordinatesIndex = 1;                       // sample with UV2 when used on the material
	rtt.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
	rtt.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
	// UV2 texels not covered by this mesh's triangles (island seams, door cutout
	// edges) keep the clearColor. We clear to fully transparent (alpha 0) so the
	// bake's alpha=1 marks coverage; the display shader blends only covered texels,
	// dilating across seams. NEAREST so each manual tap reads a single exact texel
	// (no hardware bleed of black into the lit edge) — we do our own filtering.
	rtt.clearColor = new BABYLON.Color4(0, 0, 0, 0);
	rtt.updateSamplingMode(BABYLON.Texture.NEAREST_SAMPLINGMODE);
	rtt.renderList = lm.meshes.slice();
	lm.meshes.forEach(function (m) { rtt.setMaterialForRendering(m, b.material); });  // bake shader
	return rtt;
}

// glTF splits a multi-material mesh into sibling primitives (<name>_primitiveN under
// one parent node) that share a single UV2 layout, so they bake into one lightmap
// instead of one each. Any other mesh is its own group.
function _groupLightmapMeshes(meshes) {
	var groups = [], byKey = {};
	meshes.forEach(function (m) {
		var match = /^(.*)_primitive\d+$/.exec(m.name);
		if (!match || !m.parent) { groups.push([m]); return; }
		var key = m.parent.uniqueId + "/" + match[1];
		if (!byKey[key]) { byKey[key] = []; groups.push(byKey[key]); }
		byKey[key].push(m);
	});
	return groups;
}

// World surface area (m²) and UV2 area (fraction of the 0..1 square) of a mesh group.
function _lightmapArea(meshes) {
	var area = 0, uvArea = 0;
	meshes.forEach(function (m) {
		var pos = m.getVerticesData(BABYLON.VertexBuffer.PositionKind);
		var uv = m.getVerticesData(BABYLON.VertexBuffer.UV2Kind);
		var idx = m.getIndices();
		if (!pos || !uv || !idx) return;
		var w = m.computeWorldMatrix(true);
		var nV = pos.length / 3, wp = new Array(nV);
		for (var v = 0; v < nV; v++)
			wp[v] = BABYLON.Vector3.TransformCoordinates(BABYLON.Vector3.FromArray(pos, v * 3), w);
		for (var t = 0; t < idx.length; t += 3) {
			var a = idx[t], b = idx[t + 1], c = idx[t + 2];
			area += BABYLON.Vector3.Cross(wp[b].subtract(wp[a]), wp[c].subtract(wp[a])).length() / 2;
			uvArea += Math.abs((uv[b * 2] - uv[a * 2]) * (uv[c * 2 + 1] - uv[a * 2 + 1])
				- (uv[c * 2] - uv[a * 2]) * (uv[b * 2 + 1] - uv[a * 2 + 1])) / 2;
		}
	});
	return { area: area, uvArea: uvArea };
}

// Smallest power of two that gives texelDensity px/m across the group's UV2 layout,
// clamped to [minSize, size]. px/m = size * sqrt(uvArea / area).
function _lightmapSize(area, uvArea) {
	var b = _ovgal_bake;
	if (!(area > 0 && uvArea > 0)) return b.minSize;
	var want = b.texelDensity * Math.sqrt(area / uvArea);
	var s = b.minSize;
	while (s < want && s < b.size) s *= 2;
	return s;
}

// One lightmap (two ping-pong buffers + AO buffer) shared by a group of meshes.
function _bakeLightmap(scene, meshes) {
	var b = _ovgal_bake;
	var lm = { name: meshes[0].name.replace(/_primitive\d+$/, ""), meshes: meshes, liveLM: null };
	var a = _lightmapArea(meshes);
	lm.area = a.area;
	lm.uvArea = a.uvArea;
	lm.size = _lightmapSize(a.area, a.uvArea);
	lm.buffers = [_makeBakeBuf(lm, "A"), _makeBakeBuf(lm, "B")];

	// AO buffer (.r = ambient occlusion). Lower res than the lightmap — AO is
	// low-frequency, and the main bake upsamples it via UV2 bilinear.
	var aoBuffer = new BABYLON.RenderTargetTexture(
		"bakeAORTT_" + lm.name, Math.min(BAKE_AO_BUF, lm.size), scene,
		false, true, BABYLON.Constants.TEXTURETYPE_UNSIGNED_BYTE);  // ao in [0,1]: 8 bits is plenty
	aoBuffer.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
	aoBuffer.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
	aoBuffer.clearColor = new BABYLON.Color4(0, 0, 0, 1);
	aoBuffer.coordinatesIndex = 1;
	aoBuffer.renderList = meshes.slice();
	meshes.forEach(function (m) { aoBuffer.setMaterialForRendering(m, b.aoMat); });
	lm.aoBuffer = aoBuffer;

	b.lightmaps.push(lm);
	return lm;
}

// Give a mesh its display material, reading the lightmap lm it shares with its
// group (see _bakeLightmap). The lightmap content is rendered later by the bake loop
// (its buffers are driven manually, NOT added to scene.customRenderTargets — we
// don't want per-frame auto-refresh).
function _bakeMesh(scene, mesh, lm) {
	var b = _ovgal_bake;

	var buffers = lm.buffers;

	// The bake vertex shader ignores the camera, but the RTT still frustum-culls
	// its render list against the active camera — keep the mesh always-active so
	// it's guaranteed to draw regardless of where the camera is pointing.
	mesh.alwaysSelectAsActiveMesh = true;

	// Phase 5 view: the baked room as the camera sees it — albedo (UV1) * baked
	// lightmap (UV2), via the display shader. Albedo is read from the original
	// material (no NodeMaterial rewiring); meshes without a recognizable base
	// color fall back to lightmap-only. The lightmap sampler is pointed at the
	// final accumulation buffer by _commitBakeView once the bake parity is known.
	var orig = mesh.material;
	if (!mesh.metadata) mesh.metadata = {};

	// Live material: keep the author's graph (per-mesh clone) and feed it the
	// seam-filled lightmap instead of handing the mesh to the display shader.
	// 3dfile meshes take the same route: their own material, fed the seam-filled copy.
	var isModel = !!mesh.metadata.ovgal_model;
	if (isModel || _isLiveMaterial(orig)) {
		// One seam-filled copy per lightmap, shared by its live meshes.
		if (!lm.liveLM) lm.liveLM = _makeLiveLightmap(scene, lm.name, lm.size, buffers[0]);
		if (isModel) lm.liveLM.coordinatesIndex = 1;   // standard materials read it on UV2
		var liveMat = isModel ? _makeModelMaterial(mesh, orig, lm.liveLM)
			: _makeLiveMaterial(mesh, orig, lm.liveLM);
		mesh.material = liveMat;
		b.baked.push({ mesh: mesh, lm: lm, orig: orig, view: null, hasAlbedo: false,
			live: true, liveMat: liveMat, model: isModel });
		return;
	}

	var view = _makeDisplayView(mesh, orig, lm, buffers[0]);
	var albedo = view.ovgalHasAlbedo;
	mesh.material = view;

	b.baked.push({ mesh: mesh, lm: lm, orig: orig, view: view, hasAlbedo: !!albedo });
}

// Display-shader clone for one mesh: albedo from its original material x lightTex.
function _makeDisplayView(mesh, orig, lm, lightTex) {
	var b = _ovgal_bake;
	var albedo = _findAlbedoTexture(orig);
	var view = b.displayMat.clone("bakeView_" + mesh.name);
	view.ovgalHasAlbedo = !!albedo;
	view.setFloat("hasAlbedo", albedo ? 1.0 : 0.0);
	// No base-color texture: fall back to the material's flat color factor so
	// solid-colored BSDF materials keep their color instead of rendering white.
	var albColor = albedo ? null : _findAlbedoColor(orig);
	view.setColor3("albedoColor", albColor || new BABYLON.Color3(1, 1, 1));
	// Carry the albedo's UV scale + offset (KHR_texture_transform) so tiled textures
	// repeat exactly as the original material draws them. Read as plain scalars (not
	// getTextureMatrix, whose shared cached-matrix reference doesn't bind reliably
	// through a cloned ShaderMaterial). Rotation (wAng) is ignored — no template
	// material uses it; revisit if one ever does.
	view.setVector4("uvScaleOffset", albedo
		? new BABYLON.Vector4(albedo.uScale, albedo.vScale, albedo.uOffset, albedo.vOffset)
		: new BABYLON.Vector4(1, 1, 0, 0));
	view.setTexture("albedoSampler", albedo || lightTex);  // dummy bind if no albedo
	view.setTexture("lightSampler", lightTex);
	view.setVector2("lmTexel", new BABYLON.Vector2(1.0 / lm.size, 1.0 / lm.size));
	view.backFaceCulling = (orig && typeof orig.backFaceCulling === "boolean")
		? orig.backFaceCulling : true;
	return view;
}

// Bind the per-light-invariant uniforms shared by every mesh's bake. Returns
// false when there's nothing to bake (no lights / no passes), so callers can
// skip the mesh loop.
function _runBakeSetup() {
	var b = _ovgal_bake;
	var m = b.material;
	if (b.count === 0) return false;
	b.giParity = 0;

	// Shared (per-light-invariant) uniforms. bakeGlobals.z (intensity) is re-set
	// per light inside the loop so an authored _I<value> suffix can override it.
	m.setVector4("bakeColor", new BABYLON.Vector4(b.color.r, b.color.g, b.color.b, 0));
	var iUp = _ovgal_lights.ambientUp ? _ovgal_lights.ambientUp.intensity : 0;
	var iDown = _ovgal_lights.ambientDown ? _ovgal_lights.ambientDown.intensity : 0;
	m.setVector4("bakeAmbient", new BABYLON.Vector4(iUp * b.ambient, iDown * b.ambient, 0, 0));

	// Occupancy grid for the out-of-frustum voxel-shadow fallback (built by
	// _buildAOGrid before the bake; aoParams.z gates the shader path).
	// The march is only reachable for a splash whose shadow frustum (2*outer +
	// margin) hits BAKE_SHADOW_FOV_CAP: rect faces and the sun ortho map cover
	// everything they light. Gating it off otherwise skips ~1.3 s of dead
	// shader work (ANGLE flattens the branch) with an identical bake.
	var marchNeeded = false;
	for (var i = 0; i < b.lights.length; i++) {
		var L = b.lights[i];
		if (L.scale || L.sun) continue;
		var outer = Math.acos((typeof L.cosOuter === 'number') ? L.cosOuter : b.cosOuter);
		if (2 * outer + BAKE_SHADOW_FOV_MARGIN > BAKE_SHADOW_FOV_CAP) { marchNeeded = true; break; }
	}
	var g = b.aoGrid;
	var gridOK = (g && b.aoGridTex && marchNeeded) ? 1 : 0;
	m.setVector4("aoParams", new BABYLON.Vector4(b.aoStrength, gridOK ? g.vs : 1, gridOK, 0));
	if (gridOK) {
		m.setVector3("gridMin", new BABYLON.Vector3(g.min.x, g.min.y, g.min.z));
		m.setVector4("gridN", new BABYLON.Vector4(g.Nx, g.Ny, g.Nz, 0));
		m.setVector4("gridTile", new BABYLON.Vector4(g.tilesX, g.tilesY, g.texW, g.texH));
		m.setTexture("aoGrid", b.aoGridTex);
	}

	return !!(b.passes && b.passes.length > 0);
}

// Bind pass k's per-light uniforms — all mesh-independent, so in the interleaved
// startup bake this is set once per pass and reused across every mesh.
function _bindBakePass(k) {
	var b = _ovgal_bake;
	var m = b.material;
	var ps = b.passes[k];
	var lk = b.lights[ps.light];
	var lp = lk.pos, ld = lk.dir;
	// Per-light cone from the GLB when authored, else BAKE_DEFAULTS.
	// smoothstep(cosOuter, cosInner, ang) needs cosInner > cosOuter (inner
	// angle narrower than outer); clamp so the default inner can't invert
	// a narrow GLB cone.
	var cosOuter = (typeof lk.cosOuter === 'number') ? lk.cosOuter : b.cosOuter;
	var cosInner = (typeof lk.cosInner === 'number') ? lk.cosInner : b.cosInner;
	if (cosInner <= cosOuter) cosInner = Math.min(1.0, cosOuter + 0.02);
	// Per-light intensity (_I<value>) and reach (_R<value>) from the GLB name
	// when authored, else BAKE_DEFAULTS. A sun (name prefix sun_) ignores
	// reach + cone and lights with parallel rays; bakeGlobals.x carries the flag.
	// Rect sub-lights carry scale = 1/samples so the panel's samples sum to
	// one light.
	var inten = ((typeof lk.intensity === 'number') ? lk.intensity : b.intensity) * (lk.scale || 1.0);
	var reach = (typeof lk.reach === 'number') ? lk.reach : b.maxDist;
	m.setVector4("bakeGlobals", new BABYLON.Vector4(lk.sun ? 1.0 : 0.0, 0.0, inten, reach));
	m.setVector4("bakeLight", new BABYLON.Vector4(lp.x, lp.y, lp.z, cosInner));
	m.setVector4("bakeAxis0", new BABYLON.Vector4(ld.x, ld.y, ld.z, cosOuter));
	m.setMatrix("lightMatrix", ps.vp);
	m.setTexture("shadowSampler", _renderShadowPass(ps));
	m.setVector4("faceParams", new BABYLON.Vector4(ps.faceId, ps.normOff, 0, 0));
	m.setVector4("shadowParams",
		new BABYLON.Vector4(b.shadowDarkness, b.shadowBias, k === 0 ? 1 : 0, ps.texel));
}

// Render pass k into one lightmap's ping-pong buffers. Assumes _bindBakePass(k) already
// bound the light uniforms. aoSampler + prevTex are the only lightmap-dependent binds,
// so they're (re)set here — cheap, and required when passes interleave across lightmaps.
function _renderBakePassForLightmap(lm, k) {
	var m = _ovgal_bake.material;
	// This lightmap's baked AO seeds the ambient on the first pass (k === 0).
	m.setTexture("aoSampler", lm.aoBuffer);
	m.setTexture("prevTex", lm.buffers[k % 2]);
	lm.buffers[(k + 1) % 2].render();
}

// Point a mesh's display view at whichever buffer holds the final accumulation
// (ping-pong end depends on the pass count's parity).
// Index of the buffer holding the final result: the accumulation's last write,
// flipped once more when the GI pass wrote its output into the other half.
function _bakeFinalIdx() {
	var b = _ovgal_bake;
	return (b.passes.length + (b.giParity || 0)) % 2;
}

function _commitBakeView(it) {
	var keep = it.lm.buffers[_bakeFinalIdx()];
	if (it.live) {
		// Re-run the seam fill from the fresh bake on the next frame.
		it.lm.liveLM.setTexture("lightSampler", keep);
		it.lm.liveLM.resetRefreshCounter();
		return;
	}
	it.view.setTexture("lightSampler", keep);
	// buffers[0] doubles as the dummy albedo bind for meshes with no base-color
	// texture (see _bakeMesh). Re-point it at the survivor, or _freeBakeScratch
	// would leave that sampler on a disposed texture.
	if (!it.hasAlbedo) it.view.setTexture("albedoSampler", keep);
	it.view.freeze();
}

// Release the bake's scratch memory once every view is committed. Only the
// surviving ping-pong half is sampled from here on, and the pooled depth target is
// bake-only, so both are dead weight once the bake is done. Worth ~88 MB of
// half-float RTT on a large gallery — enough to decide whether iOS Safari keeps the
// tab.
function _freeBakeScratch() {
	var b = _ovgal_bake;
	if (!b || !b.lightmaps || !b.lightmaps.length) return;
	var drop = 1 - _bakeFinalIdx();
	b.lightmaps.forEach(function (lm) {
		if (!lm.buffers[drop]) return;
		lm.buffers[drop].dispose();
		lm.buffers[drop] = null;
	});
	_disposeShadowPool();
}

// ---------------------------------------------------------------------------
// Indirect light (GI_MODE). After the direct accumulation, buffers[F] (F = passes % 2)
// holds direct light + baked ambient. Each bounce: the views show that bake, every
// probe captures it (cube map -> L1 SH in the atlas), and the apply pass writes
// buffers[F] + gathered indirect into buffers[1 - F]. Later bounces capture
// buffers[1 - F] but still add onto buffers[F], so the result always lands in
// buffers[1 - F] (giParity = 1).

// Sparse probe lattice over the AO grid: a probe is kept only when one of its 8
// adjacent cells holds geometry (empty air far from any surface lights nothing),
// then nudged to the nearest voxel that is clear of geometry on all 6 sides.
function _giPlaceProbes() {
	var b = _ovgal_bake, g = b.aoGrid, data = b.aoGridData;
	var touch = typeof isTouchDevice !== 'undefined' && isTouchDevice;
	var S = touch ? GI_SPACING_TOUCH : GI_SPACING;
	var cap = touch ? GI_MAX_PROBES_TOUCH : GI_MAX_PROBES;
	var Nx = g.Nx, Ny = g.Ny, Nz = g.Nz, vs = g.vs, tilesX = g.tilesX, texW = g.texW;
	function solid(ix, iy, iz) {   // outside the grid counts as solid
		if (ix < 0 || iy < 0 || iz < 0 || ix >= Nx || iy >= Ny || iz >= Nz) return true;
		var tx = iz % tilesX, ty = (iz - tx) / tilesX;
		return data[(ty * Ny + iy) * texW + (tx * Nx + ix)] !== 0;
	}
	// Air pockets sealed inside walls read dark; a receiver whose lifted point is
	// buried in a wall voxel sees through that wall, so pocket probes bleed in as
	// hard-edged dark bands. Keep only the air space the visitor stands in: the largest one
	// can be the outside of the building (round rooms, space over a ceiling).
	var NN = Nx * Ny * Nz, comp = new Int32Array(NN), queue = new Int32Array(NN);
	var mainComp = 0, mainSize = 0, nComp = 0;
	for (var seed = 0; seed < NN; seed++) {
		if (comp[seed]) continue;
		var s0x = seed % Nx, s0r = (seed - s0x) / Nx, s0y = s0r % Ny, s0z = (s0r - s0y) / Ny;
		if (solid(s0x, s0y, s0z)) continue;
		nComp++;
		var head = 0, tail = 0;
		queue[tail++] = seed; comp[seed] = nComp;
		while (head < tail) {
			var q = queue[head++], qx = q % Nx, qr = (q - qx) / Nx, qy = qr % Ny, qz = (qr - qy) / Ny;
			for (var nb = 0; nb < 6; nb++) {
				var nx = qx + (nb === 0) - (nb === 1), ny = qy + (nb === 2) - (nb === 3),
					nz = qz + (nb === 4) - (nb === 5);
				if (solid(nx, ny, nz)) continue;
				var ni = nx + Nx * (ny + Ny * nz);
				if (comp[ni]) continue;
				comp[ni] = nComp; queue[tail++] = ni;
			}
		}
		if (tail > mainSize) { mainSize = tail; mainComp = nComp; }
	}
	var eye = b.scene.activeCamera && b.scene.activeCamera.position;
	if (eye) {
		var ex = Math.floor((eye.x - g.min.x) / vs), ey = Math.floor((eye.y - g.min.y) / vs), ez = Math.floor((eye.z - g.min.z) / vs);
		if (!solid(ex, ey, ez)) mainComp = comp[ex + Nx * (ey + Ny * ez)];
	}
	function free(ix, iy, iz) {
		return !solid(ix, iy, iz) && comp[ix + Nx * (iy + Ny * iz)] === mainComp
			&& !solid(ix + 1, iy, iz) && !solid(ix - 1, iy, iz)
			&& !solid(ix, iy + 1, iz) && !solid(ix, iy - 1, iz)
			&& !solid(ix, iy, iz + 1) && !solid(ix, iy, iz - 1);
	}
	var occ = [];
	for (var iz = 0; iz < Nz; iz++)
		for (var iy = 0; iy < Ny; iy++)
			for (var ix = 0; ix < Nx; ix++)
				if (solid(ix, iy, iz)) occ.push(ix, iy, iz);

	var PX, PY, PZ, active;
	for (;;) {
		PX = Math.ceil(Nx * vs / S) + 1;
		PY = Math.ceil(Ny * vs / S) + 1;
		PZ = Math.ceil(Nz * vs / S) + 1;
		var CX = PX - 1, CY = PY - 1, CZ = PZ - 1;
		var cell = new Uint8Array(CX * CY * CZ);
		for (var k = 0; k < occ.length; k += 3) {
			var cx = Math.min(CX - 1, Math.floor((occ[k] + 0.5) * vs / S));
			var cy = Math.min(CY - 1, Math.floor((occ[k + 1] + 0.5) * vs / S));
			var cz = Math.min(CZ - 1, Math.floor((occ[k + 2] + 0.5) * vs / S));
			cell[cx + CX * (cy + CY * cz)] = 1;
		}
		active = [];
		for (var pz = 0; pz < PZ; pz++)
			for (var py = 0; py < PY; py++)
				for (var px = 0; px < PX; px++) {
					var hit = false;
					for (var z = Math.max(0, pz - 1); z <= Math.min(CZ - 1, pz) && !hit; z++)
						for (var y = Math.max(0, py - 1); y <= Math.min(CY - 1, py) && !hit; y++)
							for (var x = Math.max(0, px - 1); x <= Math.min(CX - 1, px) && !hit; x++)
								if (cell[x + CX * (y + CY * z)]) hit = true;
					if (hit) active.push(px + PX * (py + PY * pz));
				}
		if (active.length <= cap) break;
		S *= 1.15;
	}

	var R = Math.min(8, Math.max(2, Math.ceil(0.5 * S / vs)));
	// A probe must not jump through geometry (e.g. into a vitrine through its glass):
	// walking from the candidate back to the lattice voxel, free -> solid -> free
	// means a wall was crossed. Solid all the way to the end is fine (buried start).
	function reachable(cx, cy, cz, vx, vy, vz) {
		var n = 2 * Math.max(Math.abs(vx - cx), Math.abs(vy - cy), Math.abs(vz - cz));
		var hitSolid = false;
		for (var s = 1; s <= n; s++) {
			var t = s / n;
			var sv = solid(Math.round(cx + (vx - cx) * t), Math.round(cy + (vy - cy) * t),
				Math.round(cz + (vz - cz) * t));
			if (sv) hitSolid = true;
			else if (hitSolid) return false;
		}
		return true;
	}
	function search(vx, vy, vz, wx, wy, wz, ok) {
		if (ok(vx, vy, vz)) return [vx, vy, vz];
		for (var rr = 1; rr <= R; rr++) {
			var best = null, bestD = Infinity;
			for (var dz = -rr; dz <= rr; dz++)
				for (var dy = -rr; dy <= rr; dy++)
					for (var dx = -rr; dx <= rr; dx++) {
						if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) !== rr) continue;
						if (!ok(vx + dx, vy + dy, vz + dz)) continue;
						if (!reachable(vx + dx, vy + dy, vz + dz, vx, vy, vz)) continue;
						var ex = g.min.x + (vx + dx + 0.5) * vs - wx;
						var ey = g.min.y + (vy + dy + 0.5) * vs - wy;
						var ez = g.min.z + (vz + dz + 0.5) * vs - wz;
						var d2 = ex * ex + ey * ey + ez * ez;
						if (d2 < bestD) { bestD = d2; best = [vx + dx, vy + dy, vz + dz]; }
					}
			if (best) return best;
		}
		return null;
	}
	var PW = GI_ATLAS_COLS, rows = Math.ceil(PX * PY * PZ / PW);
	var pos = new Float32Array(PW * rows * 4);   // w = 1 valid probe, 0 = skip
	var valid = [];
	active.forEach(function (i) {
		var px = i % PX, r = (i - px) / PX, py = r % PY, pz = (r - py) / PY;
		var wx = g.min.x + px * S, wy = g.min.y + py * S, wz = g.min.z + pz * S;
		var vx = Math.min(Nx - 1, Math.floor(px * S / vs));
		var vy = Math.min(Ny - 1, Math.floor(py * S / vs));
		var vz = Math.min(Nz - 1, Math.floor(pz * S / vs));
		var best = search(vx, vy, vz, wx, wy, wz, free);
		if (!best) return;
		pos[i * 4] = g.min.x + (best[0] + 0.5) * vs;
		pos[i * 4 + 1] = g.min.y + (best[1] + 0.5) * vs;
		pos[i * 4 + 2] = g.min.z + (best[2] + 0.5) * vs;
		pos[i * 4 + 3] = 1;
		valid.push(i);
	});
	return { S: S, PX: PX, PY: PY, PZ: PZ, PW: PW, rows: rows, pos: pos,
		valid: valid, nActive: active.length };
}

// BVH ray tracing GLSL, shared by the AO and GI shaders. header goes first in the
// shader (extension + FETCH macro); funcs after the precision line.
function _bvhGLSL(eng) {
	var lodOK = eng.webGLVersion > 1 || !!eng.getCaps().textureLOD;
	var lodHeader = (lodOK && eng.webGLVersion < 2) ? "#extension GL_EXT_shader_texture_lod : enable\n" : "";
	var fetch = lodOK ? "#define FETCH(s, uv) texture2DLodEXT(s, uv, 0.0)\n" : "#define FETCH(s, uv) texture2D(s, uv)\n";
	var funcs =
		"uniform sampler2D bvhNodes;\n" +  // 2 texels per node: (min, miss), (max, leaf)
		"uniform sampler2D bvhTris;\n" +   // 4 texels per triangle: v0, e1, e2, front normal
		"uniform vec4 bvhInfo;\n" +        // x = node count, y = node rows, z = triangle rows, w = row width
		"vec4 nodeTexel(float i){\n" +
		"  float row = floor(i / bvhInfo.w);\n" +
		"  return FETCH(bvhNodes, vec2((i - row * bvhInfo.w + 0.5) / bvhInfo.w, (row + 0.5) / bvhInfo.y));\n" +
		"}\n" +
		"vec4 triTexel(float i){\n" +
		"  float row = floor(i / bvhInfo.w);\n" +
		"  return FETCH(bvhTris, vec2((i - row * bvhInfo.w + 0.5) / bvhInfo.w, (row + 0.5) / bvhInfo.z));\n" +
		"}\n" +
		// Ray/box entry distance, or -1 if the box is missed within tmax.
		"float rayBox(vec3 o, vec3 inv, vec3 mn, vec3 mx, float tmax){\n" +
		"  vec3 t0 = (mn - o) * inv, t1 = (mx - o) * inv;\n" +
		"  vec3 lo = min(t0, t1), hi = max(t0, t1);\n" +
		"  float a = max(max(lo.x, lo.y), max(lo.z, 0.0));\n" +
		"  float b = min(min(hi.x, hi.y), min(hi.z, tmax));\n" +
		"  return a <= b ? a : -1.0;\n" +
		"}\n" +
		// Moller-Trumbore, both sides: hit distance in (1e-4, tmax), or -1.
		"float triHit(vec3 o, vec3 d, float ti, float tmax){\n" +
		"  vec3 v0 = triTexel(ti * 4.0).xyz, e1 = triTexel(ti * 4.0 + 1.0).xyz, e2 = triTexel(ti * 4.0 + 2.0).xyz;\n" +
		"  vec3 p = cross(d, e2);\n" +
		"  float det = dot(e1, p);\n" +
		"  if (abs(det) < 1e-12) return -1.0;\n" +
		"  float id = 1.0 / det;\n" +
		"  vec3 s = o - v0;\n" +
		"  float u = dot(s, p) * id;\n" +
		"  if (u < 0.0 || u > 1.0) return -1.0;\n" +
		"  vec3 q = cross(s, e1);\n" +
		"  float v = dot(d, q) * id;\n" +
		"  if (v < 0.0 || u + v > 1.0) return -1.0;\n" +
		"  float t = dot(e2, q) * id;\n" +
		"  return (t > 1e-4 && t < tmax) ? t : -1.0;\n" +
		"}\n" +
		"vec3 invDir(vec3 d){\n" +
		"  return vec3(d.x >= 0.0 ? 1.0 : -1.0, d.y >= 0.0 ? 1.0 : -1.0, d.z >= 0.0 ? 1.0 : -1.0) / max(abs(d), vec3(1e-8));\n" +
		"}\n" +
		// Stackless walk: nodes are in depth-first order, so a node's first child is the
		// next node and 'miss' skips its whole subtree. Mode 0: any hit -> 1.0, none -> 0.0.
		// Mode 1: closest hit -> dot(d, front normal) (> 0: a back face), none -> 0.0.
		// Mode 2: as mode 1, but a small object never counts as a back face.
		"vec2 hitBVH(vec3 o, vec3 d, float tmax, float mode){\n" +
		"  vec3 inv = invDir(d);\n" +
		"  float i = 0.0, best = tmax, bestTri = -1.0;\n" +
		"  for (int it = 0; it < " + GI_BVH_MAX_VISITS + "; it++){\n" +
		"    if (i >= bvhInfo.x) break;\n" +
		"    vec4 A = nodeTexel(i * 2.0), B = nodeTexel(i * 2.0 + 1.0);\n" +
		"    if (rayBox(o, inv, A.xyz, B.xyz, best) < 0.0){ i = A.w; continue; }\n" +
		"    if (B.w < 0.0){ i += 1.0; continue; }\n" +
		"    float st = floor(B.w / 8.0), cnt = B.w - st * 8.0;\n" +
		"    for (int j = 0; j < 4; j++){\n" +
		"      if (float(j) >= cnt) break;\n" +
		"      float t = triHit(o, d, st + float(j), best);\n" +
		"      if (t > 0.0){\n" +
		"        if (mode < 0.5) return vec2(1.0, t);\n" +
		"        best = t; bestTri = st + float(j);\n" +
		"      }\n" +
		"    }\n" +
		"    i = A.w;\n" +
		"  }\n" +
		"  if (mode < 0.5 || bestTri < 0.0) return vec2(0.0, best);\n" +
		"  if (mode > 1.5 && triTexel(bestTri * 4.0).w > 0.5) return vec2(0.0, best);\n" +
		"  return vec2(dot(d, triTexel(bestTri * 4.0 + 3.0).xyz), best);\n" +
		"}\n" +
		"float traceBVH(vec3 o, vec3 d, float tmax, float mode){ return hitBVH(o, d, tmax, mode).x; }\n" +
		// A texel on a seam (wall/wall, wall/floor) can sit just behind the neighbouring
		// surface: its rays all start inside it. Short rays along the surface find that
		// surface's back face; move the point just past the nearest one.
		"vec3 pushOut(vec3 P, vec3 N){\n" +
		"  vec3 t1 = normalize(cross(N, abs(N.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));\n" +
		"  vec3 t2 = cross(N, t1);\n" +
		"  float bt = " + BAKE_PUSH_OUT + ";\n" +
		"  vec3 bd = vec3(0.0);\n" +
		"  for (int r = 0; r < 8; r++){\n" +
		"    float az = float(r) * 0.785398;\n" +
		"    vec3 d = t1 * cos(az) + t2 * sin(az);\n" +
		"    vec2 h = hitBVH(P, d, bt, 1.0);\n" +
		"    if (h.x > 0.0 && h.y < bt){ bt = h.y; bd = d; }\n" +
		"  }\n" +
		"  return P + bd * (bt + 0.01);\n" +
		"}\n";
	return { header: lodHeader + fetch, funcs: funcs };
}

function _ensureGIShaders(scene) {
	var S = BABYLON.Effect.ShadersStore;
	if (S.ovgalGIFragmentShader) return;
	var bvh = _bvhGLSL(scene.getEngine());

	// Apply pass, on the bake's lightmap-space vertex shader.
	S.ovgalGIFragmentShader =
		bvh.header +
		"precision highp float;\n" +
		"varying vec3 vPositionW;\n" +
		"varying vec3 vNormalW;\n" +
		"varying vec2 vUV2;\n" +
		"uniform sampler2D prevTex;\n" +   // direct bake (+ ambient)
		"uniform sampler2D shTex;\n" +     // 4 texels per probe: pre-scaled L1 SH (E/pi)
		"uniform sampler2D probePos;\n" +  // xyz = probe position, w = valid
		"uniform sampler2D aoSampler;\n" + // this lightmap's baked AO (.r = AO, .g = 1)
		"uniform sampler2D giLow;\n" +     // reduced-resolution gather() result, read when giPass = 1
		"uniform float giPass;\n" +        // 0: write gather() to giLow; 1: upsample it and add it to the bake
		"uniform vec4 giParams;\n" +       // x = strength, y = voxel size, z = AO strength, w = 1: indirect only (debug)
		"uniform vec3 probeMin;\n" +
		"uniform vec4 probeN;\n" +         // xyz = lattice counts, w = spacing
		"uniform vec4 probeTex;\n" +       // x = atlas cols, y = rows, z = SH atlas width, w = SH atlas height
		bvh.funcs +
		// Fraction of nr rays (4: aimed at points spread a quarter lattice step around the
		// probe; 1: at the probe) that reach it unblocked. Soft, so probes fade out at
		// silhouettes instead of snapping.
		"float softVisible(vec3 P0, vec3 Q, float nr){\n" +
		"  vec3 d = normalize(Q - P0);\n" +
		"  vec3 t1 = normalize(cross(d, abs(d.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));\n" +
		"  vec3 t2 = cross(d, t1);\n" +
		"  float a = nr > 1.5 ? 0.177 * probeN.w : 0.0;\n" +   // 0.25 * S / sqrt(2) per axis
		"  float v = 0.0;\n" +
		"  for (int r = 0; r < 4; r++){\n" +
		"    float fr = float(r);\n" +
		"    if (fr >= nr) break;\n" +
		"    vec2 sg = vec2(mod(fr, 2.0), floor(fr / 2.0)) * 2.0 - 1.0;\n" +
		"    vec3 off = (t1 * sg.x + t2 * sg.y) * a;\n" +
		// A jittered point behind a wall (probe just outside a curved wall, point
		// inside the room) would let that probe leak in: it must be seen from the probe.
		"    if (a > 0.0 && traceBVH(Q, off / (a * 1.41421), a * 1.41421, 0.0) > 0.0) continue;\n" +
		"    vec3 L = Q + off - P0;\n" +
		"    float dist = length(L);\n" +
		"    v += 1.0 - traceBVH(P0, L / max(dist, 1e-4), dist, 0.0);\n" +
		"  }\n" +
		"  return v / nr;\n" +
		"}\n" +
		// A texel whose hemisphere mostly sees back faces is inside geometry (outer wall
		// faces, floor under a wall, the back of a panel): nothing there to light. Small
		// objects (benches, light tracks) are often not closed, and bury nothing (mode 2).
		"bool insideGeometry(vec3 P0, vec3 N){\n" +
		"  vec3 t1 = normalize(cross(N, abs(N.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));\n" +
		"  vec3 t2 = cross(N, t1);\n" +
		"  float back = 0.0;\n" +
		"  for (int r = 0; r < 8; r++){\n" +
		"    float az = float(r) * 0.785398;\n" +
		"    float el = mod(float(r), 2.0) < 0.5 ? 0.45 : 1.05;\n" +   // ~26 and ~60 degrees up
		"    vec3 d = (t1 * cos(az) + t2 * sin(az)) * cos(el) + N * sin(el);\n" +
		"    if (traceBVH(P0, d, 1000.0, 2.0) > 0.0) back += 1.0;\n" +
		"  }\n" +
		"  return back > 2.5;\n" +
		"}\n" +
		"vec2 atlasRC(float i){\n" +
		"  float row = floor(i / probeTex.x);\n" +
		"  return vec2(i - row * probeTex.x, row);\n" +
		"}\n" +
		// Indirect light at this texel. a = 1, or 0.001 with no light where no probe reaches
		// (inside geometry), so main() can tell buried texels from lit ones.
		"vec4 gather(void){\n" +
		"  vec3 N = normalize(vNormalW);\n" +
		// Probe weights are taken a little off the surface (as before); visibility rays
		// start 1 cm off it, where exact triangles need no further offset.
		"  vec3 P = vPositionW + N * giParams.y * 1.5;\n" +
		"  vec3 P0 = pushOut(vPositionW + N * 0.01, N);\n" +
		"  P += P0 - (vPositionW + N * 0.01);\n" +
		"  bool inside = insideGeometry(P0, N);\n" +
		"  vec3 g = (P - probeMin) / probeN.w;\n" +
		"  vec3 base = clamp(floor(g), vec3(0.0), probeN.xyz - 2.0);\n" +
		"  vec3 f = clamp(g - base, 0.0, 1.0);\n" +
		"  vec3 sum = vec3(0.0);\n" +
		"  float wsum = 0.0;\n" +
		// k < 8: the 8 corners of the cell around P, trilinear. A texel in a
		// wall/ceiling corner can have all 8 behind walls or unplaceable (no light:
		// dark blobs repeating with the lattice); only then, widen to the cell's
		// 4x4x4 neighbourhood, weighted by inverse squared distance.
		"  for (int k = 0; k < 72; k++){\n" +
		"    if (inside || (k == 8 && wsum > 1e-5)) break;\n" +
		"    vec3 o;\n" +
		"    float wd = 1.0;\n" +
		"    if (k < 8){\n" +
		"      float fk = float(k);\n" +
		"      o = vec3(mod(fk, 2.0), mod(floor(fk / 2.0), 2.0), floor(fk / 4.0));\n" +
		"      vec3 tri = mix(1.0 - f, f, o);\n" +
		"      wd = tri.x * tri.y * tri.z;\n" +
		"    } else {\n" +
		"      float q = float(k - 8);\n" +
		"      o = vec3(mod(q, 4.0), mod(floor(q / 4.0), 4.0), floor(q / 16.0)) - 1.0;\n" +
		"      if (o.x >= 0.0 && o.x <= 1.0 && o.y >= 0.0 && o.y <= 1.0 && o.z >= 0.0 && o.z <= 1.0) continue;\n" +
		"    }\n" +
		"    vec3 pc = base + o;\n" +
		"    if (any(lessThan(pc, vec3(0.0))) || any(greaterThan(pc, probeN.xyz - 1.0))) continue;\n" +
		"    float idx = pc.x + probeN.x * (pc.y + probeN.y * pc.z);\n" +
		"    vec2 rc = atlasRC(idx);\n" +
		"    vec4 pp = FETCH(probePos, (rc + 0.5) / probeTex.xy);\n" +
		"    if (pp.w < 0.5) continue;\n" +
		"    vec3 dv = pp.xyz - P;\n" +
		"    if (k >= 8){\n" +
		"      if (dot(dv, N) <= 0.0) continue;\n" +   // behind the receiving surface
		"      wd = 1.0 / max(dot(dv, dv), 0.0625 * probeN.w * probeN.w);\n" +
		"    }\n" +
		"    float wn = dot(normalize(dv), N) * 0.5 + 0.5;\n" +
		"    float w = wd * (wn * wn + 0.2);\n" +
		"    if (w < 1e-5) continue;\n" +
		"    float vis = softVisible(P0, pp.xyz, k < 8 ? 4.0 : 1.0);\n" +
		"    if (vis < 0.01) continue;\n" +
		"    w *= vis;\n" +
		"    float sx = rc.x * 4.0 + 0.5, sv = (rc.y + 0.5) / probeTex.w;\n" +
		"    vec3 c0 = FETCH(shTex, vec2(sx / probeTex.z, sv)).rgb;\n" +
		"    vec3 c1 = FETCH(shTex, vec2((sx + 1.0) / probeTex.z, sv)).rgb;\n" +
		"    vec3 c2 = FETCH(shTex, vec2((sx + 2.0) / probeTex.z, sv)).rgb;\n" +
		"    vec3 c3 = FETCH(shTex, vec2((sx + 3.0) / probeTex.z, sv)).rgb;\n" +
		"    sum += w * (c0 + c1 * N.y + c2 * N.z + c3 * N.x);\n" +
		"    wsum += w;\n" +
		"  }\n" +
		"  return wsum > 1e-5 ? vec4(max(sum / wsum, vec3(0.0)), 1.0) : vec4(0.0, 0.0, 0.0, 0.001);\n" +
		"}\n" +
		"void main(void){\n" +
		"  vec4 lo = texture2D(giLow, vUV2);\n" +
		"  vec2 ao2 = texture2D(aoSampler, vUV2).rg;\n" +
		"  vec3 direct = texture2D(prevTex, vUV2).rgb;\n" +
		// Only the smooth interior is upsampled. Where the small map mixes lit texels with
		// uncovered or buried ones (island borders, contact edges), trace at full resolution.
		// One gather() call site: it is inlined, and a second one doubles the compile time.
		"  if (giPass < 0.5 || (lo.a < 0.99 && abs(lo.a - 0.001) > 0.0001)) lo = gather();\n" +
		"  if (giPass < 0.5){ gl_FragColor = lo; return; }\n" +
		"  vec3 ind = lo.rgb / lo.a;\n" +
		// Probes are too coarse for contact shadow: darken by the baked AO, as the
		// bake does its ambient seed, so the bounce doesn't wash corners flat.
		"  float ao = ao2.y > 0.0 ? clamp(ao2.x / ao2.y, 0.0, 1.0) : 1.0;\n" +
		"  ind *= mix(1.0, ao, giParams.z);\n" +
		"  if (giParams.w > 0.5) direct = vec3(0.0);\n" +
		"  gl_FragColor = vec4(direct + ind * giParams.x, 1.0);\n" +
		"}\n";
}

// SH projection of one captured cube into its probe's 4 atlas texels. The quad is
// squeezed onto those texels (shRect, NDC), so no per-probe viewport is needed.
// Texel c of the probe stores coefficient c, pre-scaled so the apply pass reads
// irradiance / pi directly: E/pi = sum A_l/pi * L_lm * Y_lm(N), with the Y_lm(N) basis
// constant folded in: 0.282095^2 for L0, (2/3)*0.488603^2 * (y, z, x) for L1.
var GI_SH_VERTEX =
	"precision highp float;\n" +
	"attribute vec2 position;\n" +
	"uniform vec4 shRect;\n" +
	"void main(void){\n" +
	"  gl_Position = vec4(shRect.xy + (position * 0.5 + 0.5) * shRect.zw, 0.0, 1.0);\n" +
	"}\n";
var GI_SH_FRAGMENT =
	"precision highp float;\n" +
	"uniform samplerCube cubeSampler;\n" +
	"uniform float shX;\n" +   // first atlas column of this probe
	"vec3 faceDir(int f, float u, float v){\n" +
	"  if (f == 0) return vec3(1.0, u, v);\n" +
	"  if (f == 1) return vec3(-1.0, u, v);\n" +
	"  if (f == 2) return vec3(u, 1.0, v);\n" +
	"  if (f == 3) return vec3(u, -1.0, v);\n" +
	"  if (f == 4) return vec3(u, v, 1.0);\n" +
	"  return vec3(u, v, -1.0);\n" +
	"}\n" +
	"void main(void){\n" +
	"  float c = floor(gl_FragCoord.x - shX);\n" +
	"  vec4 sel = vec4(c < 0.5 ? 1.0 : 0.0, abs(c - 1.0) < 0.5 ? 1.0 : 0.0,\n" +
	"                  abs(c - 2.0) < 0.5 ? 1.0 : 0.0, c > 2.5 ? 1.0 : 0.0);\n" +
	"  vec3 acc = vec3(0.0);\n" +
	"  float wsum = 0.0;\n" +
	"  for (int f = 0; f < 6; f++){\n" +
	"    for (int j = 0; j < 16; j++){\n" +
	"      for (int i = 0; i < 16; i++){\n" +
	"        float u = (float(i) + 0.5) / 8.0 - 1.0;\n" +
	"        float v = (float(j) + 0.5) / 8.0 - 1.0;\n" +
	"        float q = 1.0 + u * u + v * v;\n" +
	"        float w = 1.0 / (q * sqrt(q));\n" +   // solid angle of the texel
	"        vec3 d = normalize(faceDir(f, u, v));\n" +
	"        float y = dot(sel, vec4(0.0795775, 0.1591549 * d.y, 0.1591549 * d.z, 0.1591549 * d.x));\n" +
	"        acc += textureCube(cubeSampler, vec3(d.x, -d.y, d.z)).rgb * (w * y);\n" +   // probe cube is Y-mirrored (+Y face looks down)
	"        wsum += w;\n" +
	"      }\n" +
	"    }\n" +
	"  }\n" +
	"  gl_FragColor = vec4(acc * (12.566371 / wsum), 1.0);\n" +
	"}\n";

// 1 for every triangle of a small object, 0 for walls, panels, floors. Triangles sharing a
// corner (to 1 mm) are one object; it is small when its box is under GI_SMALL_OBJECT in two
// of the three directions, so a long bench or light track counts and a panel does not.
var GI_SMALL_OBJECT = 1.0;   // m
function _bakeSmallObjects(tris) {
	var parent = [], ids = new Map();
	function root(i) { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; }
	function corner(x, y, z) {
		var k = Math.round(x * 1000) + ',' + Math.round(y * 1000) + ',' + Math.round(z * 1000), i = ids.get(k);
		if (i === undefined) { i = parent.length; parent.push(i); ids.set(k, i); }
		return i;
	}
	var first = tris.map(function (q) {
		var i = corner(q[0], q[1], q[2]);
		parent[root(corner(q[0] + q[3], q[1] + q[4], q[2] + q[5]))] = root(i);
		parent[root(corner(q[0] + q[6], q[1] + q[7], q[2] + q[8]))] = root(i);
		return i;
	});
	var boxes = {};
	tris.forEach(function (q, t) {
		var o = root(first[t]), b = boxes[o] || (boxes[o] = [1e30, 1e30, 1e30, -1e30, -1e30, -1e30]);
		for (var k = 0; k < 3; k++) {
			b[k] = Math.min(b[k], q[k], q[k] + q[3 + k], q[k] + q[6 + k]);
			b[3 + k] = Math.max(b[3 + k], q[k], q[k] + q[3 + k], q[k] + q[6 + k]);
		}
	});
	return tris.map(function (q, t) {
		var b = boxes[root(first[t])];
		var size = [b[3] - b[0], b[4] - b[1], b[5] - b[2]].sort(function (x, y) { return x - y; });
		return size[1] < GI_SMALL_OBJECT ? 1 : 0;
	});
}

// Triangle BVH of every bake occluder, for the GI visibility rays (exact, so no
// voxel staircase to tunnel through). Flattened depth-first with skip links: a
// node's first child is the next node, `miss` jumps past its subtree, so the
// shader walks it without a stack (WebGL1). Each triangle's front side follows
// its vertex normals (exported materials are double-sided, winding is not trusted).
// Splits minimise the surface area heuristic (SAH): halving by triangle count put walls
// and tiny fixture parts in the same boxes, and rays opened 3-5x more of them.
// Textures, RGBA float, GI_BVH_TEX_W texels per row:
//   nodes: 2 texels — (min.xyz, miss), (max.xyz, leaf); leaf = -1 inner, else start*8 + count
//   tris:  4 texels — (v0, small object), e1 = v1 - v0, e2 = v2 - v0, front normal
function _bakeBuildBVH(scene) {
	var tris = [];
	var a = new BABYLON.Vector3(), c = new BABYLON.Vector3(), d = new BABYLON.Vector3(), nt = new BABYLON.Vector3();
	// Alpha-blended meshes (logo decals) are mostly see-through: as solid triangles they
	// would cut the wall behind them off from every probe.
	scene.meshes.filter(function (m) {
		return _isBakeOccluder(m) && !(m.material && m.material.needAlphaBlending && m.material.needAlphaBlending());
	}).forEach(function (m) {
		var pos = m.getVerticesData(BABYLON.VertexBuffer.PositionKind);
		var nor = m.getVerticesData(BABYLON.VertexBuffer.NormalKind);
		var idx = m.getIndices();
		if (!pos || !idx) return;
		var wm = m.computeWorldMatrix(true);
		for (var t = 0; t + 2 < idx.length; t += 3) {
			var i0 = idx[t] * 3, i1 = idx[t + 1] * 3, i2 = idx[t + 2] * 3;
			BABYLON.Vector3.TransformCoordinatesFromFloatsToRef(pos[i0], pos[i0 + 1], pos[i0 + 2], wm, a);
			BABYLON.Vector3.TransformCoordinatesFromFloatsToRef(pos[i1], pos[i1 + 1], pos[i1 + 2], wm, c);
			BABYLON.Vector3.TransformCoordinatesFromFloatsToRef(pos[i2], pos[i2 + 1], pos[i2 + 2], wm, d);
			var e1x = c.x - a.x, e1y = c.y - a.y, e1z = c.z - a.z;
			var e2x = d.x - a.x, e2y = d.y - a.y, e2z = d.z - a.z;
			var fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
			var fl = Math.sqrt(fx * fx + fy * fy + fz * fz);
			if (fl < 1e-12) continue;
			fx /= fl; fy /= fl; fz /= fl;
			if (nor) {
				BABYLON.Vector3.TransformNormalFromFloatsToRef(
					nor[i0] + nor[i1] + nor[i2], nor[i0 + 1] + nor[i1 + 1] + nor[i2 + 1],
					nor[i0 + 2] + nor[i1 + 2] + nor[i2 + 2], wm, nt);
				if (fx * nt.x + fy * nt.y + fz * nt.z < 0) { fx = -fx; fy = -fy; fz = -fz; }
			}
			tris.push([a.x, a.y, a.z, e1x, e1y, e1z, e2x, e2y, e2z, fx, fy, fz]);
		}
	});
	var nT = tris.length;
	if (!nT) return null;
	var small = _bakeSmallObjects(tris);
	var cen = new Float32Array(nT * 3), bmin = new Float32Array(nT * 3), bmax = new Float32Array(nT * 3);
	tris.forEach(function (q, i) {
		for (var k = 0; k < 3; k++) {
			var v0 = q[k], v1 = q[k] + q[3 + k], v2 = q[k] + q[6 + k];
			bmin[i * 3 + k] = Math.min(v0, v1, v2);
			bmax[i * 3 + k] = Math.max(v0, v1, v2);
			cen[i * 3 + k] = (v0 + v1 + v2) / 3;
		}
	});
	var ids = new Int32Array(nT);
	for (var i = 0; i < nT; i++) ids[i] = i;
	var triArea = tris.map(function (q) {
		return Math.hypot(q[4] * q[8] - q[5] * q[7], q[5] * q[6] - q[3] * q[8], q[3] * q[7] - q[4] * q[6]) / 2;
	});
	var BINS = 16;
	function emptyBox() { return { n: 0, mn: [1e30, 1e30, 1e30], mx: [-1e30, -1e30, -1e30] }; }
	function growBox(b, n, mn, mx, o) {
		b.n += n;
		for (var k = 0; k < 3; k++) {
			b.mn[k] = Math.min(b.mn[k], mn[o + k]);
			b.mx[k] = Math.max(b.mx[k], mx[o + k]);
		}
	}
	function halfArea(b) {
		var x = b.mx[0] - b.mn[0], y = b.mx[1] - b.mn[1], z = b.mx[2] - b.mn[2];
		return x * y + y * z + z * x;
	}
	// Cheapest split of ids[lo..hi) by binned SAH, or null if every centroid coincides.
	// cost = child area * triangle count, summed; right(t) tells which side t goes to.
	function bestSplit(lo, hi, cmn, cmx) {
		var best = null;
		for (var ax = 0; ax < 3; ax++) {
			var ext = cmx[ax] - cmn[ax];
			if (ext < 1e-9) continue;
			var bins = [], rightCost = [], i, b;
			for (b = 0; b < BINS; b++) bins.push(emptyBox());
			for (i = lo; i < hi; i++) {
				b = Math.min(BINS - 1, Math.floor((cen[ids[i] * 3 + ax] - cmn[ax]) / ext * BINS));
				growBox(bins[b], 1, bmin, bmax, ids[i] * 3);
			}
			var acc = emptyBox();
			for (b = BINS - 1; b > 0; b--) {
				growBox(acc, bins[b].n, bins[b].mn, bins[b].mx, 0);
				rightCost[b] = acc.n ? halfArea(acc) * acc.n : 0;
			}
			acc = emptyBox();
			for (b = 0; b < BINS - 1; b++) {
				growBox(acc, bins[b].n, bins[b].mn, bins[b].mx, 0);
				if (!acc.n || acc.n === hi - lo) continue;
				var cost = halfArea(acc) * acc.n + rightCost[b + 1];
				if (!best || cost < best.cost) best = { cost: cost, ax: ax, bin: b, min: cmn[ax], ext: ext };
			}
		}
		return best;
	}
	var nodes = [];
	function build(lo, hi) {
		var node = { mn: [1e30, 1e30, 1e30], mx: [-1e30, -1e30, -1e30], leaf: -1, miss: 0 };
		var cmn = [1e30, 1e30, 1e30], cmx = [-1e30, -1e30, -1e30];
		for (var i = lo; i < hi; i++) {
			var t = ids[i];
			for (var k = 0; k < 3; k++) {
				node.mn[k] = Math.min(node.mn[k], bmin[t * 3 + k]);
				node.mx[k] = Math.max(node.mx[k], bmax[t * 3 + k]);
				cmn[k] = Math.min(cmn[k], cen[t * 3 + k]);
				cmx[k] = Math.max(cmx[k], cen[t * 3 + k]);
			}
		}
		nodes.push(node);
		var part = Array.prototype.slice.call(ids, lo, hi);
		var sp = hi - lo > 1 ? bestSplit(lo, hi, cmn, cmx) : null;
		// A leaf holds at most 4 triangles (the shader's loop); smaller groups still split
		// when opening two more boxes costs less than testing every triangle.
		if (hi - lo <= 4 && !(sp && 2 + sp.cost / Math.max(halfArea(node), 1e-9) < hi - lo)) {
			ids.set(part.sort(function (p, q) { return triArea[q] - triArea[p]; }), lo);
			node.leaf = lo * 8 + (hi - lo);
		} else {
			var mid = (lo + hi) >> 1;
			if (sp) {
				var L = [], R = [], areaL = 0, areaR = 0;
				part.forEach(function (t) {
					var b = Math.min(BINS - 1, Math.floor((cen[t * 3 + sp.ax] - sp.min) / sp.ext * BINS));
					if (b <= sp.bin) { L.push(t); areaL += triArea[t]; }
					else { R.push(t); areaR += triArea[t]; }
				});
				// Visit the side with more surface first: visibility rays stop at any hit.
				if (areaR > areaL) { var swap = L; L = R; R = swap; }
				ids.set(L.concat(R), lo);
				mid = lo + L.length;
			}
			build(lo, mid);
			build(mid, hi);
		}
		node.miss = nodes.length;
	}
	build(0, nT);
	var TW = GI_BVH_TEX_W;
	var nodeRows = Math.ceil(nodes.length * 2 / TW), triRows = Math.ceil(nT * 4 / TW);
	var maxTex = scene.getEngine().getCaps().maxTextureSize || 4096;
	if (nodeRows > maxTex || triRows > maxTex) return null;
	var nd = new Float32Array(nodeRows * TW * 4);
	nodes.forEach(function (n, i) {
		nd.set([n.mn[0], n.mn[1], n.mn[2], n.miss, n.mx[0], n.mx[1], n.mx[2], n.leaf], i * 8);
	});
	var td = new Float32Array(triRows * TW * 4);
	for (var j = 0; j < nT; j++) {
		var q = tris[ids[j]];
		td.set([q[0], q[1], q[2], small[ids[j]], q[3], q[4], q[5], 0, q[6], q[7], q[8], 0, q[9], q[10], q[11], 0], j * 16);
	}
	function tex(data, rows) {
		var t = new BABYLON.RawTexture(data, TW, rows, BABYLON.Constants.TEXTUREFORMAT_RGBA, scene,
			false, false, BABYLON.Texture.NEAREST_SAMPLINGMODE, BABYLON.Constants.TEXTURETYPE_FLOAT);
		t.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
		t.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
		return t;
	}
	return {
		nodeTex: tex(nd, nodeRows), triTex: tex(td, triRows),
		info: new BABYLON.Vector4(nodes.length, nodeRows, triRows, TW),
		tris: nT, nodes: nodes.length
	};
}

// Build GI resources and compile everything the capture and apply passes render
// with. Leaves b.gi.ready false (GI skipped) on any missing capability.
async function _giPrepare(scene, yieldFn) {
	var b = _ovgal_bake;
	if (!GI_MODE || !b.aoGrid || !b.aoGridData || !b.baked.length) return;
	var engine = scene.getEngine();
	var caps = engine.getCaps();
	if (!caps.textureFloat || !caps.textureHalfFloatRender) {
		console.warn("GI: no float texture / half-float render support — skipped");
		return;
	}
	_ensureGIShaders(scene);
	if (!b.giMat) {
		b.giMat = new BABYLON.ShaderMaterial("ovgalGI", scene,
			{ vertex: "ovgalBake", fragment: "ovgalGI" },
			{
				attributes: ["position", "normal", "uv2"],
				uniforms: ["world", "giPass", "giParams", "probeMin", "probeN", "probeTex", "bvhInfo"],
				samplers: ["prevTex", "giLow", "shTex", "probePos", "aoSampler", "bvhNodes", "bvhTris"]
			});
		b.giMat.backFaceCulling = false;
	}
	if (!b.bvh) {
		console.warn("GI: no occluder triangles or BVH over the texture limit — skipped");
		return;
	}
	if (!b.gi) {
		var bvh = b.bvh;
		var gi = _giPlaceProbes();
		gi.posTex = new BABYLON.RawTexture(gi.pos, gi.PW, gi.rows,
			BABYLON.Constants.TEXTUREFORMAT_RGBA, scene, false, false,
			BABYLON.Texture.NEAREST_SAMPLINGMODE, BABYLON.Constants.TEXTURETYPE_FLOAT);
		gi.shRTT = new BABYLON.RenderTargetTexture("ovgalGISH",
			{ width: gi.PW * 4, height: gi.rows }, scene, false, true,
			BABYLON.Constants.TEXTURETYPE_HALF_FLOAT, false,
			BABYLON.Texture.NEAREST_SAMPLINGMODE, false);
		[gi.posTex, gi.shRTT].forEach(function (t) {
			t.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
			t.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
		});
		gi.renderer = new BABYLON.EffectRenderer(engine);
		gi.wrapper = new BABYLON.EffectWrapper({
			engine: engine, name: "ovgalGISH",
			vertexShader: GI_SH_VERTEX, fragmentShader: GI_SH_FRAGMENT,
			attributeNames: ["position"], uniformNames: ["shRect", "shX"],
			samplerNames: ["cubeSampler"]
		});
		gi.wrapper.onApplyObservable.add(function () {
			var eff = gi.wrapper.effect, c = gi.cur;
			eff.setTexture("cubeSampler", gi.probe.cubeTexture);
			eff.setVector4("shRect", c.rect);
			eff.setFloat("shX", c.x);
		});
		gi.ready = false;
		b.gi = gi;
		var g = b.aoGrid;
		console.log("GI: " + gi.valid.length + " probe(s) of " + gi.nActive + " active, lattice "
			+ gi.PX + "x" + gi.PY + "x" + gi.PZ + " @ " + gi.S.toFixed(2) + "m (voxel "
			+ g.vs.toFixed(3) + "m), " + GI_MODE + " bounce(s), BVH " + bvh.tris + " tris / " + bvh.nodes + " nodes");
	}
	var gi2 = b.gi;
	if (!gi2.valid.length) return;
	// Every material the capture renders, plus the apply shader.
	var seen = [], jobs = [b.giMat.forceCompilationAsync(b.baked[0].mesh)];
	b.baked.forEach(function (it) {
		var mat = it.mesh.material;
		if (!mat || seen.indexOf(mat) !== -1) return;
		seen.push(mat);
		jobs.push(mat.forceCompilationAsync(it.mesh));
	});
	await Promise.all(jobs);
	for (var t = 0; t < 600 && !(gi2.wrapper.effect && gi2.wrapper.effect.isReady()); t++) await yieldFn();
	gi2.ready = !!(gi2.wrapper.effect && gi2.wrapper.effect.isReady());
	if (!gi2.ready) console.warn("GI: SH shader never compiled — skipped");
}

function _giReady() {
	var b = _ovgal_bake;
	return !!(GI_MODE && b.gi && b.gi.ready && b.gi.valid.length);
}

// One reused capture probe over the baked room only: no artworks, no emitters.
function _giBegin() {
	var b = _ovgal_bake, gi = b.gi, g = b.aoGrid, m = b.giMat;
	var rp = new BABYLON.ReflectionProbe("ovgalGIProbe", GI_CUBE, b.scene, false, true);
	// Small props (< GI_MIN_AREA m² of lightmap) are invisible at 16² faces but cost
	// a draw per face per probe; leave them out of the capture.
	var cap = b.baked.filter(function (it) { return it.lm.area >= GI_MIN_AREA; });
	rp.cubeTexture.renderList = cap.map(function (it) { return it.mesh; });
	// Live meshes draw with their full node material; the probe only needs albedo x
	// lightmap, so give them the cheap display shader for the capture.
	gi.capMats = [];
	gi.capReady = [];   // awaited by the caller: an uncompiled material is skipped by the cube
	cap.forEach(function (it) {
		if (!it.live || !it.lm.liveLM) return;
		var v = _makeDisplayView(it.mesh, it.orig, it.lm, it.lm.liveLM);
		rp.cubeTexture.setMaterialForRendering(it.mesh, v);
		gi.capMats.push(v);
		gi.capReady.push(v.forceCompilationAsync(it.mesh));
	});
	rp.cubeTexture.clearColor = new BABYLON.Color4(0, 0, 0, 1);
	gi.probe = rp;
	m.setVector4("giParams", new BABYLON.Vector4(GI_STRENGTH, g.vs, b.aoStrength, GI_DEBUG ? 1 : 0));
	m.setVector3("probeMin", new BABYLON.Vector3(g.min.x, g.min.y, g.min.z));
	m.setVector4("probeN", new BABYLON.Vector4(gi.PX, gi.PY, gi.PZ, gi.S));
	m.setVector4("probeTex", new BABYLON.Vector4(gi.PW, gi.rows, gi.PW * 4, gi.rows));
	m.setVector4("bvhInfo", b.bvh.info);
	m.setTexture("bvhNodes", b.bvh.nodeTex);
	m.setTexture("bvhTris", b.bvh.triTex);
	m.setTexture("shTex", gi.shRTT);
	m.setTexture("probePos", gi.posTex);
}

// Point every view at the bake the probes should see: direct (bounce 0), then
// the previous bounce's result.
function _giPointViews(bounce) {
	var b = _ovgal_bake;
	var F = b.passes.length % 2;
	var idx = bounce === 0 ? F : 1 - F;
	var done = [];
	b.baked.forEach(function (it) {
		var buf = it.lm.buffers[idx];
		if (!it.live) { it.view.setTexture("lightSampler", buf); return; }
		if (done.indexOf(it.lm) !== -1) return;
		done.push(it.lm);
		it.lm.liveLM.setTexture("lightSampler", buf);
		it.lm.liveLM.render();
	});
}

// Capture valid probe n and project it into its 4 SH atlas texels.
function _giCaptureProbe(n) {
	var gi = _ovgal_bake.gi, i = gi.valid[n];
	gi.probe.position.set(gi.pos[i * 4], gi.pos[i * 4 + 1], gi.pos[i * 4 + 2]);
	gi.probe.cubeTexture.render();
	var col = i % gi.PW, row = (i - col) / gi.PW, W = gi.PW * 4, H = gi.rows;
	gi.cur = { x: col * 4, rect: new BABYLON.Vector4(col * 4 / W * 2 - 1, row / H * 2 - 1, 8 / W, 2 / H) };
	gi.renderer.render(gi.wrapper, gi.shRTT);
}

// Render the GI material into one target in scissored GI_TILE² tiles: a whole 1024²
// map of traced texels is 2-3 s of GPU work on an integrated GPU, past the driver's
// reset limit (lost context). Each tile is waited on, so a frame holds ~GI_FRAME_MS
// of GPU work before yieldFn lets the page paint.
async function _giRenderTiled(out, engine, yieldFn, onFrac) {
	var size = out.getSize();
	var t0 = performance.now();
	var tiles = Math.ceil(size.width / GI_TILE) * Math.ceil(size.height / GI_TILE), tile = 0;
	for (var y = 0; y < size.height; y += GI_TILE) {
		for (var x = 0; x < size.width; x += GI_TILE) {
			engine.enableScissor(x, y, Math.min(GI_TILE, size.width - x), Math.min(GI_TILE, size.height - y));
			out.render();
			engine.disableScissor();
			_bakeGpuSync(engine);
			tile++;
			if (performance.now() - t0 > GI_FRAME_MS) {
				onFrac(tile / tiles);
				await yieldFn();
				t0 = performance.now();
			}
		}
	}
}

// buffers[F] + gathered indirect -> buffers[1 - F], for one lightmap: trace the
// indirect light into a small temporary map, then upsample it onto the direct bake.
async function _giApply(lm, engine, yieldFn, onFrac) {
	var b = _ovgal_bake, m = b.giMat;
	var F = b.passes.length % 2;
	var out = lm.buffers[1 - F];
	var lowSize = Math.min(lm.size, Math.max(GI_MIN_SIZE, lm.size / GI_DOWNSCALE));
	var low = new BABYLON.RenderTargetTexture("bakeGIRTT_" + lm.name, lowSize, b.scene,
		false, true, BABYLON.Constants.TEXTURETYPE_HALF_FLOAT);
	low.wrapU = BABYLON.Texture.CLAMP_ADDRESSMODE;
	low.wrapV = BABYLON.Texture.CLAMP_ADDRESSMODE;
	low.clearColor = new BABYLON.Color4(0, 0, 0, 0);
	low.renderList = lm.meshes.slice();
	lm.meshes.forEach(function (mesh) {
		low.setMaterialForRendering(mesh, m);
		out.setMaterialForRendering(mesh, m);
	});
	m.setTexture("prevTex", lm.buffers[F]);
	m.setTexture("aoSampler", lm.aoBuffer);
	m.setTexture("giLow", lm.aoBuffer);   // unused in pass 0; must not be the map being written
	m.setFloat("giPass", 0);
	await _giRenderTiled(low, engine, yieldFn, function (f) { onFrac(f / 2); });
	m.setTexture("giLow", low);
	m.setFloat("giPass", 1);
	await _giRenderTiled(out, engine, yieldFn, function (f) { onFrac(0.5 + f / 2); });
	lm.meshes.forEach(function (mesh) { out.setMaterialForRendering(mesh, b.material); });
	low.dispose();
	b.giParity = 1;
}

function _giEnd() {
	var gi = _ovgal_bake.gi;
	if (gi.probe) { gi.probe.dispose(); gi.probe = null; }
	if (gi.capMats) { gi.capMats.forEach(function (m) { m.dispose(); }); gi.capMats = null; }
}

function _giDispose() {
	var b = _ovgal_bake;
	if (!b || !b.gi) return;
	var gi = b.gi;
	if (gi.probe) gi.probe.dispose();
	gi.posTex.dispose();
	gi.shRTT.dispose();
	gi.wrapper.dispose();
	gi.renderer.dispose();
	b.gi = null;
}

// Flat live floors get a planar mirror, re-rendered every frame from the reflected
// camera. Live meshes at the same height share one mirror.
var MIRROR_SIZE = 1024;
var MIRROR_GLOW_BOOST = 20;    // BJS_glow emitters drawn this bright in the mirror only

// True when every vertex normal points straight up: a flat floor.
function _isFlatFloor(mesh) {
	var n = mesh.getVerticesData(BABYLON.VertexBuffer.NormalKind);
	if (!n || !n.length) return false;
	var wm = mesh.computeWorldMatrix(true), v = new BABYLON.Vector3();
	for (var i = 0; i < n.length; i += 3) {
		BABYLON.Vector3.TransformNormalFromFloatsToRef(n[i], n[i + 1], n[i + 2], wm, v);
		if (v.normalize().y < 0.99) return false;
	}
	return true;
}

// Flat white material for BJS_glow emitters in the mirror. The mirror is half-float
// and this writes MIRROR_GLOW_BOOST, so after the floor's dim reflection factor the
// fixture discs still read as bright points. Standard/PBR materials clamp at 1.
function _makeGlowBoost(scene) {
	var S = BABYLON.Effect.ShadersStore;
	S.ovgalGlowBoostVertexShader = "precision highp float;\nattribute vec3 position;\n" +
		"uniform mat4 world;\nuniform mat4 viewProjection;\n" +
		"void main(void){ gl_Position = viewProjection * world * vec4(position, 1.0); }\n";
	S.ovgalGlowBoostFragmentShader = "precision highp float;\nuniform float k;\n" +
		"void main(void){ gl_FragColor = vec4(vec3(k), 1.0); }\n";
	var m = new BABYLON.ShaderMaterial("ovgalGlowBoost", scene, "ovgalGlowBoost",
		{ attributes: ["position"], uniforms: ["world", "viewProjection", "k"] });
	m.setFloat("k", MIRROR_GLOW_BOOST);
	m.backFaceCulling = false;
	return m;
}

// The PBR block does not blur a planar mirror by roughness, so the mirror does it:
// blur kernel (mirror px) = roughness x MIRROR_BLUR_PER_ROUGHNESS. Only a constant
// roughness Input can be read; a textured roughness gives a sharp mirror.
var MIRROR_BLUR_PER_ROUGHNESS = 128;
function _mirrorBlur(mat) {
	var pbr = mat.getBlockByName("PBRMetallicRoughness") ||
		mat.attachedBlocks.find(function (b) { return b.getClassName() === "PBRMetallicRoughnessBlock"; });
	var src = pbr && pbr.roughness && pbr.roughness.connectedPoint && pbr.roughness.connectedPoint.ownerBlock;
	var r = (src && typeof src.value === "number") ? src.value : 0;
	return Math.round(Math.min(1, Math.max(0, r)) * MIRROR_BLUR_PER_ROUGHNESS);
}

function _makeFloorMirror(scene, y, renderList, glow, boost, blur) {
	var mir = new BABYLON.MirrorTexture("ovgalMirror", MIRROR_SIZE, scene, true,
		BABYLON.Constants.TEXTURETYPE_HALF_FLOAT);
	mir.mirrorPlane = new BABYLON.Plane(0, -1, 0, y);
	mir.blurKernel = blur;
	mir.renderList = renderList;
	glow.forEach(function (g) { mir.setMaterialForRendering(g, boost); });
	// Not picked up through the material alone: without this it never renders.
	scene.customRenderTargets.push(mir);
	return mir;
}

/**
 * Reflections for a room that has live materials: flat live floors get a planar
 * mirror (shared per height); other live meshes get no reflection texture. Call
 * after the bake commits and the artworks are hung. A room with no live floor
 * creates nothing. Mirrors live until resetLightmapBakeCache.
 */
function setupLiveReflections() {
	var b = _ovgal_bake;
	if (!b || !b.scene || !b.baked) return;
	var live = b.baked.filter(function (it) { return it.live && !it.model; });
	if (!live.length) return;
	var scene = b.scene;
	var liveMeshes = live.map(function (it) { return it.mesh; });

	if (!b.mirrors) {
		b.mirrors = {};
		// Everything the visitor can see, door labels and plaques included.
		var visible = scene.meshes.filter(function (m) {
			return _isBakeableMesh(m) && m.isEnabled() && liveMeshes.indexOf(m) === -1;
		});
		var glow = visible.filter(function (m) { return m.material && /BJS_glow$/.test(m.material.name); });
		live.forEach(function (it) {
			if (!_isFlatFloor(it.mesh)) return;
			if (!b.glowBoost) b.glowBoost = _makeGlowBoost(scene);
			var y = it.mesh.getBoundingInfo().boundingBox.maximumWorld.y, key = y.toFixed(2);
			if (!b.mirrors[key]) b.mirrors[key] = _makeFloorMirror(scene, y, visible, glow, b.glowBoost,
				it.liveMat.ovgalMirrorBlur);
			it.mirror = b.mirrors[key];
		});
	}
	console.log("Reflections: " + Object.keys(b.mirrors).length + " floor mirror(s), " + live.length + " live mesh(es)");

	live.forEach(function (it) {
		if (!it.mirror) return;
		it.liveMat.attachedBlocks.forEach(function (blk) {
			if (blk.getClassName() === "ReflectionBlock") blk.texture = it.mirror;
		});
		// A dirty flag is not enough: the graph was built with no reflection
		// texture, so it must be rebuilt to emit the reflection path.
		it.liveMat.build();
	});
}

/**
 * Bakes a startup UV2 lightmap from the scene's spot lights. Runs by default
 * for every template gallery (the v4 _B contract disables the runtime lights,
 * so the lightmap IS the lighting). Call after meshes + materials are loaded
 * (alongside the splash / shadow setup), before material freeze.
 * @param {BABYLON.Scene} scene
 */
// Bake profiling. GPU work is asynchronous, so each phase boundary forces the GPU to
// finish (1-pixel readback) before reading the clock; otherwise a phase would only
// measure command submission. ?bakeprofile=1 also splits shadow-map renders from
// accumulation and lists the slowest meshes. Off by default: the syncs cost time.
var BAKE_PROFILE = /[?&]bakeprofile=1\b/.test(location.search);
var _bakeSyncPx = new Uint8Array(4);

// Per-render GPU timing for ?bakeprofile. Brackets each render with a TIME_ELAPSED
// query, which doesn't stall the pipeline (a GPU sync per render inflated accumulate
// ~2.5x). Where the extension is missing (WebGL1, most non-Chromium browsers) it
// falls back to that sync, and the log says so. One query is open at a time:
// begin/end must not nest.
function _bakeProfiler(engine) {
	var gl = engine && engine._gl;
	var ext = (gl && engine.webGLVersion > 1) ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null;
	var pending = [], totals = {}, cur = null, t0 = 0;
	return {
		method: ext ? "GPU timer queries" : "GPU sync per render (inflated)",
		begin: function (key) {
			cur = { key: key };
			if (ext) { cur.q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, cur.q); }
			else { _bakeGpuSync(engine); t0 = performance.now(); }
		},
		end: function () {
			if (ext) { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(cur); }
			else { _bakeGpuSync(engine); totals[cur.key] = (totals[cur.key] || 0) + performance.now() - t0; }
			cur = null;
		},
		// Query results only arrive after control returns to the event loop, so poll
		// across frames. Resolves to { key: ms }, or null if the timings are unusable.
		collect: async function (yieldFn) {
			for (var tries = 0; pending.length && tries < 120; tries++) {
				pending = pending.filter(function (p) {
					if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) return true;
					totals[p.key] = (totals[p.key] || 0) + gl.getQueryParameter(p.q, gl.QUERY_RESULT) / 1e6;
					gl.deleteQuery(p.q);
					return false;
				});
				if (pending.length) await yieldFn();
			}
			if (pending.length) {
				console.warn("Lightmap bake profile: " + pending.length + " timer queries never resolved");
				pending.forEach(function (p) { gl.deleteQuery(p.q); });
				return null;
			}
			if (ext && gl.getParameter(ext.GPU_DISJOINT_EXT)) {
				console.warn("Lightmap bake profile: GPU timer disjoint (power/clock change), timings unreliable");
				return null;
			}
			return totals;
		}
	};
}

function _bakeGpuSync(engine) {
	var gl = engine && engine._gl;
	if (!gl) return;
	if (engine._currentFramebuffer) { gl.finish(); return; }
	gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, _bakeSyncPx);
}

function _bakeTimer(engine) {
	if (!BAKE_PROFILE) return { mark: function () {}, yielded: function () {}, report: function () {} };
	var t0 = performance.now(), last = t0, rows = [], yields = 0, perYield = [];
	return {
		// Close the current phase: wait for the GPU, then record elapsed time.
		mark: function (name) {
			_bakeGpuSync(engine);
			var now = performance.now();
			rows.push(name + " " + Math.round(now - last));
			last = now;
		},
		// Time spent waiting on paints/frames is not bake work: keep it out of the phase.
		yielded: function (ms) { last += ms; yields += ms; perYield.push(Math.round(ms)); },
		report: function (header) {
			console.log("Lightmap bake timing (ms) " + header + ": " + rows.join(" · ")
				+ " | wall " + Math.round(performance.now() - t0)
				+ " incl. " + Math.round(yields) + " paint/frame waits [" + perYield.join(", ") + "]");
		}
	};
}

// ?bakeprofile=1: per-lightmap size and the texel density it achieves.
// px/m = size * sqrt(uvUsed / worldArea): the lightmap pixels that land on each
// meter of surface, along one axis. Sorted densest-first.
function _logLightmapDensity(lightmaps) {
	var b = _ovgal_bake, texels = 0;
	var rows = lightmaps.map(function (lm) {
		texels += lm.size * lm.size;
		var name = lm.meshes.length > 1 ? lm.name + " (" + lm.meshes.length + " primitives)" : lm.name;
		return { name: name, size: lm.size, area: lm.area, used: lm.uvArea,
			pxm: lm.area > 0 ? lm.size * Math.sqrt(lm.uvArea / lm.area) : 0 };
	}).sort(function (p, q) { return q.pxm - p.pxm; });
	// Resident after the bake: surviving ping-pong half + live dilated copy, RGBA half-float.
	var mb = texels * 8 * 2 / 1048576;
	console.log("Lightmap density, target " + b.texelDensity + " px/m, " + b.minSize + "–" + b.size
		+ " (size · px/m · area m² · UV2 used %):\n" + rows.map(function (r) {
		return "  " + r.name + ": " + r.size + "² · " + Math.round(r.pxm) + " px/m · "
			+ r.area.toFixed(1) + " m² · " + Math.round(r.used * 100) + "%";
	}).join("\n") + "\n  total " + lightmaps.length + " lightmaps, " + mb.toFixed(1)
		+ " MB resident (vs " + (lightmaps.length * b.size * b.size * 16 / 1048576).toFixed(1)
		+ " MB at fixed " + b.size + "²)");
}

// "64–1024²" spread of lightmap sizes, for the bake summary log.
function _lightmapSizeRange(lightmaps) {
	var sizes = lightmaps.map(function (lm) { return lm.size; });
	if (!sizes.length) return "0²";
	var lo = Math.min.apply(null, sizes), hi = Math.max.apply(null, sizes);
	return (lo === hi ? hi : lo + "–" + hi) + "²";
}

// Rough cost of each bake phase in ms (Intel HD 520), used only to share the progress
// bar out between phases: their ratios matter, not the absolute speed.
var BAKE_COST = {
	setup: 100,                              // AO grid
	ao: function (lms) { return 2e-3 * _bakeTexels(lms, true); },
	giPrepare: 130,
	direct: function (lms, passes) { return 150 + 5e-7 * passes * _bakeTexels(lms); },
	probes: function (n) { return 1.3 * n; },
	giMap: function (lm) { return 100 + 3.5e-4 * lm.size * lm.size; }
};
var BAKE_PROBES_GUESS = 500;   // stands in for the probe count until the probes are placed

function _bakeTexels(lms, ao) {
	return lms.reduce(function (s, lm) {
		var n = ao ? lm.aoBuffer.getSize().width : lm.size;
		return s + n * n;
	}, 0);
}

function setupLightmapBake(scene, onComplete, onProgress) {
	var timer = _bakeTimer(scene.getEngine());
	// Fired once the bake has committed (or on any early abort), so the caller can
	// close its "Setting up lights" progress. Runs exactly once per invocation.
	var done = (function () {
		var called = false;
		return function () { if (!called && typeof onComplete === 'function') { called = true; onComplete(); } };
	})();
	// 0..100 progress for the "Setting up lights" bar. No-op when unwired.
	// Callers set the bar, we yield a frame so it actually paints
	// before the next (main-thread-blocking) phase runs.
	function report(pct) { if (typeof onProgress === 'function') onProgress(pct); }

	if (!scene.getEngine().getCaps().textureHalfFloatRender) {
		console.warn("Lightmap bake: no half-float render target support — aborting");
		done();
		return;
	}

	// Authored sun_N / splash_N spots first, then F_ fixtures, then the template's
	// marker spot. The sun_/splash_ prefix per light selects its model in the bake.
	var cones = _collectConesFromSpotLights(scene, /^(?:sun|splash)_\d+/);
	var source = "sun_N / splash_N spots";
	if (cones.count === 0) { cones = _collectConesFromFixtures(scene); source = "F_ fixtures"; }
	if (cones.count === 0) { cones = _collectConesFromSpotLights(scene); source = "template spot light"; }
	if (cones.count === 0) {
		console.warn("Lightmap bake: no spot lights / F_ fixtures in scene — nothing to bake");
		done();
		return;
	}

	if (!_ovgal_bake) {
		// Tuning presets from BAKE_DEFAULTS (top of file); runtime state added here.
		// color is cloned so the shared constant is never mutated by a live edit.
		_ovgal_bake = Object.assign({}, BAKE_DEFAULTS, {
			color: Object.assign({}, BAKE_DEFAULTS.color),
			visible: true,
			baked: []
		});
		// Mobile tier: half the density is a quarter of the lightmap memory, the
		// difference between a phone keeping the tab and reloading it.
		if (typeof isTouchDevice !== 'undefined' && isTouchDevice) {
			_ovgal_bake.texelDensity = BAKE_DEFAULTS.texelDensity / 2;
		}
		window._bake = _ovgal_bake;
		_refreshBakeAngles();
	}
	_ovgal_bake.lights = cones.lights;
	_ovgal_bake.count = cones.count;
	_ovgal_bake.scene = scene;

	// Rebuild the working bake list from scratch each run. On room re-entry the
	// previous room's entries would otherwise linger here; _bakeMesh repopulates it
	// from the current scene, reusing each mesh's own stored resources (no realloc,
	// no leak).
	_ovgal_bake.baked = [];
	_ovgal_bake.lightmaps = [];

	_ensureBakeMaterial(scene);
	_ensureDepthMaterial(scene);
	_ensureAOMaterials(scene);
	_ensureDisplayMaterial(scene);

	// Bake the room surfaces that carry a UV2 channel (skip helpers + UV2-less meshes).
	// Skip self-illuminated emitters (BJS_glow / BJS_glow_masked, loaded as rBJS_glow*):
	// they're light SOURCES, not receivers. Relighting them with the display shader
	// would replace their glow with a dull albedo×lightmap surface — they'd stop
	// glowing under the baked view. Leaving them out keeps their original glow
	// material, so they stay decorative once the runtime lights are gone.
	var meshes = scene.meshes.filter(function (m) {
		if (!_isBakeableMesh(m) || _isTextPanelMesh(m)) return false;
		if (m.material && /glow/i.test(m.material.name || '')) return false;
		if (_isStudioLitMesh(m)) return false;   // IBL_/UNLIT_ and model meshes: never baked
		if (!m.isVerticesDataPresent || !m.isVerticesDataPresent(BABYLON.VertexBuffer.UV2Kind)) return false;
		return true;
	});

	_groupLightmapMeshes(meshes).forEach(function (group) {
		var lm = _bakeLightmap(scene, group);
		group.forEach(function (m) { _bakeMesh(scene, m, lm); });
	});
	if (BAKE_PROFILE) _logLightmapDensity(_ovgal_bake.lightmaps);
	timer.mark("setup");
	var frameWait0 = performance.now();

	// Render the per-light depth maps, then commit the accumulation. Deferred one
	// frame so the engine/camera are fully ready, and the two shader effects are
	// force-compiled first — otherwise rtt.render() silently skips a mesh whose
	// material effect isn't ready yet, leaving the buffers empty.
	if (_ovgal_bake.baked.length > 0) {
		// Yield until the browser has painted, so a progress update issued just before
		// a main-thread-blocking phase is actually visible while that phase runs.
		// Double rAF straddles a paint; setTimeout is the fallback if rAF is missing.
		var paintYield = function () {
			return new Promise(function (res) {
				// rAF fires just before a paint; the setTimeout task runs right after it,
				// so the bar is on screen after ~1 frame instead of the 2 a double rAF costs.
				if (typeof requestAnimationFrame === 'function') {
					requestAnimationFrame(function () { setTimeout(res, 0); });
				} else {
					setTimeout(res, 0);
				}
			});
		};

		scene.onAfterRenderObservable.addOnce(function () {
			timer.yielded(performance.now() - frameWait0);
			// The loader hides the canvas for the rest of the bake: tell the viewer's
			// render loop to skip scene.render() so each paint wait doesn't also redraw
			// the whole (unseen, all-lights-live) gallery.
			scene._ovgalSkipRender = true;
			var anyMesh = _ovgal_bake.baked[0].mesh;
			Promise.all([
				_ovgal_bake.depthMat.forceCompilationAsync(anyMesh),
				_ovgal_bake.aoMat.forceCompilationAsync(anyMesh),
				_ovgal_bake.aoBVHMat.forceCompilationAsync(anyMesh),
				_ovgal_bake.material.forceCompilationAsync(anyMesh)
			]).then(async function () {
				// Paced mode (loader visible — both first load and revisit) spreads the
				// bake across frames so the "Setting up lights" bar animates. Each setup
				// phase blocks the main thread, so bump the bar and let it paint
				// (paintYield) BEFORE entering the phase. Without onProgress the
				// bar updates are no-ops.
				var paced = (typeof onProgress === 'function');
				var engine = scene.getEngine();
				var prof = null;
				timer.mark("compile");
				// The bar follows estimated time. Each phase takes its share of what is left
				// of the bar, given its cost and the cost of the phases still to come (rest),
				// so a revised estimate never moves the bar back.
				var barFrom = 0, barTo = 0;
				var at = function (frac) {
					report(Math.min(99, Math.round(barFrom + (barTo - barFrom) * frac)));
				};
				// Start a phase: move the bar, let it paint, keep the wait out of the timings.
				var phase = async function (cost, rest) {
					barFrom = barTo;
					barTo = barFrom + (100 - barFrom) * cost / (cost + rest);
					if (!paced) return;
					at(0);
					var y0 = performance.now();
					await paintYield();
					timer.yielded(performance.now() - y0);
				};
				var lms = _ovgal_bake.lightmaps;
				var giMapCost = lms.reduce(function (s, lm) { return s + BAKE_COST.giMap(lm); }, 0);
				var directCost = function () { return BAKE_COST.direct(lms, _ovgal_bake.passes.length); };
				var giCost = function (probes) { return GI_MODE * (BAKE_COST.probes(probes) + giMapCost); };
				var aoCost = BAKE_COST.ao(lms);
				var giRest = GI_MODE ? BAKE_COST.giPrepare + giCost(BAKE_PROBES_GUESS) : 0;

				_buildShadowMaps(scene);   // first: directCost() needs the pass count
				timer.mark("pass-setup");
				await phase(BAKE_COST.setup, aoCost + directCost() + giRest);
				_buildAOGrid(scene);
				timer.mark("ao-grid");
				await phase(aoCost, directCost() + giRest);
				await _runAO(engine, paintYield, at);
				timer.mark("ao-render");
				if (GI_MODE) {
					await phase(BAKE_COST.giPrepare, directCost() + giCost(BAKE_PROBES_GUESS));
					await _giPrepare(scene, paintYield);
					timer.mark("gi-prepare");
				}
				await phase(directCost(), _giReady() ? giCost(_ovgal_bake.gi.valid.length) : 0);

				if (_runBakeSetup()) {
					// The bake cost is (meshes × light-passes), and a room can be heavy in
					// either — a few big meshes with many lights, or many small meshes.
					// Interleave passes across meshes and pace by ELAPSED TIME, so the bar
					// advances smoothly in both cases instead of freezing on one slow unit
					// (the earlier per-mesh chunking stalled at ~99% on many-light rooms).
					var list = _ovgal_bake.lightmaps;
					var P = _ovgal_bake.passes.length;
					var total = P * list.length;
					var unit_ = 0;
					var giOn = _giReady();
					_ovgal_bake.baked.forEach(function (it) { if (it.view) it.view.unfreeze(); });
					// ?bakeprofile=1: GPU time of shadow-map renders vs per-mesh accumulation.
					prof = BAKE_PROFILE ? _bakeProfiler(engine) : null;
					var last_ = performance.now();
					for (var k = 0; k < P; k++) {
						if (prof) prof.begin(" shadow");   // leading space: can't clash with a mesh name
						_bindBakePass(k);   // renders this pass's shadow map
						if (prof) prof.end();
						for (var j = 0; j < list.length; j++) {
							if (prof) prof.begin(list[j].name);
							_renderBakePassForLightmap(list[j], k);
							if (prof) prof.end();
							unit_++;
							// ~120 ms of work per visible step: smooth bar, ~15% overhead.
							if (performance.now() - last_ > 120) {
								at(unit_ / total);
								if (prof) _bakeGpuSync(engine);   // profiling: keep GPU work out of the wait
								var y0 = performance.now();
								await paintYield();
								timer.yielded(performance.now() - y0);
								last_ = performance.now();
							}
						}
					}
					timer.mark("accumulate");
					if (giOn) {
						// Indirect bounces: capture every probe (yielding ~120 ms), then gather.
						var gi = _ovgal_bake.gi, nv = gi.valid.length;
						var giTotal = giCost(nv), giDone = 0;
						await phase(giTotal, 0);
						_giBegin();
						await Promise.all(gi.capReady);
						for (var bounce = 0; bounce < GI_MODE; bounce++) {
							_giPointViews(bounce);
							for (var n = 0; n < nv; n++) {
								_giCaptureProbe(n);
								if (performance.now() - last_ > 120) {
									at((giDone + BAKE_COST.probes(n)) / giTotal);
									var y1 = performance.now();
									await paintYield();
									timer.yielded(performance.now() - y1);
									last_ = performance.now();
								}
							}
							giDone += BAKE_COST.probes(nv);
							for (var li = 0; li < _ovgal_bake.lightmaps.length; li++) {
								var a0 = performance.now();
								var mapCost = BAKE_COST.giMap(_ovgal_bake.lightmaps[li]);
								await _giApply(_ovgal_bake.lightmaps[li], engine, async function () {
									var y2 = performance.now();
									await paintYield();
									timer.yielded(performance.now() - y2);
								}, function (f) { at((giDone + mapCost * f) / giTotal); });
								giDone += mapCost;
								if (prof) console.log("GI apply " + _ovgal_bake.lightmaps[li].name + ": "
									+ Math.round(performance.now() - a0) + " ms (incl. yields)");
							}
							last_ = performance.now();
						}
						_giEnd();
						timer.mark("gi");
					}
					_ovgal_bake.baked.forEach(_commitBakeView);
					_freeBakeScratch();
					timer.mark("commit");
				}
				timer.report("(" + _ovgal_bake.lightmaps.length + " lightmap(s) for "
					+ _ovgal_bake.baked.length + " mesh(es) @ " + _lightmapSizeRange(_ovgal_bake.lightmaps)
					+ ", " + _ovgal_bake.passes.length + " pass(es))");

				var g = _ovgal_bake.aoGrid;
				console.log("Lightmap bake: committed " + _ovgal_bake.passes.length
					+ " shadow map(s), AO grid " + g.Nx + "x" + g.Ny + "x" + g.Nz
					+ " (voxel " + g.vs.toFixed(3) + "m)");
				scene._ovgalSkipRender = false;
				done();

				// Resolved after done() so polling the timer queries never delays the room.
				if (prof) {
					var tot = await prof.collect(paintYield);
					if (tot) {
						var names = Object.keys(tot).filter(function (n) { return n !== " shadow"; });
						var meshSum = names.reduce(function (s, n) { return s + tot[n]; }, 0);
						var slow = names
							.sort(function (a, b2) { return tot[b2] - tot[a]; })
							.slice(0, 5)
							.map(function (n) { return n + " " + Math.round(tot[n]); });
						console.log("Lightmap bake profile (ms, " + prof.method
							+ "): shadow maps "
							+ Math.round(tot[" shadow"] || 0) + " + mesh passes " + Math.round(meshSum)
							+ " over " + _ovgal_bake.passes.length + " pass(es); slowest meshes: " + slow.join(", "));
					}
				}
			}).catch(function (e) {
				console.warn("Lightmap bake: shader compile failed", e);
				scene._ovgalSkipRender = false;
				done();
			});
		});
	}

	console.log("Lightmap bake: " + _ovgal_bake.baked.length + " mesh(es) queued from "
		+ cones.count + " spot(s) (" + source + ")");
	if (_ovgal_bake.baked.length === 0) {
		console.warn("Lightmap bake: no meshes with a UV2 channel were found");
		done();
	}
}