import HTML from './page.html';
// Premier Weather Worker: serves the page and one same-origin JSON feed.
// It asks several free sources the same questions and blends their answers into one best reading,
// weighting each source by what it is good at and reporting how well they agree.
// Free, no key: National Weather Service (api.weather.gov: station observations, hourly grid forecast, alerts),
//   Aviation Weather Center METARs (aviationweather.gov: the airport reports, minutes after they are taken),
//   NOAA MRMS radar rainfall (mapservices.weather.noaa.gov), EPA UV index, NOAA ACIS normals.
// Free with a setting: Pirate Weather (env.PIRATE_KEY: HRRR-based hourly and minute-by-minute radar nowcast),
//   MET Norway (env.CONTACT: ECMWF-based forecast, CC BY 4.0, needs a contact in the User-Agent).
// Optional: env.DB (a D1 database) keeps forecasts and what actually happened, so weights can be scored and tuned.
const TZ = 'America/Chicago';
const UA = { 'User-Agent': 'PremierWeather/1.0 (crew weather page)', Accept: 'application/geo+json' };
const LOCS = {
  norman: { name: 'Norman', lat: 35.2226, lon: -97.4395, zip: '73069', station: 'KOUN' },
  moore: { name: 'Moore', lat: 35.3395, lon: -97.4867, zip: '73160', station: 'KOUN' },
  newcastle: { name: 'Newcastle', lat: 35.2473, lon: -97.5995, zip: '73065', station: 'KOUN' },
};
// Airport weather stations around the three towns (ASOS): Norman Westheimer, Tinker AFB, Will Rogers, Wiley Post
const STATIONS = { KOUN: { name: 'Norman airport', lat: 35.2456, lon: -97.4721 }, KTIK: { name: 'Tinker AFB', lat: 35.4147, lon: -97.3866 }, KOKC: { name: 'Will Rogers airport', lat: 35.3931, lon: -97.6007 }, KPWA: { name: 'Wiley Post airport', lat: 35.5342, lon: -97.6471 } };
// How much each source counts, by what it is good at. Tune here, or with env.WEIGHTS (JSON), or let env.AUTO_WEIGHTS score them.
const WEIGHTS = {
  now: { station: 1.0, pirate: 0.35, nwsGrid: 0.25 },      // current conditions: a nearby station reading beats any model
  hour: { nws: 1.0, pirate: 0.8, met: 0.5 },              // hourly forecast: NWS forecasters first, HRRR next, ECMWF third
  pirateShortBoost: 1.4,                                   // HRRR is strongest in the first 18 hours
};
const TOL = { t: 2, wind: 4, gust: 6, pop: 15, cloud: 20 }; // how close counts as "agree"
const KT = 1.15078, MS = 2.23694;
const NORMAL_SIDS = ['KOUN', 'OUN', 'OKCthr'];

const partsFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function wall(ms) { const p = {}; for (const x of partsFmt.formatToParts(ms)) p[x.type] = x.value; return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; }
function addDays(d, n) { const t = new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10) + n)); return t.toISOString().slice(0, 10); }
function sun(date, lat, lon, alt) {
  const rad = Math.PI / 180, y = +date.slice(0, 4), m = +date.slice(5, 7), d = +date.slice(8, 10);
  const J = Date.UTC(y, m - 1, d, 12) / 864e5 + 2440587.5, n = Math.round(J - 2451545 + 0.0008), Js = n - lon / 360;
  const M = (357.5291 + 0.98560028 * Js) % 360, C = 1.9148 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 0.0003 * Math.sin(3 * M * rad);
  const L = (M + C + 282.9372) % 360, Jt = 2451545 + Js + 0.0053 * Math.sin(M * rad) - 0.0069 * Math.sin(2 * L * rad);
  const dec = Math.asin(Math.sin(L * rad) * Math.sin(23.44 * rad));
  const cw = (Math.sin(alt * rad) - Math.sin(lat * rad) * Math.sin(dec)) / (Math.cos(lat * rad) * Math.cos(dec));
  const w = Math.acos(Math.max(-1, Math.min(1, cw))) / rad, ms = j => (j - 2440587.5) * 864e5;
  return { rise: ms(Jt - w / 360), set: ms(Jt + w / 360) };
}
const cToF = c => c == null ? null : c * 9 / 5 + 32;
const kmhToMph = k => k == null ? null : k / 1.609344;

// Small in-memory cache per source, so each feed is asked only as often as it really updates.
// (workers.dev has no shared edge cache, so this is what keeps us polite.) A failed fetch falls back to the last good copy.
const MEM = new Map();
async function memo(key, ttl, fn) {
  const e = MEM.get(key), now = Date.now();
  if (e && now - e.t < ttl * 1000) return e.v;
  try { const v = await fn(); MEM.set(key, { t: now, v }); return v; }
  catch (err) { if (e) return e.v; throw err; }
}
async function getJSON(url, opts = {}, ttl = 600) {
  return memo(url, ttl, async () => {
    const r = await fetch(url, { headers: UA, cf: { cacheTtl: ttl, cacheEverything: true }, ...opts });
    if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
    const j = await r.json(); j.__at = Date.now(); return j;
  });
}
const miles = (a, b, c, d) => { const r = Math.PI / 180, x = (d - b) * r * Math.cos((a + c) / 2 * r), y = (c - a) * r; return 3958.8 * Math.hypot(x, y); };
function durHours(iso) { const m = /P(?:(\d+)D)?T?(?:(\d+)H)?/.exec(iso); return (+(m[1] || 0)) * 24 + (+(m[2] || 0)) || 1; }
// Expand NWS grid series ("2026-12-31T12:00:00+00:00/PT3H") into a map of hour-start ms -> value
function expand(series) {
  const out = new Map();
  for (const v of (series && series.values) || []) {
    const [start, dur] = v.validTime.split('/');
    const t0 = Date.parse(start), h = durHours(dur);
    for (let i = 0; i < h; i++) out.set(t0 + i * 36e5, v.value);
  }
  return out;
}
function gridCode(wx, pop, sky) {
  const kinds = (wx || []).filter(w => w && w.weather).map(w => w.weather);
  if (pop >= 40) {
    if (kinds.includes('thunderstorms')) return 95;
    if (kinds.includes('freezing_rain') || kinds.includes('freezing_drizzle')) return 66;
    if (kinds.includes('snow') || kinds.includes('snow_showers')) return pop >= 70 ? 73 : 71;
    if (kinds.includes('sleet')) return 77;
    if (kinds.includes('drizzle')) return 53;
    if (kinds.some(k => k.startsWith('rain'))) return pop >= 70 ? 63 : 61;
  }
  if (kinds.includes('fog')) return 45;
  if (sky == null) return 2;
  return sky < 15 ? 0 : sky < 35 ? 1 : sky < 70 ? 2 : 3;
}
function textCode(t) {
  t = (t || '').toLowerCase();
  if (!t) return null;
  if (t.includes('thunder')) return 95;
  if (t.includes('freezing')) return 66;
  if (t.includes('snow')) return 73;
  if (t.includes('drizzle')) return 53;
  if (t.includes('rain') || t.includes('shower')) return t.includes('light') ? 61 : 63;
  if (t.includes('fog') || t.includes('mist') || t.includes('haze')) return 45;
  if (t.includes('overcast') || t.includes('mostly cloudy') || t === 'cloudy') return 3;
  if (t.includes('partly')) return 2;
  if (t.includes('few') || t.includes('mostly clear') || t.includes('mostly sunny')) return 1;
  if (t.includes('clear') || t.includes('sunny') || t.includes('fair')) return 0;
  return null;
}

async function uvToday(zip) {
  try {
    const rows = await getJSON(`https://data.epa.gov/efservice/getEnvirofactsUVHOURLY/ZIP/${zip}/JSON`, { headers: { Accept: 'application/json' } }, 1800);
    const out = {};
    for (const r of rows) {
      // "DEC/31/2026 07 AM"
      const m = /^(\w{3})\/(\d{2})\/(\d{4}) (\d{2}) (AM|PM)$/.exec(r.DATE_TIME || ''); if (!m) continue;
      const mon = 'JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC'.indexOf(m[1].toUpperCase()) / 3 + 1;
      let h = +m[4] % 12; if (m[5] === 'PM') h += 12;
      out[`${m[3]}-${String(mon).padStart(2, '0')}-${m[2]}T${String(h).padStart(2, '0')}:00`] = +r.UV_VALUE;
    }
    return out;
  } catch (e) { return {}; }
}
async function normals(today) {
  for (const sid of NORMAL_SIDS) {
    try {
      const r = await fetch('https://data.rcc-acis.org/StnData', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA['User-Agent'] },
        body: JSON.stringify({ sid, sdate: addDays(today, -1), edate: addDays(today, 9), elems: [{ name: 'maxt', normal: '1' }, { name: 'mint', normal: '1' }] }),
        cf: { cacheTtl: 86400, cacheEverything: true },
      });
      if (!r.ok) continue;
      const j = await r.json();
      if (!j.data) continue;
      const out = {};
      for (const [d, hi, lo] of j.data) if (!isNaN(parseFloat(hi))) out[d.slice(5)] = { hi: parseFloat(hi), lo: parseFloat(lo) };
      if (Object.keys(out).length) return { station: (j.meta && j.meta.name) || sid, byDay: out };
    } catch (e) { }
  }
  return null;
}

/* ---------- blending: many sources, one best reading ---------- */
const rad = Math.PI / 180;
function wmean(c) { let s = 0, w = 0; for (const x of c) if (x.v != null && isFinite(x.v) && x.w > 0) { s += x.v * x.w; w += x.w; } return w ? s / w : null; }
function wspread(c, m) { const v = c.filter(x => x.v != null && isFinite(x.v) && x.w > 0); if (v.length < 2 || m == null) return null; let s = 0, w = 0; for (const x of v) { s += x.w * (x.v - m) ** 2; w += x.w; } return Math.sqrt(s / w); }
function dirMean(c) { let x = 0, y = 0, w = 0; for (const d of c) if (d.v != null && isFinite(d.v) && d.w > 0) { x += d.w * Math.cos(d.v * rad); y += d.w * Math.sin(d.v * rad); w += d.w; } return w ? ((Math.atan2(y, x) / rad) + 360) % 360 : null; }
const confOf = (n, sp, tol) => n < 2 || sp == null ? 'single' : sp <= tol ? 'high' : sp <= tol * 2 ? 'medium' : 'low';
const RANK = { single: 0, high: 3, medium: 2, low: 1 };
const worst = (...cs) => cs.filter(c => c && c !== 'single').sort((a, b) => RANK[a] - RANK[b])[0] || 'single';
function medianConf(cs) { const r = cs.filter(c => c && c !== 'single').map(c => RANK[c]).sort((a, b) => a - b); if (!r.length) return 'single'; const m = r[Math.floor((r.length - 1) / 2)]; return Object.keys(RANK).find(k => RANK[k] === m); }
function blendVar(c, tol) { const v = wmean(c), n = c.filter(x => x.v != null && isFinite(x.v) && x.w > 0).length; return { v, n, conf: confOf(n, wspread(c, v), tol) }; }
// Feels like from the blended numbers (NWS wind chill and heat index formulas), so it always matches the temperature shown
function feelsLike(t, wind, rh) {
  if (t == null) return null;
  if (t <= 50 && wind > 3) return 35.74 + 0.6215 * t - 35.75 * wind ** 0.16 + 0.4275 * t * wind ** 0.16;
  if (t >= 80 && rh != null) return -42.379 + 2.04901523 * t + 10.14333127 * rh - .22475541 * t * rh - .00683783 * t * t - .05481717 * rh * rh + .00122874 * t * t * rh + .00085282 * t * rh * rh - .00000199 * t * t * rh * rh;
  return t;
}
function rhFrom(t, dew) { if (t == null || dew == null) return null; const c = (t - 32) * 5 / 9, d = (dew - 32) * 5 / 9; return 100 * Math.exp(17.625 * d / (243.04 + d)) / Math.exp(17.625 * c / (243.04 + c)); }
function metarCode(m) {
  const wx = (m.wxString || '').toUpperCase();
  if (/TS/.test(wx)) return 95; if (/FZRA|FZDZ/.test(wx)) return 66; if (/SN|SG/.test(wx)) return /\+SN/.test(wx) ? 75 : /-SN/.test(wx) ? 71 : 73;
  if (/PL|GS/.test(wx)) return 77; if (/DZ/.test(wx)) return 53; if (/SH/.test(wx)) return 80; if (/RA/.test(wx)) return /\+RA/.test(wx) ? 65 : /-RA/.test(wx) ? 61 : 63;
  if (/FG/.test(wx)) return 45; if (/BR|HZ/.test(wx)) return 45;
  const cov = (m.clouds || []).map(c => c.cover); if (cov.includes('OVC') || cov.includes('BKN') || cov.includes('OVX')) return 3; if (cov.includes('SCT')) return 2; if (cov.includes('FEW')) return 1; return 0;
}
const metarText = m => { const c = metarCode(m); const wx = (m.wxString || ''); return { code: c, text: ({ 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: (m.clouds || []).some(x => x.cover === 'OVC') ? 'Overcast' : 'Mostly cloudy', 45: /FG/.test(wx) ? 'Fog' : 'Mist', 53: 'Drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Sleet', 80: 'Rain showers', 95: 'Thunderstorms' })[c] }; };

/* ---------- each source, fetched only as often as it updates ---------- */
async function metars() { // AWC: reports land within minutes; hourly near :53 plus special reports when weather changes
  const ids = Object.keys(STATIONS).join(',');
  const j = await getJSON(`https://aviationweather.gov/api/data/metar?ids=${ids}&format=json&hours=2`, { headers: { 'User-Agent': UA['User-Agent'], Accept: 'application/json' } }, 60);
  const latest = {};
  for (const m of Array.isArray(j) ? j : Object.values(j).filter(x => x && x.icaoId)) { const t = (m.obsTime || 0) * 1000; if (!latest[m.icaoId] || t > latest[m.icaoId].ms) latest[m.icaoId] = { ...m, ms: t }; }
  return latest;
}
async function iemNow(id) { // Iowa Environmental Mesonet: the same airport sensors, usually within minutes, plus the rain gauge's last hour
  const q = `api/1/currents.json?network=OK_ASOS&station=${id.replace(/^K/, '')}`;
  const j = await getJSON(`https://iem.weather.im/${q}`, {}, 60).catch(() => getJSON(`https://mesonet.agron.iastate.edu/${q}`, {}, 60));
  const r = (j.data || [])[0]; if (!r || r.tmpf == null) return null;
  const clouds = [r.skyc1, r.skyc2, r.skyc3, r.skyc4].filter(Boolean).map(cover => ({ cover }));
  return { icaoId: id, ms: Date.parse(r.utc_valid), temp: (r.tmpf - 32) * 5 / 9, dewp: r.dwpf != null ? (r.dwpf - 32) * 5 / 9 : null, wspd: r.sknt, wgst: r.gust, wdir: r.drct, visib: r.vsby >= 10 ? '10+' : String(r.vsby), wxString: r.wxcodes ? [].concat(r.wxcodes).join(' ') : '', clouds, phour: r.phour, src: 'IEM' };
}
async function radarHour(l) { // NOAA MRMS radar-estimated rain over the last hour, 1 km, updates about 4 minutes after each hour
  const geo = encodeURIComponent(JSON.stringify({ x: l.lon, y: l.lat, spatialReference: { wkid: 4326 } }));
  const rr = encodeURIComponent(JSON.stringify({ rasterFunction: 'rft_1hr' }));
  const j = await getJSON(`https://mapservices.weather.noaa.gov/raster/rest/services/obs/mrms_qpe/ImageServer/identify?geometry=${geo}&geometryType=esriGeometryPoint&returnGeometry=false&returnCatalogItems=false&renderingRule=${rr}&f=json`, { headers: { 'User-Agent': UA['User-Agent'], Accept: 'application/json' } }, 300);
  const v = parseFloat(j.value); return isFinite(v) ? Math.max(0, v) : null;
}
async function pirate(l, key) { // Pirate Weather free plan: 10,000 calls a month, commercial use allowed. 20 min cache = about 6,500 a month for 3 towns.
  if (!key) return null;
  return getJSON(`https://api.pirateweather.net/forecast/${encodeURIComponent(key)}/${l.lat},${l.lon}?units=us&exclude=alerts`, { headers: { Accept: 'application/json' } }, 1200);
}
async function metno(l, contact) { // MET Norway Locationforecast: free, CC BY 4.0, asks for a contact in the User-Agent and no repeat before Expires
  if (!contact) return null;
  return getJSON(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${l.lat.toFixed(4)}&lon=${l.lon.toFixed(4)}`, { headers: { 'User-Agent': `PremierWeather/1.0 ${contact}`, Accept: 'application/json' } }, 1800);
}
const safe = p => p.then(v => ({ ok: true, v }), e => ({ ok: false, err: String(e.message || e) }));

async function build(key, env = {}) {
  const l = LOCS[key];
  let W = WEIGHTS; try { if (env.WEIGHTS) W = { ...WEIGHTS, ...JSON.parse(env.WEIGHTS) }; } catch (e) { }
  if (env.DB && env.AUTO_WEIGHTS) W = await autoWeights(env.DB, W).catch(() => W);
  const pt = await getJSON(`https://api.weather.gov/points/${l.lat},${l.lon}`, {}, 86400);
  const P = pt.properties;
  const station = l.station;
  const now = Date.now(), nowS = wall(now), today = nowS.slice(0, 10);
  const [gridR, latestR, obsListR, alertsR, uv, norm, metR, mrmsR, iemR, pwR, mnR] = await Promise.all([
    safe(getJSON(P.forecastGridData, {}, 900)),
    safe(getJSON(`https://api.weather.gov/stations/${station}/observations/latest`, {}, 120)),
    safe(getJSON(`https://api.weather.gov/stations/${station}/observations?start=${new Date(now - 48 * 36e5).toISOString().slice(0, 19)}Z`, {}, 900)),
    safe(getJSON(`https://api.weather.gov/alerts/active?point=${l.lat},${l.lon}`, {}, 30)),
    uvToday(l.zip),
    normals(today),
    safe(metars()), safe(radarHour(l)), safe(Promise.all(Object.keys(STATIONS).map(id => iemNow(id).catch(() => null)))), safe(pirate(l, env.PIRATE_KEY)), safe(metno(l, env.CONTACT)),
  ]);
  if (!gridR.ok) throw new Error('NWS forecast ' + gridR.err);
  const grid = gridR.v, latest = latestR.ok ? latestR.v : null, obsList = obsListR.ok ? obsListR.v : null, alertsJ = alertsR.ok ? alertsR.v : { features: [] };
  const g = grid.properties;
  const S = {
    t: expand(g.temperature), feels: expand(g.apparentTemperature), rh: expand(g.relativeHumidity), dew: expand(g.dewpoint),
    wind: expand(g.windSpeed), gust: expand(g.windGust), dir: expand(g.windDirection), pop: expand(g.probabilityOfPrecipitation),
    qpf: expand(g.quantitativePrecipitation), sky: expand(g.skyCover), wx: expand(g.weather), vis: expand(g.visibility),
  };
  const qpfDur = new Map(); // QPF is a total over its period: spread it per hour
  for (const v of (g.quantitativePrecipitation && g.quantitativePrecipitation.values) || []) {
    const [s, d] = v.validTime.split('/'), h = durHours(d), t0 = Date.parse(s);
    for (let i = 0; i < h; i++) qpfDur.set(t0 + i * 36e5, h);
  }
  // Other models, by hour start
  const PW = new Map(), MN = new Map();
  const pw = pwR.ok ? pwR.v : null, mn = mnR.ok ? mnR.v : null;
  for (const h of (pw && pw.hourly && pw.hourly.data) || []) PW.set(h.time * 1000, { t: h.temperature, wind: h.windSpeed, gust: h.windGust, dir: h.windBearing, pop: h.precipProbability != null ? h.precipProbability * 100 : null, precip: h.precipIntensity, cloud: h.cloudCover != null ? h.cloudCover * 100 : null, rh: h.humidity != null ? h.humidity * 100 : null, dew: h.dewPoint });
  for (const s of (mn && mn.properties && mn.properties.timeseries) || []) {
    const n1 = s.data && s.data.next_1_hours; if (!n1) continue; const d = s.data.instant.details;
    MN.set(Date.parse(s.time), { t: cToF(d.air_temperature), wind: d.wind_speed != null ? d.wind_speed * MS : null, gust: d.wind_speed_of_gust != null ? d.wind_speed_of_gust * MS : null, dir: d.wind_from_direction, pop: n1.details && n1.details.probability_of_precipitation, precip: n1.details && n1.details.precipitation_amount != null ? n1.details.precipitation_amount / 25.4 : null, cloud: d.cloud_area_fraction, rh: d.relative_humidity, dew: cToF(d.dew_point_temperature) });
  }
  const startHour = Math.floor(now / 6e4) * 6e4 - ((+nowS.slice(11, 13)) * 60 + (+nowS.slice(14, 16))) * 6e4; // local midnight today
  const hours = [], raw = [];
  for (let t = startHour; ; t += 36e5) {
    if (!S.t.has(t)) { if (t > now + 36e5) break; else continue; }
    const time = wall(t).slice(0, 13) + ':00', date = time.slice(0, 10), sd = sun(date, l.lat, l.lon, -0.833);
    const n = { t: cToF(S.t.get(t)), wind: kmhToMph(S.wind.get(t)) ?? 0, gust: kmhToMph(S.gust.get(t) ?? S.wind.get(t)) ?? 0, dir: S.dir.get(t) ?? 0, pop: S.pop.get(t) ?? 0, precip: ((S.qpf.get(t) ?? 0) / (qpfDur.get(t) || 1)) / 25.4, cloud: S.sky.get(t) ?? null, rh: S.rh.get(t), dew: cToF(S.dew.get(t)) };
    const lead = (t - now) / 36e5, past = t < now - 36e5;
    const p = past ? null : PW.get(t), m = past ? null : MN.get(t);
    const wp = W.hour.pirate * (lead < 18 ? W.pirateShortBoost : 1), src = [['nws', n, W.hour.nws], ['pirate', p, wp], ['met', m, W.hour.met]].filter(x => x[1]);
    const pick = k => src.map(([id, o, w]) => ({ id, v: o[k], w }));
    const bt = blendVar(pick('t'), TOL.t), bw = blendVar(pick('wind'), TOL.wind), bg = blendVar(pick('gust'), TOL.gust), bp = blendVar(pick('pop'), TOL.pop);
    const cloud = wmean(pick('cloud')), rh = wmean(pick('rh')) ?? n.rh, dew = wmean(pick('dew')) ?? n.dew, gust = Math.max(bg.v ?? 0, bw.v ?? 0);
    const precip = wmean(pick('precip')) ?? 0, pop = bp.v ?? 0;
    if (!past) raw.push({ valid: t, nws: n, pirate: p || null, met: m || null });
    hours.push({
      time, t: bt.v, feels: feelsLike(bt.v, bw.v, rh), rh, dew, wind: bw.v ?? 0, gust, dir: dirMean(pick('dir')) ?? n.dir,
      pop, precip, cloud, code: gridCode(S.wx.get(t), pop, cloud), uv: uv[time] ?? null,
      isDay: t >= sd.rise && t < sd.set, vis: S.vis.has(t) ? S.vis.get(t) / 1609.34 : 10,
      n: src.length, conf: worst(bt.conf, bp.conf, bw.conf),
    });
    if (hours.length > 24 * 8) break;
  }
  // days from hours
  const byDate = {};
  for (const h of hours) (byDate[h.time.slice(0, 10)] ||= []).push(h);
  const days = Object.entries(byDate).filter(([d, hs]) => d === today || (d > today && hs.length >= 12)).map(([date, hs]) => {
    const dayHs = hs.filter(h => +h.time.slice(11, 13) >= 7 && +h.time.slice(11, 13) <= 19);
    const wet = dayHs.filter(h => h.code >= 45 && h.code !== 0).sort((a, b) => b.code - a.code)[0];
    const skyMid = dayHs.map(h => h.code).filter(c => c <= 3).sort()[Math.floor(dayHs.length / 2)] ?? 2;
    const uvs = hs.map(h => h.uv).filter(v => v != null);
    return {
      date, code: wet ? wet.code : skyMid, hi: Math.max(...hs.map(h => h.t)), lo: Math.min(...hs.map(h => h.t)),
      pop: Math.max(...hs.map(h => h.pop)), rain: hs.reduce((s, h) => s + h.precip, 0),
      wind: Math.max(...hs.map(h => h.wind)), gust: Math.max(...hs.map(h => h.gust)), uv: uvs.length ? Math.max(...uvs) : null,
      conf: medianConf(hs.filter(h => h.time >= nowS.slice(0, 13)).map(h => h.conf)), n: Math.max(...hs.map(h => h.n)),
    };
  });
  // today's real high/low so far from observations, and yesterday from observations
  const obs = ((obsList && obsList.features) || []).map(f => f.properties).filter(o => o.temperature && o.temperature.value != null);
  const obsBy = {};
  for (const o of obs) (obsBy[wall(Date.parse(o.timestamp)).slice(0, 10)] ||= []).push(cToF(o.temperature.value));
  const yd = addDays(today, -1);
  if (obsBy[yd] && obsBy[yd].length >= 12) days.unshift({ date: yd, code: 2, hi: Math.max(...obsBy[yd]), lo: Math.min(...obsBy[yd]), pop: 0, rain: 0, wind: 0, gust: 0, uv: null, observed: true });
  const td = days.find(d => d.date === today);

  /* ----- current conditions: every fresh station reading near the town, plus the models' "right now" ----- */
  const gh = hours.find(h => h.time.slice(0, 13) === nowS.slice(0, 13)) || hours[0];
  const val = x => x && x.value != null ? x.value : null;
  const ageW = ms => Math.exp(-Math.max(0, now - ms) / 36e5 * 2.5); // weather moves fast near sunset: an hour-old reading counts about a tenth
  const reads = []; // one entry per station or model, newest copy only
  const o = latest && latest.properties;
  const met = metR.ok ? { ...metR.v } : {};
  const iem = iemR.ok ? iemR.v.filter(Boolean) : [];
  for (const m of iem) if (!met[m.icaoId] || m.ms > met[m.icaoId].ms) met[m.icaoId] = m; // keep the newest copy of each station's reading
  for (const [id, st] of Object.entries(STATIONS)) {
    const d = miles(l.lat, l.lon, st.lat, st.lon); if (d > 25) continue;
    const dw = 1 / (1 + (d / 8) ** 2); // the station in town counts most
    const m = met[id];
    let r = null;
    if (m && m.temp != null && now - m.ms < 2 * 36e5) { const tx = metarText(m); r = { id, name: st.name, src: m.src || 'METAR', ms: m.ms, t: cToF(m.temp), dew: cToF(m.dewp), wind: (m.wspd ?? 0) * KT, gust: m.wgst != null ? m.wgst * KT : null, dir: typeof m.wdir === 'number' ? m.wdir : null, vis: m.visib === '10+' ? 10 : parseFloat(m.visib), code: tx.code, text: tx.text, miles: d }; }
    if (id === station && o && val(o.temperature) != null && now - Date.parse(o.timestamp) < 2 * 36e5 && (!r || Date.parse(o.timestamp) > r.ms + 60e3)) {
      r = { id, name: st.name, src: 'NWS', ms: Date.parse(o.timestamp), t: cToF(val(o.temperature)), dew: cToF(val(o.dewpoint)), wind: kmhToMph(val(o.windSpeed)) ?? 0, gust: kmhToMph(val(o.windGust)), dir: val(o.windDirection), vis: val(o.visibility) != null ? val(o.visibility) / 1609.34 : null, code: textCode(o.textDescription), text: o.textDescription || '', miles: d };
    }
    if (r) { r.w = W.now.station * dw * ageW(r.ms); reads.push(r); }
  }
  const pc = pw && pw.currently;
  if (pc && pc.temperature != null) reads.push({ id: 'pirate', name: 'Pirate Weather model', src: 'model', ms: (pc.time || 0) * 1000 || now, t: pc.temperature, dew: pc.dewPoint, wind: pc.windSpeed, gust: pc.windGust, dir: pc.windBearing, w: W.now.pirate });
  const freshStation = reads.some(r => r.src !== 'model' && now - r.ms < 30 * 6e4);
  if (gh) reads.push({ id: 'nws-grid', name: 'NWS forecast for this hour', src: 'model', ms: now, t: gh.t, dew: gh.dew, wind: gh.wind, gust: gh.gust, dir: gh.dir, w: W.now.nwsGrid * (freshStation ? 0.2 : 1) });
  const R = k => reads.map(r => ({ v: r[k], w: r.w }));
  // Agreement is judged on what was measured or nowcast; the hour's forecast only joins in when no station is fresh
  const agreeOf = (rs, m) => { let ms = rs.some(r => r.src !== 'model') ? rs.filter(r => r.id !== 'nws-grid') : rs; const mw = Math.max(0, ...ms.map(r => r.w)); ms = ms.filter(r => r.w >= 0.15 * mw); /* only readings that really count */ const c = ms.map(r => ({ v: r.t, w: r.w })), sp = wspread(c, wmean(c)), n = c.filter(x => x.v != null).length; return { n, conf: confOf(n, sp, TOL.t), spread: sp }; };
  const ct = blendVar(R('t'), TOL.t), cw = blendVar(R('wind'), TOL.wind), cdew = wmean(R('dew')) ?? gh.dew;
  const cg = Math.max(wmean(R('gust').filter(x => x.v != null)) ?? 0, cw.v ?? 0);
  const best = reads.filter(r => r.src !== 'model' && r.code != null).sort((a, b) => b.w - a.w)[0];
  const rh = rhFrom(ct.v, cdew) ?? gh.rh;
  const stationReads = reads.filter(r => r.src !== 'model');
  const sdT = sun(today, l.lat, l.lon, -0.833);
  const current = {
    t: ct.v ?? gh.t, feels: feelsLike(ct.v ?? gh.t, cw.v ?? gh.wind, rh), rh, dew: cdew,
    code: best ? best.code : gh.code, text: best ? best.text : '', wind: cw.v ?? gh.wind, gust: cg, dir: dirMean(R('dir')) ?? gh.dir,
    uv: gh.uv, vis: best && best.vis != null && isFinite(best.vis) ? best.vis : gh.vis, isDay: now >= sdT.rise && now < sdT.set,
    observedAt: stationReads.length ? new Date(Math.max(...stationReads.map(r => r.ms))).toISOString() : null, station,
    agree: agreeOf(reads, ct.v),
    reads: reads.map(r => ({ name: r.name, kind: r.src, t: r.t, wind: r.wind, ageMin: Math.round((now - r.ms) / 6e4), weight: +r.w.toFixed(2) })),
  };
  if (td && obsBy[today]) { td.hi = Math.max(td.hi, ...obsBy[today], current.t); td.lo = Math.min(td.lo, ...obsBy[today], current.t); }
  // Rain right now: radar over the last hour, plus Pirate's minute-by-minute nowcast when it is on
  const radar1h = mrmsR.ok ? mrmsR.v : null; // radar estimate, kept for scoring; not shown until checked against the gauge
  const home = met[station], gauge1h = home && home.phour != null && now - home.ms < 2 * 36e5 ? home.phour : null;
  const mins = pw && pw.minutely;
  const nowcast = mins ? { summary: mins.summary || '', next: (mins.data || []).slice(0, 61).map(m => +(m.precipIntensity || 0).toFixed(3)), probMax: Math.max(0, ...(mins.data || []).map(m => m.precipProbability || 0)) } : null;
  const alerts = (alertsJ.features || []).map(f => ({ event: f.properties.event, headline: f.properties.headline, severity: f.properties.severity, ends: f.properties.ends || f.properties.expires }));
  const sources = [
    { id: 'nws', name: 'National Weather Service forecast', ok: gridR.ok, at: grid.__at, every: '15 min' },
    { id: 'nws-obs', name: 'NWS station reading', ok: latestR.ok, at: latest && latest.__at, every: '2 min' },
    { id: 'metar', name: 'Airport reports (AWC)', ok: metR.ok, every: '1 min' },
    { id: 'iem', name: 'Airport sensors (Iowa Mesonet)', ok: iem.length > 0, every: '1 min' },
    { id: 'mrms', name: 'NOAA radar rainfall', ok: mrmsR.ok, every: '5 min' },
    { id: 'alerts', name: 'NWS alerts', ok: alertsR.ok, every: '30 sec' },
    { id: 'pirate', name: 'Pirate Weather (HRRR)', ok: pwR.ok && !!pw, off: !env.PIRATE_KEY, every: '20 min' },
    { id: 'met', name: 'MET Norway (ECMWF)', ok: mnR.ok && !!mn, off: !env.CONTACT, every: '30 min' },
    { id: 'uv', name: 'EPA UV', ok: Object.keys(uv).length > 0, every: '30 min' },
  ];
  return { live: true, fetched: now, loc: key, office: P.gridId, station, current, hours, days, alerts, radar1h, gauge1h, nowcast, sources, weights: W, normals: norm && norm.byDay, normalsStation: norm && norm.station, uvToday: Object.keys(uv).length > 0, _raw: raw };
}

/* ---------- scoring: keep each source's forecast and what really happened, then rank them ---------- */
// D1 tables (made on first use): fc = what each source said an hour would be; ob = what the Norman station measured.
const SQL_INIT = [
  'CREATE TABLE IF NOT EXISTS fc (src TEXT, made INTEGER, valid INTEGER, t REAL, wind REAL, pop REAL, precip REAL, PRIMARY KEY (src, made, valid))',
  'CREATE TABLE IF NOT EXISTS ob (valid INTEGER PRIMARY KEY, t REAL, wind REAL, gust REAL, rain REAL)',
];
async function logForecasts(DB, data) {
  for (const q of SQL_INIT) await DB.prepare(q).run();
  const made = Math.floor(data.fetched / 36e5) * 36e5, st = [];
  for (const r of data._raw.slice(0, 48)) for (const src of ['nws', 'pirate', 'met']) { const x = r[src]; if (x && x.t != null) st.push(DB.prepare('INSERT OR IGNORE INTO fc VALUES (?,?,?,?,?,?,?)').bind(src, made, r.valid, x.t, x.wind ?? null, x.pop ?? null, x.precip ?? null)); }
  const c = data.current; if (c.observedAt) st.push(DB.prepare('INSERT OR REPLACE INTO ob VALUES (?,?,?,?,?)').bind(made, c.t, c.wind, c.gust, data.radar1h));
  if (st.length) await DB.batch(st);
}
async function score(DB, days = 30) {
  const since = Date.now() - days * 864e5;
  const r = await DB.prepare(`SELECT f.src, CAST((f.valid - f.made) / 21600000 AS INTEGER) AS lead6, COUNT(*) AS n, AVG(ABS(f.t - o.t)) AS t_err, AVG(ABS(f.wind - o.wind)) AS wind_err
    FROM fc f JOIN ob o ON o.valid = f.valid WHERE f.valid > ? AND f.valid > f.made GROUP BY f.src, lead6 ORDER BY lead6, t_err`).bind(since).all();
  return r.results;
}
async function autoWeights(DB, W) {
  return memo('autoweights', 3600, async () => {
    const rows = (await score(DB, 30)).filter(x => x.lead6 <= 1 && x.n >= 100); // next 12 hours, enough history
    if (rows.length < 2) return W;
    const err = {}; for (const x of rows) (err[x.src] ||= []).push(x.t_err);
    const inv = Object.fromEntries(Object.entries(err).map(([s, e]) => [s, 1 / Math.max(0.5, e.reduce((a, b) => a + b, 0) / e.length) ** 2]));
    const base = inv.nws || 1;
    return { ...W, hour: { nws: 1, pirate: inv.pirate ? inv.pirate / base : W.hour.pirate, met: inv.met ? inv.met / base : W.hour.met }, pirateShortBoost: 1 };
  });
}

const json = (d, status = 200, extra = {}) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json', ...extra } });
function publicView(d) { const { _raw, ...rest } = d; return rest; }

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/weather') {
      const key = LOCS[url.searchParams.get('loc')] ? url.searchParams.get('loc') : 'norman';
      try {
        const data = await memo('build:' + key, 30, () => build(key, env)); // the page asks every minute; sources keep their own clocks
        return json(publicView(data), 200, { 'Cache-Control': 'no-cache' });
      } catch (e) {
        return json({ live: false, error: String(e.message || e) }, 502);
      }
    }
    if (url.pathname === '/api/score') {
      if (!env.DB) return json({ error: 'Scoring is off: no D1 database is bound to this Worker yet.' }, 404);
      return json({ days: 30, note: 'Average miss in degrees and mph, by source and 6-hour lead block (0 = next 6 hours).', rows: await score(env.DB, 30) });
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-cache' } });
    }
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain' } });
    return new Response('Not found', { status: 404 });
  },
  // Free-plan cron (set to "5 * * * *"): once an hour, save every source's forecast and the real reading for scoring.
  async scheduled(event, env, ctx) {
    if (!env.DB) return;
    const data = await build('norman', env);
    await logForecasts(env.DB, data);
  },
};
