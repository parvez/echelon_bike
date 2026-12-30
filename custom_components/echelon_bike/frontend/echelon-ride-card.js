/*
 * echelon-ride-card — custom Lovelace card for the Echelon Bike integration.
 * Real Home Assistant map in the background (shows the virtual-position dot and
 * its recent trail), green stats overlaid as a bottom sheet. Responsive.
 *
 * Bundled by the integration; add from the card picker, or:
 *   type: custom:echelon-ride-card
 *   prefix: sensor.living_room_echex_prime_005120
 *   name: Living Room Bike
 *   hours_to_show: 1        # trail length on the map (optional)
 *   height: 460             # card height in px (optional)
 *   follow: false           # don't follow the bike by itself (optional)
 */

/* Shared helpers for all the cards. */
const ECHELON_KM_PER_MILE = 1.609344;
const ECHELON_FOLLOW_ZOOM = 16;   // street level; the rider's own zoom replaces it

// Follow Home Assistant's theme: dark unless it says light.
function echelonApplyTheme(card, hass) {
  const light = !!hass.themes && hass.themes.darkMode === false;
  card.toggleAttribute("ec-light", light);
  return light;
}

// Miles this ride. The entity is "..._distance_this_ride" on newer installs and
// "..._distance" on older ones, and Home Assistant may report it in km.
function echelonRideMiles(hass, base) {
  const e = hass && (hass.states[`sensor.${base}_distance_this_ride`] || hass.states[`sensor.${base}_distance`]);
  const v = e ? parseFloat(e.state) : NaN;
  if (isNaN(v)) return 0;
  return e.attributes && e.attributes.unit_of_measurement === "km" ? v / ECHELON_KM_PER_MILE : v;
}

// Which lap `miles` falls on, and how far into it. Null when there is no route.
function echelonLap(miles, total) {
  if (!(total > 0)) return null;
  const ridden = Math.max(0, miles || 0);
  const finished = Math.floor(ridden / total);
  return { lap: finished + 1, done: Math.max(0, ridden - finished * total), total };
}

class EchelonRideCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    this._pointers = this._pointers || new Set();   // fingers now on the map
    if (this._config.prefix) this._setBase(this._config.prefix.replace(/^sensor\./, ""));
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = this._template();
    // Card options are free text, so set them as text/style, never as HTML.
    this.shadowRoot.getElementById("name").textContent = this._config.name || "Ride";
    const h = this._config.height;
    // Number -> px; string like "100vh"/"100%"/"90vh" -> used as-is; default 460px.
    this.shadowRoot.getElementById("card").style.height =
      h == null ? "460px" : (typeof h === "number" ? `${h}px` : String(h));
    this._wire();
  }

  connectedCallback() {
    // Home Assistant's map starts over when the dashboard tab is reopened.
    if (!this._map) return;
    this._framed = false;
    this._drawWhenReady();
  }

  _setBase(base) {
    this._base = base;
    this._tracker = `device_tracker.${base}_virtual_position`;
  }

  _autoDetectBase() {
    // One Echelon bike -> use it automatically (virtual_position is unique to us).
    const bases = [...new Set(
      Object.keys(this._hass.states)
        .filter((e) => e.startsWith("device_tracker.") && e.endsWith("_virtual_position"))
        .map((e) => e.slice("device_tracker.".length, -"_virtual_position".length))
    )];
    if (bases.length === 1) this._setBase(bases[0]);
    return bases.length;
  }

  set hass(hass) {
    this._hass = hass;
    const light = echelonApplyTheme(this, hass);
    if (light !== this._light) {
      this._light = light;
      this._recolorRoute();
    }
    if (!this._base) {
      const count = this._autoDetectBase();
      if (!this._base) {
        const bg = this.shadowRoot.getElementById("mapbg");
        if (bg) bg.innerHTML = `<div class="mapfail">${
          count > 1
            ? "Multiple Echelon bikes found \u2014 add <b>prefix:</b> to the card."
            : "Looking for your Echelon bike\u2026"
        }</div>`;
        return;
      }
    }
    this._ensureMap();
    this._followNewRide();
    if (this._map) {
      this._map.hass = hass;
      if (!this._drawRoute() && !this._drawnClean) this._applyPaths();
      this._updateCamera();
    }
    this._render();
  }

  getCardSize() { return 9; }

  async _ensureMap() {
    if (this._map || this._mapLoading || !this._hass) return;
    this._mapLoading = true;
    const bg = this.shadowRoot.getElementById("mapbg");
    try {
      if (!this._hass.states[this._tracker]) throw new Error(`entity ${this._tracker} not found`);
      if (!window.loadCardHelpers) throw new Error("loadCardHelpers unavailable");
      const helpers = await window.loadCardHelpers();
      // Creating a map card loads the <ha-map> element we use directly below.
      try { helpers.createCardElement({ type: "map", entities: [this._tracker] }); } catch (_) {}
      await Promise.race([
        customElements.whenDefined("ha-map"),
        new Promise((_, rej) => setTimeout(() => rej(new Error("ha-map not available")), 4000)),
      ]);
      const map = document.createElement("ha-map");
      map.hass = this._hass;
      map.entities = [this._tracker];
      map.autoFit = true;
      map.themeMode = "auto";   // follow Home Assistant's light/dark theme
      map.style.cssText = "position:absolute;inset:0;height:100%;width:100%;display:block;";
      this._map = map;
      this._applyPaths();
      this._watchGestures(map);
      if (bg) { bg.innerHTML = ""; bg.appendChild(map); }
      this._drawWhenReady();
    } catch (e) {
      if (bg) {
        bg.innerHTML = `<div class="mapfail">Map unavailable<br><small></small></div>`;
        bg.querySelector("small").textContent = String(e.message || e);
      }
      console.warn("echelon-ride-card:", e);
    }
    this._mapLoading = false;
  }

  _drawWhenReady() {
    // ha-map loads its map a moment after it is added to the page.
    [200, 600, 1500, 3000].forEach((t) => setTimeout(() => {
      this._drawRoute();
      this._updateCamera();
    }, t));
  }

  /* Camera: follow the bike, or show the whole route. */

  _followNewRide() {
    // The switch, not the Bluetooth link, so a dropout doesn't undo a pause.
    const on = !!this._switchOn();
    if (on && !this._wasOn && this._config.follow !== false) this._setFollowing(true);
    this._wasOn = on;
  }

  _setFollowing(on) {
    this._following = on;
    this._framed = false;   // makes _updateCamera move the map now
    this._renderFollow();
  }

  _renderFollow() {
    this.shadowRoot.getElementById("follow-label").textContent =
      this._following ? "Whole route" : "Follow bike";
  }

  _routePoints() {
    const rs = this._hass && this._hass.states[`sensor.${this._base}_route`];
    const pts = rs && rs.attributes && rs.attributes.points;
    return pts && pts.length > 1 ? pts : null;
  }

  _bikePosition() {
    const tr = this._hass && this._hass.states[this._tracker];
    const a = tr && tr.attributes;
    return a && a.latitude != null && a.longitude != null ? [a.latitude, a.longitude] : null;
  }

  _updateCamera() {
    const m = this._map;
    // Home Assistant 2026.10 replaced ha-map's Leaflet properties with setView().
    if (!m || !(m.leafletMap || typeof m.setView === "function")) return;
    if (!this.shadowRoot.getElementById("card").offsetHeight) return;   // not on screen yet
    // Never move the map under the rider's fingers.
    if (this._pointers.size || Date.now() - (this._wheelAt || 0) < 600) return;

    if (this._following) {
      const pos = this._bikePosition();
      if (!pos) return;
      const last = this._followedPos;
      if (this._framed && last && last[0] === pos[0] && last[1] === pos[1]) return;
      this._moveToBike(pos, !this._framed);
      this._followedPos = pos;
    } else {
      const pts = this._routePoints();
      if (!pts || (this._framed && this._framedPts === pts)) return;
      if (!this._showRoute(pts)) return;
      this._framedPts = pts;
    }
    this._framed = true;
    m.autoFit = false;   // we frame the map ourselves
  }

  _moveToBike(pos, starting) {
    const m = this._map, lmap = m.leafletMap;
    if (!starting && Date.now() - this._movedAt > 1200) {
      // Keep the rider's own zoom. Skipped mid-animation, when it isn't final.
      const view = lmap ? { zoom: lmap.getZoom() } : m.getView && m.getView();
      if (view) this._followZoom = view.zoom;
    }
    this._movedAt = Date.now();
    const zoom = this._followZoom || ECHELON_FOLLOW_ZOOM;

    // Center the bike in the part of the map the bars leave free.
    const r = this.shadowRoot, bar = r.querySelector(".topbar");
    const top = bar.offsetTop + bar.offsetHeight;
    const bottom = r.getElementById("card").clientHeight - r.querySelector(".sheet").offsetTop;
    if (lmap) {
      const spot = lmap.project(pos, zoom).add([0, (bottom - top) / 2]);
      lmap.setView(lmap.unproject(spot, zoom), zoom);
    } else if (starting || m.getView) {
      m.fitBounds([pos], { zoom, pad: 0, padding: { top, bottom } });
    } else {
      m.panTo(pos);   // 2026.10 can't report its zoom, so leave it alone
    }
  }

  _showRoute(pts) {
    const m = this._map;
    try {
      if (m.leafletMap) m.leafletMap.fitBounds(pts, { padding: [18, 18] });
      else m.fitBounds(pts, { zoom: 18, pad: 0, padding: { top: 18, right: 18, bottom: 18, left: 18 } });
      return true;
    } catch (e) { return false; }
  }

  _watchGestures(map) {
    // A one-finger (or mouse) drag means "let me look around", so stop
    // following. Zooming doesn't: the map keeps following at the new zoom.
    let start = null, fingers = 0, moved = false;
    const move = (e) => {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) moved = true;
    };
    const end = (e) => {
      this._pointers.delete(e.pointerId);
      if (this._pointers.size) return;
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", end, true);
      window.removeEventListener("pointercancel", end, true);
      if (moved && fingers === 1) this._pauseFollow();
    };
    map.addEventListener("pointerdown", (e) => {
      if (!this._pointers.size) {
        start = { x: e.clientX, y: e.clientY };
        fingers = 0;
        moved = false;
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", end, true);
        window.addEventListener("pointercancel", end, true);
      }
      this._pointers.add(e.pointerId);
      fingers++;
    }, true);
    map.addEventListener("wheel", () => { this._wheelAt = Date.now(); }, { capture: true, passive: true });
    map.addEventListener("keydown", (e) => { if (/^Arrow/.test(e.key)) this._pauseFollow(); }, true);
  }

  _pauseFollow() {
    if (!this._following) return;
    this._following = false;
    this._framedPts = this._routePoints();   // stay where the rider dragged to
    this._renderFollow();
  }

  _routeColors() {
    // Lime disappears on a light map, so light mode uses a deeper green.
    return this._light
      ? { line: "#3f7d00", faint: "rgba(63,125,0,0.4)", faintOpacity: 0.4 }
      : { line: "#b6ff3a", faint: "rgba(182,255,58,0.25)", faintOpacity: 0.28 };
  }

  _recolorRoute() {
    const c = this._routeColors();
    if (this._fullLine) this._fullLine.setStyle({ color: c.line, opacity: c.faintOpacity });
    if (this._coverLine) this._coverLine.setStyle({ color: c.line });
    this._lastM = -1;   // makes _applyPaths redraw in the new colors
  }

  _rideMiles() { return echelonRideMiles(this._hass, this._base); }

  _lap() {
    const rs = this._hass && this._hass.states[`sensor.${this._base}_route`];
    return echelonLap(this._rideMiles(), rs && rs.attributes && Number(rs.attributes.total_miles));
  }

  _drawnMiles(drawnTotal) {
    // The drawn line has fewer points than the real route, so it is slightly
    // shorter. Scale by lap progress to keep it in step with the lap readout.
    const lap = this._lap();
    return lap ? (lap.done / lap.total) * drawnTotal : 0;
  }

  _coveredPoints(pts) {
    // The part of the route ridden this lap, up to the bike. When the route is
    // ridden there and back, every second lap runs from the end to the start.
    const cum = this._routeCum, total = cum[cum.length - 1] || 1;
    const mi = this._drawnMiles(total), lap = this._lap();
    const route = this._hass.states[`sensor.${this._base}_route`];
    let covered;
    if (route.attributes.out_and_back && lap && lap.lap % 2 === 0) {
      let i = pts.length - 1;
      while (i > 0 && total - cum[i - 1] <= mi) i--;
      covered = pts.slice(i).reverse();
    } else {
      let i = 0;
      while (i < pts.length - 1 && cum[i + 1] <= mi) i++;
      covered = pts.slice(0, i + 1);
    }
    covered.push(this._bikePosition() || covered[covered.length - 1]);
    return covered;
  }

  _haversineMi(a, b) {
    const R = 3958.7613, r = Math.PI / 180;
    const la1 = a[0] * r, la2 = b[0] * r;
    const dLa = (b[0] - a[0]) * r, dLo = (b[1] - a[1]) * r;
    const h = Math.sin(dLa / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLo / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  _drawRoute() {
    // Draw the route as solid Leaflet polylines (no per-point dots).
    const m = this._map;
    const L = m && m.Leaflet;
    const lmap = m && m.leafletMap;
    if (!L || !lmap || !this._hass) return false;
    const rs = this._hass.states[`sensor.${this._base}_route`];
    const pts = rs && rs.attributes && rs.attributes.points;
    if (!pts || pts.length < 2) return false;

    if (this._lineMap !== lmap) {               // new map → the old lines went with it
      this._lineMap = lmap;
      this._fullLine = this._coverLine = null;
    }
    if (this._routePts !== pts) {               // route changed → rebuild
      this._routePts = pts;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + this._haversineMi(pts[i - 1], pts[i]));
      this._routeCum = cum;
      if (this._fullLine) { this._fullLine.remove(); this._fullLine = null; }
      if (this._coverLine) { this._coverLine.remove(); this._coverLine = null; }
    }
    if (!this._fullLine) {
      const c = this._routeColors();
      this._fullLine = L.polyline(pts, { color: c.line, opacity: c.faintOpacity, weight: 3, interactive: false }).addTo(lmap);
      this._coverLine = L.polyline([pts[0]], { color: c.line, opacity: 1, weight: 4, interactive: false }).addTo(lmap);
      m.paths = [];        // make sure no dotted path is shown
      this._drawnClean = true;
    }
    this._coverLine.setLatLngs(this._coveredPoints(pts));
    return true;
  }

  _applyPaths() {
    if (!this._map || !this._hass) return;
    const rs = this._hass.states[`sensor.${this._base}_route`];
    const pts = rs && rs.attributes && rs.attributes.points;
    if (!pts || pts.length < 2) return;

    // Cache cumulative distance along the route when it changes.
    if (this._routePts !== pts) {
      this._routePts = pts;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + this._haversineMi(pts[i - 1], pts[i]));
      this._routeCum = cum;
      this._lastM = -1;
    }
    const cum = this._routeCum;
    const total = cum[cum.length - 1] || 1;
    const m = this._drawnMiles(total);       // miles into the current lap
    if (Math.abs(m - (this._lastM ?? -1)) < 0.02 && this._map.paths) return;  // throttle
    this._lastM = m;

    const c = this._routeColors();
    const wrap = (arr) => arr.map((p) => ({ point: p }));  // ha-map wants {point:[lat,lon]}
    this._map.paths = [
      { points: wrap(pts), color: c.faint },   // whole route, faint
      { points: wrap(this._coveredPoints(pts)), color: c.line }, // ridden, bright
    ];
  }

  _styleTrail() {
    // Thin the highlighted route line (inside ha-map's shadow DOM).
    const mr = this._map && this._map.shadowRoot;
    if (!mr || mr.getElementById("ec-trail")) return;
    const style = document.createElement("style");
    style.id = "ec-trail";
    style.textContent = "path.leaflet-interactive{stroke-width:3px !important;}";
    mr.appendChild(style);
  }

  _s(suffix) {
    const e = this._hass && this._hass.states[`sensor.${this._base}_${suffix}`];
    return e ? e.state : null;
  }
  _num(suffix) {
    const v = parseFloat(this._s(suffix));
    return isNaN(v) ? 0 : v;
  }
  _connected() {
    const e = this._hass && this._hass.states[`binary_sensor.${this._base}_connected`];
    return e && e.state === "on";
  }
  _switchOn() {
    const e = this._hass && this._hass.states[`switch.${this._base}_connection`];
    return e && e.state === "on";
  }
  _toggle() {
    if (this._hass) this._hass.callService("switch", "toggle", {
      entity_id: `switch.${this._base}_connection`,
    });
  }
  _wire() {
    this.shadowRoot.getElementById("status-chip").addEventListener("click", () => this._toggle());
    this.shadowRoot.getElementById("follow").addEventListener("click", () => {
      this._setFollowing(!this._following);
      this._updateCamera();
    });
    this._renderFollow();
  }
  _fmtTime(sec) {
    sec = Math.max(0, Math.round(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return `${m}:${String(s).padStart(2, "0")}`;
  }
  _set(id, value, unit) {
    const el = this.shadowRoot.getElementById(id);
    if (!el) return;
    el.querySelector(".v").textContent = value;
    el.querySelector(".u").textContent = unit;
  }

  _render() {
    if (!this._hass) return;
    const r = this.shadowRoot;
    const connected = this._connected();
    const on = this._switchOn();
    const cadence = this._num("cadence");

    const frac = Math.max(0, Math.min(1, cadence / 120));
    const C = 2 * Math.PI * 46;
    r.getElementById("ring").style.strokeDasharray = `${frac * C} ${C}`;
    r.getElementById("ring-val").textContent = Math.round(cadence);
    r.getElementById("speed").textContent = this._num("speed").toFixed(1);
    r.getElementById("time").textContent = this._fmtTime(this._num("elapsed_time"));

    const lap = this._lap();
    r.getElementById("lap").hidden = !lap;
    if (lap) {
      r.getElementById("lap-num").textContent = `Lap ${lap.lap}`;
      r.getElementById("lap-miles").textContent = `${lap.done.toFixed(2)} of ${lap.total.toFixed(2)} mi`;
      r.getElementById("lap-fill").style.width = `${Math.min(100, (lap.done / lap.total) * 100)}%`;
    }

    this._set("stat-power", Math.round(this._num("power")), "W");
    this._set("stat-res", Math.round(this._num("resistance")), "");
    this._set("stat-dist", this._rideMiles().toFixed(2), "mi");
    this._set("stat-cals", Math.round(this._num("calories")), "kcal");
    this._set("stat-total", this._num("total_distance").toFixed(1), "mi");

    // The top-right chip is the connect control and the status, in one.
    let label, color, glow;
    if (!on) { label = "Connect"; color = "#8a907f"; glow = "none"; }
    else if (connected) { label = "Connected"; color = "var(--ec-accent)"; glow = "0 0 10px var(--ec-glow)"; }
    else { label = "Connecting\u2026"; color = "#f5c518"; glow = "none"; }
    const dot = r.getElementById("dot");
    dot.style.background = color;
    dot.style.boxShadow = glow;
    r.getElementById("status").textContent = label;
    r.getElementById("status-chip").classList.toggle("on", on);

    this._styleTrail();
  }

  _template() {
    const h = this._config && this._config.height;
    // Fullscreen (viewport-sized or explicit) -> square off the corners.
    const fullscreen = this._config.fullscreen === true || (typeof h === "string" && /vh|dvh|%/.test(h));
    const radiusCss = fullscreen ? "0" : "24px";
    const borderCss = fullscreen ? "none" : "1px solid var(--ec-edge)";
    const shadowCss = fullscreen ? "none" : "var(--ec-shadow)";
    return `
      <style>
        :host { --ec-green:#b6ff3a; --ec-green2:#7bdc00; display:block; height:100%;
          --ec-accent:#b6ff3a; --ec-text:#fff; --ec-muted:#cdd3c2; --ec-dim:#8a907f; --ec-bg:#0a0c08;
          --ec-pill:rgba(8,10,6,.58); --ec-pill-hover:rgba(8,10,6,.8); --ec-line:rgba(255,255,255,.1);
          --ec-chip:rgba(255,255,255,.07); --ec-track:rgba(255,255,255,.14);
          --ec-edge:rgba(182,255,58,.18); --ec-edge-on:rgba(182,255,58,.5);
          --ec-shadow:0 10px 30px rgba(0,0,0,.45); --ec-glow:rgba(182,255,58,.6);
          --ec-tint:rgba(182,255,58,.14);
          --ec-s1:rgba(8,10,6,.96); --ec-s2:rgba(8,10,6,.55); --ec-s3:rgba(8,10,6,0);
          --ec-f1:24%; --ec-f2:46%; }
        :host([ec-light]) {
          --ec-accent:#3f7d00; --ec-text:#15190f; --ec-muted:#4b5342; --ec-dim:#656d5b; --ec-bg:#f4f7ee;
          --ec-pill:rgba(255,255,255,.85); --ec-pill-hover:#fff; --ec-line:rgba(20,30,10,.14);
          --ec-chip:rgba(255,255,255,.75); --ec-track:rgba(20,30,10,.15);
          --ec-edge:rgba(63,125,0,.25); --ec-edge-on:rgba(63,125,0,.55);
          --ec-shadow:0 6px 20px rgba(20,30,10,.18); --ec-glow:transparent;
          --ec-tint:rgba(123,220,0,.12);
          --ec-s1:rgba(248,250,244,.98); --ec-s2:rgba(248,250,244,.86); --ec-s3:rgba(248,250,244,0);
          --ec-f1:30%; --ec-f2:56%; }
        #card {
          position: relative; overflow: hidden; border-radius: ${radiusCss};
          min-height: 360px;
          color: var(--ec-text); font-family: var(--paper-font-body1_-_font-family, sans-serif);
          box-shadow: ${shadowCss};
          border: ${borderCss};
          background: var(--ec-bg);
        }
        /* Background: real HA map */
        #mapbg {
          position: absolute; inset: 0; z-index: 0;
          --ha-card-border-radius: 0px; --ha-card-border-width: 0px;
          --ha-card-box-shadow: none; --ha-card-background: var(--ec-bg);
        }
        #mapbg > * { height: 100% !important; }
        #mapbg ha-card { border: 0 !important; height: 100% !important; }
        .mapfail { position:absolute; inset:0; display:grid; place-items:center; text-align:center;
          color:var(--ec-muted); font-size:14px; padding:20px; background:var(--ec-bg); }
        .mapfail small { color:var(--ec-dim); }
        /* Scrims for legibility + green tint */
        .scrim {
          position: absolute; inset: 0; z-index: 1; pointer-events: none;
          background:
            radial-gradient(120% 70% at 85% -10%, var(--ec-tint), transparent 55%),
            linear-gradient(to top, var(--ec-s1) 0%, var(--ec-s2) var(--ec-f1), var(--ec-s3) var(--ec-f2));
        }
        .topbar {
          position: absolute; top: 12px; left: 12px; right: 12px; z-index: 3;
          display: flex; align-items: center; justify-content: space-between;
        }
        .brand { display:flex; align-items:center; gap:9px; font-weight:700; letter-spacing:.3px;
          background: var(--ec-pill); backdrop-filter: blur(6px);
          padding: 7px 12px 7px 8px; border-radius: 999px; border:1px solid var(--ec-line); }
        .brand .logo { width:28px; height:28px; border-radius:9px;
          background:linear-gradient(135deg,var(--ec-green),var(--ec-green2));
          display:grid; place-items:center; color:#0a0c08; }
        .brand .logo svg { width:18px; height:18px; }
        .status { display:flex; align-items:center; gap:7px; font-size:12px; font-weight:600; color:var(--ec-text);
          background: var(--ec-pill); backdrop-filter: blur(6px); cursor:pointer; user-select:none;
          padding: 8px 14px; border-radius: 999px; border:1px solid var(--ec-line);
          transition: background .2s ease, border-color .2s ease; }
        .status:hover { background: var(--ec-pill-hover); border-color: var(--ec-edge-on); }
        .status.on { border-color: var(--ec-edge-on); }
        #dot { width:9px; height:9px; border-radius:50%; background:#666; }
        #follow { position:absolute; top:58px; right:12px; z-index:3; font:inherit;
          display:flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--ec-text);
          background:var(--ec-pill); backdrop-filter:blur(6px); cursor:pointer;
          padding:8px 14px; border-radius:999px; border:1px solid var(--ec-line); }
        #follow:hover { background:var(--ec-pill-hover); border-color:var(--ec-edge-on); }
        /* Foreground sheet */
        .sheet { position: absolute; left:0; right:0; bottom:0; z-index: 3; padding: 14px 16px 16px; }
        .hero { display:flex; align-items:center; gap:16px; margin-bottom: 12px; }
        .ring-wrap { position:relative; width:104px; height:104px; flex:0 0 auto; }
        .ring-wrap svg { display:block; width:100%; height:100%; transform:rotate(-90deg); }
        .ring-bg { fill:none; stroke:var(--ec-track); stroke-width:9; }
        #ring { fill:none; stroke:var(--ec-accent); stroke-width:9; stroke-linecap:round;
          transition:stroke-dasharray .4s ease; filter:drop-shadow(0 0 6px var(--ec-glow)); }
        .ring-center { position:absolute; inset:0; display:grid; place-items:center; text-align:center; }
        #ring-val { font-size:26px; font-weight:800; line-height:1; }
        .ring-center small { color:var(--ec-muted); font-size:10px; letter-spacing:1px; }
        .speed { flex:1; min-width:0; }
        .speed .big { font-size: clamp(38px, 12vw, 54px); font-weight:800; line-height:.95; }
        .speed .big .unit { font-size:18px; color:var(--ec-accent); margin-left:6px; }
        .speed .sub { color:var(--ec-muted); font-size:13px; margin-top:4px; }
        .speed .sub b { color:var(--ec-text); }
        .lap-bar { height:5px; max-width:260px; margin-top:6px; border-radius:999px;
          background:var(--ec-track); overflow:hidden; }
        #lap-fill { height:100%; width:0; border-radius:999px; background:var(--ec-accent);
          transition:width .4s ease; }
        .chips { display:grid; grid-template-columns:repeat(5,1fr); gap:8px; }
        .chip { background:var(--ec-chip); border:1px solid var(--ec-line);
          border-radius:14px; padding:9px 6px; text-align:center; backdrop-filter: blur(3px); min-width:0; }
        .chip .label { color:var(--ec-muted); font-size:10px; text-transform:uppercase; letter-spacing:.4px;
          white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .chip .v { font-size: clamp(15px, 4.6vw, 20px); font-weight:800; }
        .chip .u { font-size:11px; color:var(--ec-muted); margin-left:2px; font-weight:500; }
        @media (max-width: 420px) {
          .chips { grid-template-columns:repeat(3,1fr); }
          .ring-wrap { width:88px; height:88px; }
          .foot .hint { display:none; }
        }
      </style>
      <div id="card">
        <div id="mapbg"></div>
        <div class="scrim"></div>
        <div class="topbar">
          <div class="brand">
            <span class="logo">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
                   stroke-linecap="round" stroke-linejoin="round">
                <circle cx="6" cy="17" r="3.3"/><circle cx="18" cy="17" r="3.3"/>
                <path d="M6 17 L10.5 9 H16"/><path d="M10.5 9 L14 17 H18"/><path d="M15.5 9 l-1-1.4 h1.8"/>
              </svg>
            </span>
            <span id="name"></span>
          </div>
          <div class="status" id="status-chip"><span id="dot"></span><span id="status">Connect</span></div>
        </div>
        <button id="follow" type="button"><span id="follow-label"></span></button>
        <div class="sheet">
          <div class="hero">
            <div class="ring-wrap">
              <svg width="104" height="104" viewBox="0 0 104 104">
                <circle class="ring-bg" cx="52" cy="52" r="46"/>
                <circle id="ring" cx="52" cy="52" r="46" stroke-dasharray="0 400"/>
              </svg>
              <div class="ring-center"><div><div id="ring-val">0</div><small>RPM</small></div></div>
            </div>
            <div class="speed">
              <div class="big"><span id="speed">0.0</span><span class="unit">mph</span></div>
              <div class="sub">Elapsed <b id="time">0:00</b></div>
              <div id="lap" hidden>
                <div class="sub"><b id="lap-num">Lap 1</b> \u00b7 <span id="lap-miles"></span></div>
                <div class="lap-bar"><div id="lap-fill"></div></div>
              </div>
            </div>
          </div>
          <div class="chips">
            <div class="chip" id="stat-power"><div class="label">Power</div><div><span class="v">0</span><span class="u"></span></div></div>
            <div class="chip" id="stat-res"><div class="label">Resist</div><div><span class="v">0</span><span class="u"></span></div></div>
            <div class="chip" id="stat-dist"><div class="label">Ride</div><div><span class="v">0</span><span class="u"></span></div></div>
            <div class="chip" id="stat-cals"><div class="label">Cals</div><div><span class="v">0</span><span class="u"></span></div></div>
            <div class="chip" id="stat-total"><div class="label">Total</div><div><span class="v">0</span><span class="u"></span></div></div>
          </div>
        </div>
      </div>`;
  }
}

customElements.define("echelon-ride-card", EchelonRideCard);

/* Helpers and colors for the simpler cards below. */
const ECHELON_COLORS = `
        :host { --g:#b6ff3a; --bg:linear-gradient(160deg,#10140c,#0a0c08); --edge:rgba(182,255,58,.15);
          --text:#fff; --muted:#9aa08f; --tile:rgba(255,255,255,.05); --line:rgba(255,255,255,.09);
          --field:#1a1f14; --btn:#2a2f22; --btn-text:#cfe8a0; color-scheme:dark; }
        :host([ec-light]) { --g:#3f7d00; --bg:linear-gradient(160deg,#fff,#f4f7ee); --edge:rgba(63,125,0,.25);
          --text:#15190f; --muted:#59614f; --tile:rgba(63,125,0,.06); --line:rgba(20,30,10,.12);
          --field:#fff; --btn:#e3ebd6; --btn-text:#2f5c00; color-scheme:light; }`;
function echelonDetectBase(states) {
  const bases = [...new Set(
    Object.keys(states)
      .filter((e) => e.startsWith("device_tracker.") && e.endsWith("_virtual_position"))
      .map((e) => e.slice("device_tracker.".length, -"_virtual_position".length))
  )];
  return bases.length === 1 ? bases[0] : null;
}
function echelonNum(hass, base, suffix) {
  const e = hass.states[`sensor.${base}_${suffix}`];
  const v = e ? parseFloat(e.state) : NaN;
  return isNaN(v) ? 0 : v;
}
function echelonFmtTime(sec) {
  sec = Math.max(0, Math.round(sec));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

/* ---- Echelon Stats: gauges + chips, no map ---- */
class EchelonStatsCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    if (this._config.prefix) this._base = this._config.prefix.replace(/^sensor\./, "");
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = this._tpl();
  }
  set hass(hass) {
    this._hass = hass;
    echelonApplyTheme(this, hass);
    if (!this._base) this._base = echelonDetectBase(hass.states);
    if (!this._base) return;
    this._render();
  }
  getCardSize() { return 4; }
  _render() {
    const r = this.shadowRoot, n = (s) => echelonNum(this._hass, this._base, s);
    const set = (id, v) => { const el = r.getElementById(id); if (el) el.textContent = v; };
    set("cadence", Math.round(n("cadence")));
    set("power", Math.round(n("power")));
    set("resistance", Math.round(n("resistance")));
    set("speed", n("speed").toFixed(1));
    set("peloton", Math.round(n("peloton_resistance")));
    set("distance", echelonRideMiles(this._hass, this._base).toFixed(2));
    set("calories", Math.round(n("calories")));
    set("total", n("total_distance").toFixed(1));
    set("time", echelonFmtTime(n("elapsed_time")));
  }
  _chip(id, label, unit) {
    return `<div class="chip"><div class="l">${label}</div><div class="v"><span id="${id}">0</span><small>${unit}</small></div></div>`;
  }
  _tpl() {
    return `
      <style>
        ${ECHELON_COLORS}
        .wrap { border-radius:18px; padding:14px; color:var(--text);
          font-family:var(--paper-font-body1_-_font-family,sans-serif);
          background:var(--bg); border:1px solid var(--edge); }
        .grid { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; }
        .chip { background:var(--tile); border:1px solid var(--line);
          border-radius:14px; padding:12px; text-align:center; }
        .l { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.5px; }
        .v { font-size:24px; font-weight:800; margin-top:3px; }
        .v small { font-size:12px; color:var(--muted); margin-left:3px; font-weight:500; }
        @media (max-width:380px){ .grid { grid-template-columns:repeat(2,1fr); } }
      </style>
      <div class="wrap"><div class="grid">
        ${this._chip("cadence", "Cadence", "rpm")}
        ${this._chip("power", "Power", "W")}
        ${this._chip("resistance", "Resist", "")}
        ${this._chip("speed", "Speed", "mph")}
        ${this._chip("peloton", "Peloton", "%")}
        ${this._chip("distance", "This ride", "mi")}
        ${this._chip("time", "Time", "")}
        ${this._chip("calories", "Calories", "kcal")}
        ${this._chip("total", "Total", "mi")}
      </div></div>`;
  }
}
customElements.define("echelon-stats-card", EchelonStatsCard);

/* ---- Echelon Controls: connect toggle + route switcher ---- */
class EchelonControlCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    if (this._config.prefix) this._base = this._config.prefix.replace(/^sensor\./, "");
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = this._tpl();
    this._wire();
  }
  set hass(hass) {
    this._hass = hass;
    echelonApplyTheme(this, hass);
    if (!this._base) this._base = echelonDetectBase(hass.states);
    if (!this._base) return;
    this._render();
  }
  getCardSize() { return 2; }
  _state(entity) { return this._hass.states[entity]; }
  _wire() {
    const r = this.shadowRoot;
    r.getElementById("toggle").addEventListener("click", () => {
      if (this._base) this._hass.callService("switch", "toggle", {
        entity_id: `switch.${this._base}_connection`,
      });
    });
    r.getElementById("route").addEventListener("change", (e) => {
      if (this._base) this._hass.callService("select", "select_option", {
        entity_id: `select.${this._base}_route`, option: e.target.value,
      });
    });
  }
  _render() {
    const r = this.shadowRoot;
    const sw = this._state(`switch.${this._base}_connection`);
    const conn = this._state(`binary_sensor.${this._base}_connected`);
    const on = sw && sw.state === "on";
    const connected = conn && conn.state === "on";
    let color = "#8a907f", glow = "none", text = "Offline";
    if (on && connected) { color = "var(--g)"; glow = "0 0 10px var(--g)"; text = "Connected"; }
    else if (on) { color = "#f5c518"; text = "Connecting\u2026"; }
    const dot = r.getElementById("dot");
    dot.style.background = color; dot.style.boxShadow = glow;
    r.getElementById("status").textContent = text;
    const btn = r.getElementById("toggle");
    btn.classList.toggle("on", on); btn.textContent = on ? "Disconnect" : "Connect";

    const sel = this._state(`select.${this._base}_route`);
    const opts = (sel && sel.attributes && sel.attributes.options) || [];
    const el = r.getElementById("route");
    const sig = JSON.stringify(opts);
    if (el._sig !== sig) {
      el._sig = sig;
      // Route names are free text, so build the options as text, never as HTML.
      el.replaceChildren(...opts.map((o) => {
        const opt = document.createElement("option");
        opt.value = o;
        opt.textContent = o;
        return opt;
      }));
    }
    if (sel) el.value = sel.state;
    el.disabled = !sel;
  }
  _tpl() {
    return `
      <style>
        ${ECHELON_COLORS}
        .wrap { border-radius:18px; padding:16px; color:var(--text); display:flex; flex-direction:column; gap:14px;
          font-family:var(--paper-font-body1_-_font-family,sans-serif);
          background:var(--bg); border:1px solid var(--edge); }
        .row { display:flex; align-items:center; justify-content:space-between; gap:12px; }
        .status { display:flex; align-items:center; gap:8px; font-weight:600; }
        #dot { width:10px; height:10px; border-radius:50%; background:#666; }
        #toggle { border:none; cursor:pointer; border-radius:999px; padding:12px 22px; font-weight:700;
          font-size:14px; background:var(--btn); color:var(--btn-text); transition:all .2s ease; }
        #toggle.on { background:linear-gradient(135deg,#b6ff3a,#7bdc00); color:#0a0c08;
          box-shadow:0 6px 18px rgba(182,255,58,.35); }
        label { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.5px; display:block; margin-bottom:6px; }
        select { width:100%; box-sizing:border-box; background:var(--field); color:var(--text);
          border:1px solid var(--line); border-radius:12px; padding:12px; font-size:14px; }
      </style>
      <div class="wrap">
        <div class="row">
          <div class="status"><span id="dot"></span><span id="status">Offline</span></div>
          <button id="toggle">Connect</button>
        </div>
        <div><label>Route</label><select id="route"></select></div>
      </div>`;
  }
}
customElements.define("echelon-control-card", EchelonControlCard);

/* ---- Echelon Graphs: cadence/power history + miles per day ---- */
class EchelonGraphCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    if (this._config.prefix) this._base = this._config.prefix.replace(/^sensor\./, "");
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>#root>*{margin-bottom:12px;display:block;}</style><div id="root"></div>`;
  }
  set hass(hass) {
    this._hass = hass;
    if (!this._base) this._base = echelonDetectBase(hass.states);
    if (!this._base) return;
    this._ensure();
    if (this._cards) this._cards.forEach((c) => (c.hass = hass));
  }
  getCardSize() { return 8; }
  async _ensure() {
    if (this._cards || this._loading || !window.loadCardHelpers) return;
    this._loading = true;
    try {
      const helpers = await window.loadCardHelpers();
      const hours = this._config.hours_to_show ?? 1;
      const hist = helpers.createCardElement({
        type: "history-graph", title: "This ride", hours_to_show: hours,
        entities: [`sensor.${this._base}_cadence`, `sensor.${this._base}_power`],
      });
      const stat = helpers.createCardElement({
        type: "statistics-graph", title: "Miles per day", chart_type: "bar",
        period: "day", stat_types: ["change"],
        entities: [`sensor.${this._base}_total_distance`],
      });
      this._cards = [hist, stat];
      this._cards.forEach((c) => (c.hass = this._hass));
      const root = this.shadowRoot.getElementById("root");
      root.innerHTML = "";
      this._cards.forEach((c) => root.appendChild(c));
    } catch (e) { /* graphs unavailable */ }
    this._loading = false;
  }
}
customElements.define("echelon-graph-card", EchelonGraphCard);

window.customCards = window.customCards || [];
window.customCards.push(
  { type: "echelon-ride-card", name: "Echelon Ride Card", description: "Map background with green ride stats overlaid" },
  { type: "echelon-stats-card", name: "Echelon Stats", description: "Live ride numbers in green chips" },
  { type: "echelon-control-card", name: "Echelon Controls", description: "Connect toggle and route switcher" },
  { type: "echelon-graph-card", name: "Echelon Graphs", description: "Cadence/power history and miles per day" }
);
