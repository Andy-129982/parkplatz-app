// Rechenkern ohne Oberfläche: Route, Projektion, Auswahl der Parkplätze.
const R = 6371008.8, RAD = Math.PI / 180;

export function dist(a, b) { // Meter, Punkte als [lon, lat]
  const x = (b[0] - a[0]) * RAD * Math.cos((a[1] + b[1]) / 2 * RAD);
  const y = (b[1] - a[1]) * RAD;
  return Math.hypot(x, y) * R;
}

export function cumulate(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  return cum;
}

// Punkt auf Segment a-b: Abstand mit Vorzeichen (rechts der Fahrtrichtung positiv).
function onSegment(p, a, b) {
  const k = Math.cos(p[1] * RAD) * RAD * R, m = RAD * R;
  const bx = (b[0] - a[0]) * k, by = (b[1] - a[1]) * m;
  const px = (p[0] - a[0]) * k, py = (p[1] - a[1]) * m;
  const len2 = bx * bx + by * by;
  const t = len2 ? Math.max(0, Math.min(1, (px * bx + py * by) / len2)) : 0;
  const d = Math.hypot(px - t * bx, py - t * by);
  return { d, t, side: bx * py - by * px > 0 ? -1 : 1 };
}

export function project(p, pts, cum, from = 0, to = Infinity) {
  let best = { off: Infinity, along: 0, side: 1 };
  for (let i = 0; i < pts.length - 1; i++) {
    if (cum[i + 1] < from) continue;
    if (cum[i] > to) break;
    // Grober Vorfilter spart Rechenzeit auf dem Handy.
    if (Math.abs(pts[i][1] - p[1]) * 111000 - (cum[i + 1] - cum[i]) > best.off) continue;
    const s = onSegment(p, pts[i], pts[i + 1]);
    if (s.d < best.off) best = { off: s.d, along: cum[i] + s.t * (cum[i + 1] - cum[i]), side: s.side };
  }
  return best;
}

// Douglas-Peucker, iterativ (lange Routen haben zehntausende Punkte).
export function simplify(pts, tol = 60) {
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let max = 0, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const { d } = onSegment(pts[i], pts[a], pts[b]);
      if (d > max) { max = d; idx = i; }
    }
    if (max > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

export function chunks(pts, cum, size = 150000) {
  const out = [];
  let start = 0;
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] - cum[start] >= size || i === pts.length - 1) {
      out.push({ from: cum[start], to: cum[i], pts: simplify(pts.slice(start, i + 1)) });
      start = i;
    }
  }
  return out;
}

export function query(pts) {
  const line = pts.map(p => p[1].toFixed(5) + ',' + p[0].toFixed(5)).join(',');
  return `[out:json][timeout:60];
nwr[highway~"^(rest_area|services)$"](around:400,${line})->.r;
.r out center tags;
nwr[amenity=toilets](around.r:150);out center tags;
way[highway=motorway](around.r:250);out tags geom;`;
}

// Länder mit Linksverkehr, grobe Rechtecke genügen hier.
export function leftHand([lon, lat]) {
  const british = lat < 61 && lon > -11 && ((lat > 51.05 && lon < 1.8) || (lat > 49.85 && lon < 0.5));
  const cyprus = lat > 34.4 && lat < 35.8 && lon > 32 && lon < 34.7;
  const malta = lat > 35.7 && lat < 36.2 && lon > 14 && lon < 14.7;
  return british || cyprus || malta;
}

const pos = e => e.center ? [e.center.lon, e.center.lat] : [e.lon, e.lat];

export function select(elements, pts, cum) {
  const seen = new Set();
  const uniq = elements.filter(e => {
    const k = e.type + e.id;
    return seen.has(k) ? false : seen.add(k);
  });
  const toilets = uniq.filter(e => e.tags?.amenity === 'toilets' && !/^(no|private)$/.test(e.tags.access || '')).map(pos);
  const motorways = uniq.filter(e => e.tags?.highway === 'motorway' && e.geometry);
  const sided = uniq.filter(e => /^(rest_area|services)$/.test(e.tags?.highway || '') && e.tags.name)
    .map(e => ({ e, off: project(pos(e), pts, cum).off }));
  const found = [];
  for (const e of uniq) {
    const t = e.tags || {};
    if (t.highway !== 'rest_area' && t.highway !== 'services') continue;
    if (/^(no|private)$/.test(t.access || '') || /^(no|private)$/.test(t.motorcar || t.motor_vehicle || '')) continue;
    const p = pos(e), pr = project(p, pts, cum);
    if (pr.off > 400) continue;
    const right = leftHand(p) ? -pr.side : pr.side;
    // Direkt auf der Achse (< 15 m) ist die Seite nicht bestimmbar: lieber behalten.
    if (right < 0 && pr.off > 15) continue;
    // Außer die gleichnamige Fläche liegt eindeutig auf einer Seite, dann zählt nur sie.
    if (pr.off <= 15 && t.name && sided.some(s => s.e !== e && s.e.tags.name === t.name && s.off > 15 && dist(pos(s.e), p) < 1000)) continue;
    let ref = null, near = 250;
    for (const w of motorways) {
      const line = w.geometry.map(g => [g.lon, g.lat]);
      for (let i = 1; i < line.length; i++) {
        const { d } = onSegment(p, line[i - 1], line[i]);
        if (d < near) { near = d; ref = w.tags.ref || w.tags.int_ref || ''; }
      }
    }
    const wc = t.toilets === 'yes' || toilets.some(q => dist(p, q) < 200) ? true : t.toilets === 'no' ? false : null;
    found.push({
      id: e.type + '/' + e.id, name: t['name:de'] || t.name || '', type: t.highway === 'services' ? 'services' : 'parking',
      wc, ref: ref || '', motorway: ref !== null, along: pr.along, off: Math.round(pr.off), lon: p[0], lat: p[1],
    });
  }
  found.sort((a, b) => a.along - b.along);
  // Dieselbe Anlage ist oft doppelt erfasst (Punkt und Fläche).
  const out = [];
  for (const f of found) {
    const prev = out[out.length - 1];
    if (prev && f.along - prev.along < 350) {
      if (f.type === 'services') prev.type = 'services';
      prev.name ||= f.name;
      prev.ref ||= f.ref;
      prev.motorway ||= f.motorway;
      prev.wc = prev.wc || f.wc ? true : prev.wc ?? f.wc;
    } else out.push({ ...f });
  }
  return out;
}

export function upcoming(spots, along, { services = false, wcOnly = false, roads = false } = {}) {
  return spots.filter(s => s.along > along + 50 && (services || s.type === 'parking') && (!wcOnly || s.wc) && (roads || s.motorway));
}
