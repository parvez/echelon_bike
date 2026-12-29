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
 */
class EchelonRideCard extends HTMLElement {
  setConfig(config) {
    this._config = config || {};
    if (this._config.prefix) this._setBase(this._config.prefix.replace(/^sensor\./, ""));
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = this._template();
    this._wire();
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
    if (this._map) {
      this._map.hass = hass;
      if (!this._drawRoute() && !this._drawnClean) this._applyPaths();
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
      map.themeMode = "dark";
      map.style.cssText = "position:absolute;inset:0;height:100%;width:100%;display:block;";
      this._map = map;
      this._applyPaths();
      if (bg) { bg.innerHTML = ""; bg.appendChild(map); }
      // Draw the solid route line once Leaflet is ready inside ha-map.
      [200, 600, 1500, 3000].forEach((t) => setTimeout(() => this._drawRoute(), t));
    } catch (e) {
      if (bg) bg.innerHTML = `<div class="mapfail">Map unavailable<br><small>${String(e.message || e)}</small></div>`;
      console.warn("echelon-ride-card:", e);
    }
    this._mapLoading = false;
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

    if (this._routePts !== pts) {               // route changed → rebuild
      this._routePts = pts;
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + this._haversineMi(pts[i - 1], pts[i]));
      this._routeCum = cum;
      if (this._fullLine) { this._fullLine.remove(); this._fullLine = null; }
      if (this._coverLine) { this._coverLine.remove(); this._coverLine = null; }
    }
    if (!this._fullLine) {
      this._fullLine = L.polyline(pts, { color: "#b6ff3a", opacity: 0.28, weight: 3, interactive: false }).addTo(lmap);
      this._coverLine = L.polyline([pts[0]], { color: "#b6ff3a", opacity: 1, weight: 4, interactive: false }).addTo(lmap);
      try { lmap.fitBounds(this._fullLine.getBounds(), { padding: [18, 18] }); } catch (e) { /* ignore */ }
      m.autoFit = false;   // we frame the route ourselves
      m.paths = [];        // make sure no dotted path is shown
      this._drawnClean = true;
    }
    const cum = this._routeCum, total = cum[cum.length - 1] || 1;
    let mi = this._num("distance");
    mi = ((mi % total) + total) % total;
    let idx = 0;
    while (idx < cum.length - 1 && cum[idx + 1] <= mi) idx++;
    const covered = pts.slice(0, idx + 1);
    const tr = this._hass.states[this._tracker];
    if (tr && tr.attributes && tr.attributes.latitude != null) {
      covered.push([tr.attributes.latitude, tr.attributes.longitude]);
    }
    this._coverLine.setLatLngs(covered.length > 1 ? covered : [pts[0], pts[0]]);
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
    let m = this._num("distance");           // miles ridden this session
    m = ((m % total) + total) % total;       // wrap for looping routes
    if (Math.abs(m - (this._lastM ?? -1)) < 0.02 && this._map.paths) return;  // throttle
    this._lastM = m;

    let idx = 0;
    while (idx < cum.length - 1 && cum[idx + 1] <= m) idx++;
    const covered = pts.slice(0, idx + 1);
    const tr = this._hass.states[this._tracker];
    if (tr && tr.attributes && tr.attributes.latitude != null) {
      covered.push([tr.attributes.latitude, tr.attributes.longitude]);  // exact dot position
    }

    const wrap = (arr) => arr.map((p) => ({ point: p }));  // ha-map wants {point:[lat,lon]}
    this._map.paths = [
      { points: wrap(pts), color: "rgba(182,255,58,0.25)" },                  // whole route, faint
      { points: wrap(covered.length > 1 ? covered : [pts[0], pts[0]]), color: "#b6ff3a" }, // ridden, bright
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

    this._set("stat-power", Math.round(this._num("power")), "W");
    this._set("stat-res", Math.round(this._num("resistance")), "");
    this._set("stat-dist", this._num("distance").toFixed(2), "mi");
    this._set("stat-cals", Math.round(this._num("calories")), "kcal");
    this._set("stat-total", this._num("total_distance").toFixed(1), "mi");

    // The top-right chip is the connect control and the status, in one.
    let label, color, glow;
    if (!on) { label = "Connect"; color = "#8a907f"; glow = "none"; }
    else if (connected) { label = "Connected"; color = "var(--ec-green)"; glow = "0 0 10px var(--ec-green)"; }
    else { label = "Connecting\u2026"; color = "#f5c518"; glow = "none"; }
    const dot = r.getElementById("dot");
    dot.style.background = color;
    dot.style.boxShadow = glow;
    r.getElementById("status").textContent = label;
    r.getElementById("status-chip").classList.toggle("on", on);

    this._styleTrail();
  }

  _template() {
    const name = (this._config && this._config.name) || "Ride";
    const h = this._config && this._config.height;
    // Number -> px; string like "100vh"/"100%"/"90vh" -> used as-is; default 460px.
    const heightCss = h == null ? "460px" : (typeof h === "number" ? `${h}px` : String(h));
    // Fullscreen (viewport-sized or explicit) -> square off the corners.
    const fullscreen = this._config.fullscreen === true || (typeof h === "string" && /vh|dvh|%/.test(h));
    const radiusCss = fullscreen ? "0" : "24px";
    const borderCss = fullscreen ? "none" : "1px solid rgba(182,255,58,.18)";
    const shadowCss = fullscreen ? "none" : "0 10px 30px rgba(0,0,0,.45)";
    return `
      <style>
        :host { --ec-green:#b6ff3a; --ec-green2:#7bdc00; display:block; height:100%; }
        #card {
          position: relative; overflow: hidden; border-radius: ${radiusCss};
          height: ${heightCss}; min-height: 360px;
          color: #fff; font-family: var(--paper-font-body1_-_font-family, sans-serif);
          box-shadow: ${shadowCss};
          border: ${borderCss};
          background: #0a0c08;
        }
        /* Background: real HA map */
        #mapbg {
          position: absolute; inset: 0; z-index: 0;
          --ha-card-border-radius: 0px; --ha-card-border-width: 0px;
          --ha-card-box-shadow: none; --ha-card-background: #0a0c08;
        }
        #mapbg > * { height: 100% !important; }
        #mapbg ha-card { border: 0 !important; height: 100% !important; }
        .mapfail { position:absolute; inset:0; display:grid; place-items:center; text-align:center;
          color:#cdd3c2; font-size:14px; padding:20px; background:#0a0c08; }
        .mapfail small { color:#8a907f; }
        /* Scrims for legibility + green tint */
        .scrim {
          position: absolute; inset: 0; z-index: 1; pointer-events: none;
          background:
            radial-gradient(120% 70% at 85% -10%, rgba(182,255,58,.14), transparent 55%),
            linear-gradient(to top, rgba(8,10,6,.96) 0%, rgba(8,10,6,.55) 24%, rgba(8,10,6,0) 46%);
        }
        .topbar {
          position: absolute; top: 12px; left: 12px; right: 12px; z-index: 3;
          display: flex; align-items: center; justify-content: space-between;
        }
        .brand { display:flex; align-items:center; gap:9px; font-weight:700; letter-spacing:.3px;
          background: rgba(8,10,6,.55); backdrop-filter: blur(6px);
          padding: 7px 12px 7px 8px; border-radius: 999px; border:1px solid rgba(255,255,255,.08); }
        .brand .logo { width:28px; height:28px; border-radius:9px;
          background:linear-gradient(135deg,var(--ec-green),var(--ec-green2));
          display:grid; place-items:center; color:#0a0c08; }
        .brand .logo svg { width:18px; height:18px; }
        .status { display:flex; align-items:center; gap:7px; font-size:12px; font-weight:600; color:#e6ead9;
          background: rgba(8,10,6,.6); backdrop-filter: blur(6px); cursor:pointer; user-select:none;
          padding: 8px 14px; border-radius: 999px; border:1px solid rgba(255,255,255,.12);
          transition: background .2s ease, border-color .2s ease; }
        .status:hover { background: rgba(8,10,6,.8); border-color: rgba(182,255,58,.4); }
        .status.on { border-color: rgba(182,255,58,.5); }
        #dot { width:9px; height:9px; border-radius:50%; background:#666; }
        /* Foreground sheet */
        .sheet { position: absolute; left:0; right:0; bottom:0; z-index: 3; padding: 14px 16px 16px; }
        .hero { display:flex; align-items:center; gap:16px; margin-bottom: 12px; }
        .ring-wrap { position:relative; width:104px; height:104px; flex:0 0 auto; }
        .ring-wrap svg { transform:rotate(-90deg); }
        .ring-bg { fill:none; stroke:rgba(255,255,255,.14); stroke-width:9; }
        #ring { fill:none; stroke:var(--ec-green); stroke-width:9; stroke-linecap:round;
          transition:stroke-dasharray .4s ease; filter:drop-shadow(0 0 6px rgba(182,255,58,.6)); }
        .ring-center { position:absolute; inset:0; display:grid; place-items:center; text-align:center; }
        #ring-val { font-size:26px; font-weight:800; line-height:1; }
        .ring-center small { color:#cdd3c2; font-size:10px; letter-spacing:1px; }
        .speed { flex:1; min-width:0; }
        .speed .big { font-size: clamp(38px, 12vw, 54px); font-weight:800; line-height:.95; }
        .speed .big span { font-size:18px; color:var(--ec-green); margin-left:6px; }
        .speed .sub { color:#cdd3c2; font-size:13px; margin-top:4px; }
        .speed .sub b { color:#fff; }
        .chips { display:grid; grid-template-columns:repeat(5,1fr); gap:8px; }
        .chip { background:rgba(255,255,255,.07); border:1px solid rgba(255,255,255,.08);
          border-radius:14px; padding:9px 6px; text-align:center; backdrop-filter: blur(3px); min-width:0; }
        .chip .label { color:#cdd3c2; font-size:10px; text-transform:uppercase; letter-spacing:.4px;
          white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
        .chip .v { font-size: clamp(15px, 4.6vw, 20px); font-weight:800; }
        .chip .u { font-size:11px; color:#cdd3c2; margin-left:2px; font-weight:500; }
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
            ${name}
          </div>
          <div class="status" id="status-chip"><span id="dot"></span><span id="status">Connect</span></div>
        </div>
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
              <div class="big" id="speed">0.0<span>mph</span></div>
              <div class="sub">Elapsed <b id="time">0:00</b></div>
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

/* Shared helpers for the simpler cards below. */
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
    set("distance", n("distance").toFixed(2));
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
        :host { --g:#b6ff3a; }
        .wrap { border-radius:18px; padding:14px; color:#fff;
          font-family:var(--paper-font-body1_-_font-family,sans-serif);
          background:linear-gradient(160deg,#10140c,#0a0c08); border:1px solid rgba(182,255,58,.15); }
        .grid { display:grid; grid-template-columns:repeat(3,1fr); gap:10px; }
        .chip { background:rgba(255,255,255,.05); border:1px solid rgba(255,255,255,.07);
          border-radius:14px; padding:12px; text-align:center; }
        .l { color:#9aa08f; font-size:11px; text-transform:uppercase; letter-spacing:.5px; }
        .v { font-size:24px; font-weight:800; margin-top:3px; }
        .v small { font-size:12px; color:#9aa08f; margin-left:3px; font-weight:500; }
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
      el.innerHTML = opts.map((o) => `<option value="${o}">${o}</option>`).join("");
    }
    if (sel) el.value = sel.state;
    el.disabled = !sel;
  }
  _tpl() {
    return `
      <style>
        :host { --g:#b6ff3a; }
        .wrap { border-radius:18px; padding:16px; color:#fff; display:flex; flex-direction:column; gap:14px;
          font-family:var(--paper-font-body1_-_font-family,sans-serif);
          background:linear-gradient(160deg,#10140c,#0a0c08); border:1px solid rgba(182,255,58,.15); }
        .row { display:flex; align-items:center; justify-content:space-between; gap:12px; }
        .status { display:flex; align-items:center; gap:8px; font-weight:600; }
        #dot { width:10px; height:10px; border-radius:50%; background:#666; }
        #toggle { border:none; cursor:pointer; border-radius:999px; padding:12px 22px; font-weight:700;
          font-size:14px; background:#2a2f22; color:#cfe8a0; transition:all .2s ease; }
        #toggle.on { background:linear-gradient(135deg,var(--g),#7bdc00); color:#0a0c08;
          box-shadow:0 6px 18px rgba(182,255,58,.35); }
        label { color:#9aa08f; font-size:11px; text-transform:uppercase; letter-spacing:.5px; display:block; margin-bottom:6px; }
        select { width:100%; box-sizing:border-box; background:#1a1f14; color:#fff;
          border:1px solid rgba(255,255,255,.12); border-radius:12px; padding:12px; font-size:14px; }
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
