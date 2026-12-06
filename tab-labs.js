// ── Labs ──────────────────────────────────────────────────────────────────────
// One place to add bloodwork and read it back, driven by the backend lab-marker
// catalogue (GET /lab-markers). Writes the unified structured `markers` map to
// /bloodwork (keeping total_t/shbg/free_t mirrors so the T-Calc free-T model
// keeps reading the same store). Analysis = per-marker reference-range flags,
// plain-language "what this means", trend vs the previous draw, and safety
// markers surfaced first for every tier (harm-reduction stays un-gated).
//
// Marker catalogue + reference ranges are BACKEND reference data — never
// hardcoded here. This file only fetches, caches, and renders them.

var _labMarkers = null;          // {version, panels:[{key,label}], markers:[...]}
var _labMarkerIndex = {};        // key -> marker
var _labLoading = false;
var _labMoreOpen = false;        // "more markers" disclosure in the add sheet
var _labAdd = null;              // add-sheet working state
var LAB_MARKERS_CACHE_KEY = 'proto-lab-markers';

// ── catalogue ─────────────────────────────────────────────────────────────────

var _labImport = null;        // {unitConversions, unitEquivalents} from /lab-markers
var _labImportPreview = null; // parsed CSV preview awaiting the user's confirm

function _labSetCatalogue(cat) {
  _labMarkers = cat || null;
  _labMarkerIndex = {};
  _labImport = (cat && cat.import) || null;
  if (cat && Array.isArray(cat.markers)) {
    cat.markers.forEach(function (m) { _labMarkerIndex[m.key] = m; });
  }
}

// ── Generic lab-CSV import (pure, testable) ───────────────────────────────────
// Maps ANY lab's results CSV to the canonical markers. Name matching and unit
// conversion both read reference data from the backend catalogue (aliases +
// import.unitConversions), so nothing medical is hardcoded in the frontend.

// Normalise a test name for matching: lowercase, drop punctuation (so "Testosterone,
// Total" == "Total Testosterone"), collapse spaces.
function _labNormName(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/[.,;:()\[\]/\\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}
function _labNormUnit(s) {
  return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, '').trim();
}
// A word-set key so word ORDER doesn't matter but word CONTENT does — "free
// testosterone" and "total testosterone" stay distinct, while "testosterone, total"
// matches "total testosterone". Short noise words are dropped.
function _labWordSet(s) {
  var stop = { 's': 1, 'b': 1, 'p': 1, 'fs': 1, 'fp': 1, 'pt': 1, 'e': 1, 'serum': 1, 'plasma': 1, 'blood': 1 };
  return _labNormName(s).split(' ').filter(function (w) { return w && !stop[w]; }).sort().join(' ');
}

// Match a CSV test name to a marker key via label + served aliases. Tries an exact
// normalised match first, then an order-independent word-set match. Null if none.
function _labMatchMarker(name) {
  var n = _labNormName(name);
  if (!n || !_labMarkers || !Array.isArray(_labMarkers.markers)) return null;
  var ms = _labMarkers.markers;
  var ws = _labWordSet(name);
  // Pass 1: exact normalised string (label or alias).
  for (var i = 0; i < ms.length; i++) {
    if (_labNormName(ms[i].label) === n) return ms[i].key;
    var al = ms[i].aliases || [];
    for (var j = 0; j < al.length; j++) if (_labNormName(al[j]) === n) return ms[i].key;
  }
  // Pass 2: word-set equality (handles reordering / "Name, Qualifier" forms).
  if (ws) for (var k = 0; k < ms.length; k++) {
    if (_labWordSet(ms[k].label) === ws) return ms[k].key;
    var al2 = ms[k].aliases || [];
    for (var m = 0; m < al2.length; m++) if (_labWordSet(al2[m]) === ws) return ms[k].key;
  }
  return null;
}

// A censored result (">64", "<0.4", ">128") imports as its bound. Returns a number or NaN.
function _labParseResultNum(raw) {
  if (raw == null) return NaN;
  var s = String(raw).replace(/[<>≤≥~=]/g, '').trim();
  if (!s) return NaN;
  var v = (typeof parseDec === 'function') ? parseDec(s) : Number(s.replace(',', '.'));
  return isFinite(v) ? v : NaN;
}

// Convert a CSV (value, unit) to the marker's canonical unit. Returns {value} on
// success or {error} when the unit can't be reconciled (so a wrong-unit value is
// never stored). Uses: exact/equivalent unit (factor 1), served unitConversions
// (factor or affine m*v+b), then the marker's own altUnits (canonical = alt/factor).
function _labToCanonical(marker, value, unitRaw) {
  if (marker == null || value == null || isNaN(value)) return { error: 'no value' };
  var canon = _labNormUnit(marker.unit);
  var u = _labNormUnit(unitRaw);
  if (!u || u === canon) return { value: value };
  var eqv = (_labImport && _labImport.unitEquivalents) || [];
  for (var e = 0; e < eqv.length; e++) {
    var cls = (eqv[e] || []).map(_labNormUnit);
    if (cls.indexOf(u) !== -1 && cls.indexOf(canon) !== -1) return { value: value };
  }
  var conv = (_labImport && _labImport.unitConversions) || [];
  for (var c = 0; c < conv.length; c++) {
    if (_labNormUnit(conv[c].from) === u && _labNormUnit(conv[c].to) === canon) {
      if (conv[c].factor != null) return { value: value * conv[c].factor };
      if (conv[c].m != null)      return { value: conv[c].m * value + (conv[c].b || 0) };
    }
  }
  var a = (marker.altUnits || []).find(function (x) { return _labNormUnit(x.unit) === u; });
  if (a && a.factor) return { value: value / a.factor };
  return { error: 'unit ' + unitRaw + ' not convertible to ' + marker.unit };
}

// Sanity-check a converted value against the marker's reference range so a mis-read
// unit can't enter an absurd number (Henrik, 2026-12-05: "verify actual values/units so
// it is a reasonable value we enter"). The window is DELIBERATELY wide — ~20x the range —
// because on-cycle androgen users legitimately sit well above the reference (his total T
// is >2x, E2 ~3x). It only catches order-of-magnitude unit slips (e.g. E2 left in nmol/L
// = 0.49 instead of 490, or a stray x1000). Returns {ok} or {ok:false, reason}.
function _labPlausible(marker, value, sex) {
  if (!marker || value == null || isNaN(value)) return { ok: true };
  if (value < 0) return { ok: false, reason: 'negative value' };
  var r = (marker.ranges && (marker.ranges[sex] || marker.ranges.male || marker.ranges.female)) || null;
  if (!r) return { ok: true };
  if (r.high != null && r.high > 0 && value > r.high * 20) return { ok: false, reason: 'far above the reference high (' + r.high + ' ' + (marker.unit || '') + ') — check the unit' };
  if (r.low != null && r.low > 0 && value < r.low / 20) return { ok: false, reason: 'far below the reference low (' + r.low + ' ' + (marker.unit || '') + ') — check the unit' };
  return { ok: true };
}

// RFC4180-ish CSV parse: handles quoted fields, embedded commas and "" escapes.
function _labParseCsv(text) {
  var rows = [], row = [], field = '', inq = false;
  text = String(text || '').replace(/\r\n?/g, '\n');
  for (var i = 0; i < text.length; i++) {
    var ch = text[i];
    if (inq) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inq = false; }
      else field += ch;
    } else if (ch === '"') inq = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(function (r) { return r.length > 1 || (r[0] && r[0].trim()); });
}

// Parse a results CSV into a preview: markers mapped per draw date, plus the rows
// that have no matching marker or an unconvertible unit (reported, never dropped
// silently). Column names are detected generically so different labs' exports work.
function _labImportParseCsv(text) {
  var rows = _labParseCsv(text);
  if (rows.length < 2) return { error: 'No data rows found in the file.' };
  var header = rows[0].map(function (h) { return _labNormName(h); });
  function col(cands) { for (var k = 0; k < cands.length; k++) { var ix = header.indexOf(cands[k]); if (ix !== -1) return ix; } return -1; }
  var ci = {
    date:  col(['sampled', 'date', 'collected', 'drawn', 'sample_date', 'sampledate', 'sample date', 'pvm', 'päivä']),
    name:  col(['test_en', 'test', 'analyte', 'name', 'marker', 'parameter', 'test_name', 'test name', 'tutkimus']),
    name2: col(['test_original', 'original', 'test_fi', 'test_sv']),
    value: col(['result', 'value', 'result_value', 'measurement', 'tulos', 'arvo']),
    unit:  col(['unit', 'units', 'yksikkö', 'yksikko'])
  };
  if (ci.name === -1 && ci.name2 !== -1) ci.name = ci.name2;
  if (ci.name === -1 || ci.value === -1) {
    return { error: 'Could not find a test-name and result column. Columns seen: ' + header.join(', ') };
  }
  var byDate = {}, mapped = [], unmapped = [], seenKeys = {};
  for (var r = 1; r < rows.length; r++) {
    var cells = rows[r];
    var name = cells[ci.name] || (ci.name2 !== -1 ? cells[ci.name2] : '');
    if (!name || !name.trim()) continue;
    var rawDate = ci.date !== -1 ? String(cells[ci.date] || '') : '';
    var date = (rawDate.split(/[ T]/)[0] || '').slice(0, 10);
    var key = _labMatchMarker(name);
    var rawVal = cells[ci.value];
    var num = _labParseResultNum(rawVal);
    if (!key) { unmapped.push({ name: name.trim(), value: rawVal, reason: 'no matching marker' }); continue; }
    if (isNaN(num)) { unmapped.push({ name: name.trim(), value: rawVal, reason: 'no numeric result' }); continue; }
    var conv = _labToCanonical(_labMarkerIndex[key], num, ci.unit !== -1 ? cells[ci.unit] : '');
    if (conv.error) { unmapped.push({ name: name.trim(), value: rawVal + ' ' + (cells[ci.unit] || ''), reason: conv.error }); continue; }
    var d = date || '(no date)';
    (byDate[d] = byDate[d] || {})[key] = { value: conv.value };
    var censored = /[<>]/.test(String(rawVal));
    var sex = (typeof _labSex === 'function') ? _labSex() : 'male';
    var plaus = _labPlausible(_labMarkerIndex[key], conv.value, sex);
    mapped.push({ date: d, key: key, label: (_labMarkerIndex[key] || {}).label || key, value: conv.value, unit: (_labMarkerIndex[key] || {}).unit || '', censored: censored, suspect: !plaus.ok, suspectReason: plaus.reason || '' });
    seenKeys[key] = true;
  }
  return { byDate: byDate, mapped: mapped, unmapped: unmapped, dates: Object.keys(byDate) };
}

async function syncLabMarkersFromAgent() {
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  try {
    var r = await fetch(AGENT_URL + '/lab-markers', { headers: h || {} });
    if (r.ok) {
      var cat = await r.json();
      _labSetCatalogue(cat);
      try { setData(LAB_MARKERS_CACHE_KEY, cat); } catch (_e) {}   // reference data cache (backend is source)
      return;
    }
  } catch (_e) {}
  // offline / error → fall back to the last cached catalogue
  var cached = getData(LAB_MARKERS_CACHE_KEY, null);
  if (cached) _labSetCatalogue(cached);
}

// ── flagging (pure, testable) ─────────────────────────────────────────────────

function _labSex() {
  var s = (localStorage.getItem('user_sex') || 'male').toLowerCase();
  return s === 'female' ? 'female' : 'male';
}

function _labRangeFor(m, sex) {
  if (!m || !m.ranges) return null;
  return m.ranges[sex] || m.ranges.male || m.ranges.female || null;
}

// Convert an entered value from `unit` to the marker's canonical unit.
// altUnits give value_in_alt = value_in_canonical * factor, so canonical = alt / factor.
function _labConvert(m, value, unit) {
  if (value == null || isNaN(value)) return null;
  if (!m || !unit || unit === m.unit) return value;
  var a = (m.altUnits || []).find(function (x) { return x.unit === unit; });
  return (a && a.factor) ? value / a.factor : value;
}

// Returns 'low' | 'in' | 'high' | null. Respects direction:
//   band   — flag both sides;  lower — only flag high;  higher — only flag low.
function _labFlag(m, canonicalValue, sex) {
  if (m == null || canonicalValue == null || isNaN(canonicalValue)) return null;
  var r = _labRangeFor(m, sex);
  if (!r) return null;
  var lo = r.low, hi = r.high, dir = m.direction || 'band';
  var hasLo = (lo != null), hasHi = (hi != null);
  if (dir === 'higher') return (hasLo && canonicalValue < lo) ? 'low' : 'in';
  if (dir === 'lower')  return (hasHi && canonicalValue > hi) ? 'high' : 'in';
  if (hasLo && canonicalValue < lo) return 'low';
  if (hasHi && canonicalValue > hi) return 'high';
  return 'in';
}

// ── TOTAL T OVER THE BAND IS NOT A FINDING WHILE FREE T IS INSIDE ITS OWN ─────
// Henrik, 2026-09-18: "Testosterone is orange and called out as High, even though free T
// is under 800pmol/l also the sole reason fir this app is basically to drive free T up".
//
// His 15 Sep draw: total T 43.3 nmol/L against a male band of 8.6-29.0, so HIGH; free T
// 634 pmol/L against 243-804, so IN RANGE. One sample, two verdicts, and the app put a
// warning on the number it exists to raise.
//
// The two do not track each other. What fraction of a total goes free is set by SHBG (39
// here) and albumin, and the population total-T band is built from men producing their
// own. On exogenous testosterone that band describes a population the user is not in,
// while free T — what the tissues actually see, and what T-Calc targets — has a band that
// still means something. Reporting the first as abnormal while the second is fine is not
// a safety net, it is noise, and noise is what gets a real flag ignored later.
//
// ⚠️ NARROW ON PURPOSE, AND IT IS NOT HIDING ANYTHING. The value, the trend arrow and
// the sparkline are untouched; only the pill changes, and it says why. Free T high → total
// T flags as before. Free T missing → flags as before. A LOW total T always flags. And
// this is testosterone alone: E2, haematocrit and the rest are safety markers whose bands
// do not stop applying because someone is on a cycle. E2 240 pmol/L on that same draw is
// red and stays red.
function _labFlagOn(entry, key, sex) {
  var m = _labMarkerIndex[key];
  var f = _labFlag(m, _labCanonical(entry, key), sex);
  if (f !== 'high' || key !== 'total_t') return f;
  var ft = _labCanonical(entry, 'free_t');
  if (ft == null) return f;
  return (_labFlag(_labMarkerIndex['free_t'], ft, sex) === 'in') ? 'expected' : f;
}
function _labFlagMeta(flag, safety) {
  if (flag === 'in')   return { label: 'In range', color: 'var(--accent3)' };
  // Stated, not warned about. Muted rather than orange, because it is the intended
  // consequence of the protocol rather than something to act on.
  if (flag === 'expected') return { label: 'Expected on T', color: 'var(--muted2)' };
  if (flag === 'high') return { label: 'High', color: safety ? 'var(--danger)' : 'var(--warning)' };
  if (flag === 'low')  return { label: 'Low',  color: safety ? 'var(--danger)' : 'var(--warning)' };
  return { label: '', color: 'var(--muted2)' };
}

// ── FREE T, CALCULATED WHEN THE DRAW DID NOT MEASURE IT ─────────────────────
// Henrik, 2026-11-28: "I need a Free T calculation when the draw didn't include them.
// Based on earlier draws or population averages if no SHBG has been measured." His 26 Nov
// draw has total T 64 but no free T and no SHBG, so the app showed nothing for free T.
//
// Free T comes from total T and SHBG through the Vermeulen equation — the same binding
// model T-Calc plots (`_tcVermeulenFT`, one implementation, not copied here). The only
// question is which SHBG to use when this draw has none:
//   1. this draw's own SHBG, if entered;
//   2. else the most recent EARLIER draw's SHBG (SHBG moves slowly; a recent one is a
//      better estimate than a population guess);
//   3. else the population-average SHBG for the user's age (`_tcShbgBaselineForAge`).
// A measured free T is never overridden — this only fills a gap. pmol/L throughout
// (the one free-T unit); a derived value is labelled "calculated", never shown as measured.
function _labAge() {
  var by = (typeof _tcp !== 'undefined' && _tcp && _tcp.birthYear) ? parseInt(_tcp.birthYear, 10) : 0;
  return (by > 0) ? (new Date().getFullYear() - by) : 0;
}

// Returns {ft (pmol/L, rounded), shbg (nmol/L), basis} or null. tt and ownShbg are
// canonical (nmol/L); ownShbg 0/absent triggers the fallback chain. `self` is the entry
// being filled (excluded from the earlier-draw search); null from the add sheet.
function _labFreeTFrom(tt, ownShbg, date, entries, self) {
  if (!(tt > 0) || typeof _tcVermeulenFT !== 'function') return null;
  var shbg = (ownShbg > 0) ? ownShbg : 0, basis = '';
  if (shbg > 0) {
    basis = 'SHBG measured in this test';
  } else if (date) {
    // most recent earlier (or same-date) draw that has an SHBG
    var best = 0, bestDate = '';
    (entries || []).forEach(function (e) {
      if (!e || e === self) return;
      if (self && self.id && e.id === self.id) return;
      if (!e.date || e.date > date) return;          // earlier or same day only
      var s = _labCanonical(e, 'shbg');
      if (s > 0 && e.date >= bestDate) { best = s; bestDate = e.date; }
    });
    if (best > 0) { shbg = best; basis = 'SHBG from your ' + bestDate + ' test'; }
  }
  if (!(shbg > 0)) {
    var pop = (typeof _tcShbgBaselineForAge === 'function') ? _tcShbgBaselineForAge(_labAge()) : 0;
    if (pop > 0) { shbg = pop; basis = 'population-average SHBG for your age'; }
  }
  if (!(shbg > 0)) return null;
  var ft = _tcVermeulenFT(tt, shbg);
  if (!(ft > 0)) return null;
  return { ft: Math.round(ft), shbg: Math.round(shbg * 10) / 10, basis: basis };
}

// For a stored entry: derive free T only when it was not measured and total T is present.
function _labDerivedFreeT(entry, entries) {
  if (!entry) return null;
  if (_labCanonical(entry, 'free_t') != null) return null;
  var tt = _labCanonical(entry, 'total_t');
  if (!(tt > 0)) return null;
  var shbg = _labCanonical(entry, 'shbg');
  return _labFreeTFrom(tt, shbg > 0 ? shbg : 0, entry.date || '', entries, entry);
}

// Dated estimated-free-T points (one per draw that measured total T but not free T),
// oldest→newest. Each carries {date, value (pmol/L), entry, basis, shbg}. Used to plot
// and label the calculated value on the free-T trend page and the BY TEST row, always
// marked as an estimate — never a measured free T, which _labDerivedFreeT refuses to
// override. Empty for every marker but free_t.
function _labFreeTEstPoints(entries) {
  var out = [];
  (entries || []).forEach(function (e) {
    if (!e || !e.date) return;
    var d = _labDerivedFreeT(e, entries);
    if (d) out.push({ date: e.date, value: d.ft, entry: e, basis: d.basis, shbg: d.shbg });
  });
  return out.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}

// One renderer for the calculated free-T card, used by the add sheet and the entry card.
// ⚠️ The raw Vermeulen cFT is shown, never scaled. Calculated free T (cFT-V) overestimates
// a direct assay — centrally ~1.19x, up to ~1.5x (Fiers 2018, PMID 29618085; backend doc
// 17, the model-vs-measured gap). The settled rule is to REPORT that gap, not correct it
// (VERMEULEN_MEASURED_BIAS "not_a_correction_factor"), so the card states it in words and
// applies no factor. This is the same model T-Calc plots, so the two stay consistent.
function _labDerivedFTCard(d) {
  if (!d) return '';
  return '<div style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin:0 0 12px">'
    + '<div style="font-size:11px;font-weight:700;letter-spacing:0.5px;color:var(--muted);text-transform:uppercase;margin-bottom:4px">Free testosterone · calculated</div>'
    + '<div style="font-size:15px;font-weight:700;color:var(--text)">' + d.ft + ' <span style="font-size:12px;color:var(--muted2);font-weight:400">pmol/L</span></div>'
    + '<div style="font-size:10.5px;color:var(--muted2);margin-top:4px;line-height:1.45">Vermeulen (cFT) from total T and ' + _esc(d.basis)
    + ' (SHBG ' + d.shbg + ' nmol/L). A calculated free T reads higher than a direct lab assay. '
    + 'Enter a measured free T to replace it.</div></div>';
}

// The add sheet's calculated free-T line, refreshed in place as the inputs change.
function _labAddDerivedFTHtml() {
  if (!_labAdd) return '';
  function canon(key) {
    var v = _labAdd.values[key];
    if (!v || v.value === '' || v.value == null) return null;
    var n = parseDec(v.value);
    if (isNaN(n)) return null;
    var m = _labMarkerIndex[key] || {};
    return _labConvert(m, n, (v.unit && v.unit !== m.unit) ? v.unit : '');
  }
  if (canon('free_t') != null) return '';   // measured — nothing to derive
  var tt = canon('total_t');
  if (!(tt > 0)) return '';
  var shbg = canon('shbg');
  return _labDerivedFTCard(_labFreeTFrom(tt, shbg > 0 ? shbg : 0, _labAdd.date, _tcBwEntries, null));
}
function _labRefreshDerivedFT() {
  var host = (typeof document !== 'undefined') ? document.getElementById('lab-ft-derived') : null;
  if (host) host.innerHTML = _labAddDerivedFTHtml();
}

// value stored on an entry for a marker key: prefer the unified `markers` map,
// fall back to the legacy top-level total_t/shbg/free_t mirrors.
function _labEntryValue(entry, key) {
  if (entry && entry.markers && entry.markers[key] && entry.markers[key].value != null) {
    var mv = entry.markers[key];
    return { value: mv.value, unit: mv.unit || '' };
  }
  if (entry && (key === 'total_t' || key === 'shbg' || key === 'free_t') && entry[key] != null) {
    return { value: entry[key], unit: '' };
  }
  return null;
}

// canonical value of a marker on an entry (unit-converted), for flagging/trend.
function _labCanonical(entry, key) {
  var raw = _labEntryValue(entry, key);
  if (!raw) return null;
  return _labConvert(_labMarkerIndex[key], raw.value, raw.unit);
}

// trend vs the most recent OLDER entry that has the same marker.
// entries are sorted date-desc; idx is the current entry's index.
function _labTrend(entries, idx, key) {
  var cur = _labCanonical(entries[idx], key);
  if (cur == null) return null;
  for (var j = idx + 1; j < entries.length; j++) {
    var prev = _labCanonical(entries[j], key);
    if (prev != null) {
      if (cur > prev) return { dir: 'up', prev: prev };
      if (cur < prev) return { dir: 'down', prev: prev };
      return { dir: 'flat', prev: prev };
    }
  }
  return null;
}

// which marker keys does an entry carry a value for? (unified + legacy)
function _labEntryKeys(entry) {
  var keys = [];
  if (entry && entry.markers) Object.keys(entry.markers).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
  ['total_t', 'shbg', 'free_t'].forEach(function (k) {
    if (entry && entry[k] != null && keys.indexOf(k) < 0) keys.push(k);
  });
  // keep catalogue order
  if (_labMarkers && _labMarkers.markers) {
    return _labMarkers.markers.map(function (m) { return m.key; }).filter(function (k) { return keys.indexOf(k) >= 0; });
  }
  return keys;
}

// ── analysis: series, sparklines, derived safety (Phase 5) ────────────────────

function _labTier() {
  return (typeof _userTier === 'number' && _userTier > 0) ? _userTier : 1;
}

// canonical value series for a marker, oldest → newest (for sparkline + trend).
function _labSeries(entries, key) {
  var out = [];
  (entries || []).forEach(function (e) {
    var v = _labCanonical(e, key);
    if (v != null && e && e.date) out.push({ date: e.date, value: v });
  });
  out.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  return out;
}

// tiny inline sparkline of a marker's history; '' when fewer than 2 points.
function _labSparkline(entries, key) {
  var s = _labSeries(entries, key);
  if (s.length < 2) return '';
  var w = 52, h = 16, pad = 2;
  var vals = s.map(function (p) { return p.value; });
  var mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals);
  var rng = (mx - mn) || 1;
  var d = s.map(function (p, i) {
    var x = pad + (w - 2 * pad) * (i / (s.length - 1));
    var y = pad + (h - 2 * pad) * (1 - (p.value - mn) / rng);
    return (i ? 'L' : 'M') + x.toFixed(1) + ' ' + y.toFixed(1);
  }).join(' ');
  var lx = pad + (w - 2 * pad);
  var ly = pad + (h - 2 * pad) * (1 - (vals[vals.length - 1] - mn) / rng);
  return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" style="flex-shrink:0;opacity:.85" aria-hidden="true">' +
    '<path d="' + d + '" fill="none" stroke="var(--muted2)" stroke-width="1.2"/>' +
    '<circle cx="' + lx.toFixed(1) + '" cy="' + ly.toFixed(1) + '" r="1.7" fill="var(--accent)"/></svg>';
}

// derived safety findings on an entry: safety-flagged markers out of range, with
// the backend's own guidance text (note, else meaning). Never invents medical copy.
function _labSafetyFindings(entry) {
  if (!entry) return [];
  var sex = _labSex(), out = [];
  _labEntryKeys(entry).forEach(function (k) {
    var m = _labMarkerIndex[k];
    if (!m || !m.safety) return;
    var f = _labFlagOn(entry, k, sex);
    if (f === 'high' || f === 'low') out.push({ key: k, label: m.label, flag: f, text: (m.note || m.meaning || '') });
  });
  return out;
}

function _labSafetyCard(entry) {
  var f = _labSafetyFindings(entry);
  if (f.length) {
    var rows = f.map(function (x) {
      var meta = _labFlagMeta(x.flag, true);
      return '<div style="padding:8px 0;border-bottom:1px solid var(--border)">' +
        '<div style="display:flex;align-items:center;gap:8px"><span style="font-size:12.5px;font-weight:700;color:var(--text)">' + _esc(x.label) + '</span>' +
        '<span style="font-size:9px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;color:' + meta.color + ';border:1px solid ' + meta.color + ';border-radius:5px;padding:2px 6px">' + meta.label + '</span></div>' +
        (x.text ? '<div style="font-size:10.5px;color:var(--muted2);line-height:1.45;margin-top:4px">' + _esc(x.text) + '</div>' : '') + '</div>';
    }).join('');
    return '<div class="card" style="border-color:var(--danger)"><div class="card-header"><div class="card-title-wrap"><div class="card-dot" style="background:var(--danger)"></div><div class="card-title">WORTH ATTENTION</div></div></div>' +
      '<div style="padding:2px 16px 12px">' + rows +
      '<div style="font-size:10px;color:var(--muted2);margin-top:8px;line-height:1.4">Not medical advice — discuss anything out of range with your doctor.</div></div></div>';
  }
  var anySafety = _labEntryKeys(entry).some(function (k) { var m = _labMarkerIndex[k]; return m && m.safety; });
  if (anySafety) {
    return '<div class="card" style="border-color:var(--accent3)"><div style="padding:14px 16px;display:flex;align-items:center;gap:10px">' +
      '<span style="color:var(--accent3);font-size:16px">✓</span>' +
      '<span style="font-size:12.5px;color:var(--text)">Safety markers in range as of ' + _esc(entry.date || '') + '.</span></div></div>';
  }
  return '';
}

// ── render ────────────────────────────────────────────────────────────────────

function _labSignedIn() {
  return (typeof _sessionToken !== 'undefined' && _sessionToken) ||
         (typeof _googleToken !== 'undefined' && _googleToken);
}

function _labLoadingCard(msg) {
  return '<div class="card"><div class="card-body" style="padding:22px;color:var(--muted2);font-size:13px">' + _esc(msg) + '</div></div>';
}

function buildLabs() {
  var host = document.getElementById('labs-body');
  if (!host) return;
  if (!_labSignedIn()) {
    host.innerHTML = _labLoadingCard('Sign in to log and analyse bloodwork.');
    return;
  }
  if (!_labMarkers) {
    if (!_labLoading) {
      _labLoading = true;
      host.innerHTML = _labLoadingCard('Loading marker catalogue…');
      syncLabMarkersFromAgent().then(function () { _labLoading = false; buildLabs(); });
    }
    return;
  }
  if (typeof _tcBwEntries === 'undefined' || _tcBwEntries === null) {
    if (!_labLoading) {
      _labLoading = true;
      host.innerHTML = _labLoadingCard('Loading your bloodwork…');
      _tcFetchBwEntries().then(function () { _labLoading = false; buildLabs(); })
                         .catch(function () { _labLoading = false; buildLabs(); });
    }
    return;
  }
  host.innerHTML = _labRender();
}

function _labHeader() {
  return '<div class="card"><div class="card-header">' +
    '<div class="card-title-wrap"><div class="card-dot" style="background:var(--accent3)"></div>' +
    '<div class="card-title">BLOODWORK</div></div>' +
    '<span style="margin-right:6px">' + _labLogDrawButtonHtml() + '</span>' +
    '<button onclick="_labImportOpen()" title="Import a results CSV from any lab" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:7px 12px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;margin-right:6px">Import CSV</button>' +
    '<button onclick="_labOpenAddSheet()" style="background:var(--accent);color:#000;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:800;letter-spacing:0.4px;cursor:pointer;font-family:inherit">+ ADD</button>' +
    '</div>' +
    '<div class="card-body" style="padding:0 16px 14px;font-size:12px;color:var(--muted2);line-height:1.5">One place for every blood test. Flags, trends and what each result means — used across the app.</div></div>';
}

function _labMarkerRow(entry, entries, idx, key) {
  var m = _labMarkerIndex[key];
  var raw = _labEntryValue(entry, key);
  if (!raw) return '';
  var label = m ? m.label : key;
  var unit = raw.unit || (m ? m.unit : '');
  var canon = _labConvert(m, raw.value, raw.unit);
  var flag = _labFlagOn(entry, key, _labSex());
  var meta = _labFlagMeta(flag, m && m.safety);
  var tr = _labTrend(entries, idx, key);
  var arrow = tr ? (tr.dir === 'up' ? '▲' : tr.dir === 'down' ? '▼' : '–') : '';
  var spark = (idx === 0) ? _labSparkline(entries, key) : '';   // history sparkline on the latest draw
  var pill = flag ? '<span style="font-size:9px;font-weight:800;letter-spacing:0.4px;text-transform:uppercase;color:' + meta.color + ';border:1px solid ' + meta.color + ';border-radius:5px;padding:2px 6px;flex-shrink:0">' + meta.label + '</span>' : '';
  // Beginners (tier ≤ 2) get the plain-language line on every marker; pros only on the notable ones.
  // 'expected' earns the line at every tier: a number outside its printed band with no
  // warning on it is the one that most needs a sentence saying why.
  var showMeaning = m && m.meaning && (_labTier() <= 2 || flag === 'high' || flag === 'low' || flag === 'expected' || (m.safety && flag));
  var meaning = showMeaning ? '<div style="font-size:10.5px;color:var(--muted2);line-height:1.45;margin-top:5px">' + _esc(m.meaning) + '</div>' : '';
  return '<div onclick="_labOpenMarker(\'' + _esc(key) + '\')" style="padding:10px 2px;border-bottom:1px solid var(--border);cursor:pointer">' +
    '<div style="display:flex;align-items:center;gap:8px">' +
      '<div style="font-size:13px;font-weight:600;color:var(--text)">' + _esc(label) + (m && m.safety ? ' <span style="color:var(--warning);font-size:10px">◆</span>' : '') + '</div>' +
      spark +
      '<div style="margin-left:auto;font-size:13px;font-weight:700;color:var(--text);font-variant-numeric:tabular-nums">' + _esc(String(raw.value)) + ' <span style="font-size:10px;color:var(--muted2);font-weight:500">' + _esc(unit) + '</span></div>' +
      (arrow ? '<span style="font-size:10px;color:var(--muted2);flex-shrink:0" title="vs previous draw">' + arrow + '</span>' : '') +
      pill +
    '</div>' + meaning + '</div>';
}

// ── A DRAW IS LOGGED WHEN IT HAPPENS, NOT WHEN THE RESULTS ARRIVE ───────────
// Henrik, 2026-09-14: "Need to be able to log time of blood test, it matters during
// cycle for t-calc since it might be many days before test results are added."
//
// It matters because the DRAW DATE is the calibration anchor. _tcFreeTSeries solves
// TT_base as TT_at_draw * P / total[anchorDay], so the anchor DAY sets the scale of the
// whole curve — and a lab that takes a week to report means the date typed in with the
// results is a week late. On a loaded protocol that is a week of accumulation charged to
// the wrong day.
//
// ⚠️ THE STATUS IS DERIVED, NEVER STORED. A draw with no results yet is simply a
// bloodwork entry carrying only its date; once any result lands it reads as done. No new
// backend field, no migration, and no way for a stored status to disagree with the data
// it describes. _tcFreeTSeries already skips entries with no usable value when choosing
// its anchor, so a pending draw sits in the record without touching the curve until its
// numbers arrive.
function _labDrawStatus(entry){
  if(!entry) return 'drawn';
  if(entry.markers && Object.keys(entry.markers).length) return 'done';
  if(entry.extra && entry.extra.length) return 'done';
  if(entry.total_t != null || entry.shbg != null || entry.free_t != null) return 'done';
  return 'drawn';
}
// ⚠️ ONE RENDERER FOR THE LOG-DRAW BUTTON, USED BY LABS AND TODAY.
// Henrik, 2026-09-14: "On Today use the same Log Draw button style as in Labs, same
// feature must look identical in UI." CLAUDE.md makes that a standing rule, and the way
// to keep it is structural: both surfaces call this, so the styles cannot drift apart
// the way they did the first time — Labs got a pill, Today got a full-width reset-btn.
// `wide` only changes the width, because Today stacks full-width actions and a pill
// floating in that column would look like a different control, not the same one.
function _labLogDrawButtonHtml(opts){
  opts=opts||{};
  var onclick = opts.onclick || 'logBloodDraw()';
  var id = opts.id ? (' id="'+opts.id+'"') : '';
  var width = opts.wide ? 'width:100%;display:block;' : '';
  return '<button'+id+' onclick="'+onclick+'" style="'+width
    +'background:var(--surface2);color:var(--accent4);border:1px solid var(--accent4);'
    +'border-radius:8px;padding:7px 12px;font-size:12px;font-weight:800;letter-spacing:0.4px;'
    +'cursor:pointer;font-family:inherit">LOG DRAW</button>';
}
// Today renders it into its own slot, so the markup comes from the same place.
function renderTodayLogDraw(){
  var host=document.getElementById('today-log-draw');
  if(!host)return;
  host.innerHTML=_labLogDrawButtonHtml({wide:true, id:'today-log-draw-btn',
                                        onclick:'logBloodDrawFromToday(this)'});
}
// ⚠️ WHAT WAS ON BOARD IS READ OUT OF THE RECORD, NOT TYPED IN.
// "App knows exactly how much testosterone I been taking, and the current ramp up is
// impossible for an end user to just say a weekly dosage … The app needs to answer this
// question NOT the user." (2026-09-16)
//
// _tcRateAtDate integrates the logged injections through the same model the curve is
// drawn from, so the figure here and the figure under the chart cannot disagree. The
// stored dose_at_bw stays as the fallback: entries predating this, and any draw whose
// dosing happened before the user started logging, still have only the typed number.
function _labDoseContext(entry){
  if(!entry || !entry.date) return '';
  var r = (typeof _tcRateAtDate === 'function') ? _tcRateAtDate(entry.date) : null;
  if(r) return (typeof _tcRateLabel === 'function') ? _tcRateLabel(r) : '';
  return (entry.dose_at_bw != null) ? (String(entry.dose_at_bw) + ' mg/wk') : '';
}
function _labStatusChip(entry){
  var done = _labDrawStatus(entry) === 'done';
  var col = done ? 'var(--accent3)' : 'var(--accent4)';
  var txt = done ? 'DONE' : 'DRAWN \u00b7 AWAITING RESULTS';
  return '<span style="font-size:9px;font-weight:800;letter-spacing:0.5px;color:'+col
    +';border:1px solid '+col+';border-radius:5px;padding:2px 6px;flex-shrink:0">'+txt+'</span>';
}
// ⚠️ ONE BLOOD TEST PER DATE, AND ONE PLACE THAT DECIDES SO.
// Both the LOG DRAW button and the ADD sheet have to answer "is there already an entry
// for this day", and they answered it in different places — LOG DRAW refused a second
// tap, ADD did not look at all. So adding results to a draw that was already logged
// created a SECOND row, and 15 Sep 2026 ended up listed twice: one "DRAWN, waiting for
// results" and one carrying the results. Reported the same day, with a screenshot.
//
// Beyond the duplicate in the list, two rows on one date give the free-T curve two
// candidate anchors for a single measurement — and the pending one carries no values,
// so which of them wins is decided by ordering rather than by data.
// ⚠️ PREFER THE PENDING ROW. RESULTS BELONG IN THE DRAW THEY CAME FROM.
// Henrik's 15 Sep ended up as two rows — one blank, one carrying free T 634 — and this
// is the other half of how. The save path asks for "the entry on this date", discards it
// unless it is still awaiting results, and POSTs a new row when it gets nothing back. So
// taking [0] blind meant that on a date holding BOTH a pending draw and a completed one,
// the completed row could answer, _pending came back null, and the results were written
// as a third row instead of into the draw that was waiting for them.
//
// Which of the two answered was decided by the sort, and until 2026-09-18 that sort's
// comparator never returned 0 — same-date order came out of the engine's algorithm
// rather than the data. Making the comparator honest stopped the order being arbitrary;
// this stops the CHOICE being arbitrary, which is the part that writes a row.
function _labEntryOnDate(d){
  if(!d) return null;
  var on = (_tcBwEntries || []).filter(function(e){ return e && e.date === d; });
  if(!on.length) return null;
  for(var i=0;i<on.length;i++){
    if(typeof _labDrawStatus === 'function' && _labDrawStatus(on[i]) === 'drawn') return on[i];
  }
  // Nothing pending — every row on this date already has results. The caller that fills
  // results in will refuse this one and create a new row, which is the documented and
  // deliberate behaviour: silently overwriting real numbers is worse than a duplicate.
  // The caller that only asks "is there a draw on this day" is answered either way.
  return on[0];
}
// Shared by the Labs header and the Today button, so the two cannot record a draw
// differently. Dates default to today; the picker lets a draw be back-dated, which is
// the normal case when it is remembered a day later.
async function logBloodDraw(dateStr){
  var d = dateStr || (typeof dateKey==='function' ? dateKey(new Date()) : '');
  if(!d) return false;
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if(!h){ alert('Sign in required.'); return false; }
  // One draw per day. A second tap is a mis-tap, not a second blood test, and two
  // entries on one date would give the curve two anchors for the same measurement.
  var existing = _labEntryOnDate(d);
  if(existing){
    if(typeof switchTab==='function'){ var _b=document.getElementById('tab-btn-labs'); if(_b)switchTab('labs',_b); }
    return false;
  }
  try{
    var r = await fetch(AGENT_URL + '/bloodwork', {
      method:'POST',
      headers: Object.assign({'Content-Type':'application/json'}, h),
      body: JSON.stringify({date:d})
    });
    if(!r.ok){ alert('Failed to log the draw.'); return false; }
  }catch(_e){ alert('Network error.'); return false; }
  _tcBwEntries = null;
  if (typeof _tcBwLoading !== 'undefined') _tcBwLoading = true;
  await _tcFetchBwEntries();
  if (typeof buildLabs === 'function') buildLabs();
  if (typeof buildToday === 'function' && typeof _currentTab !== 'undefined' && _currentTab === 'today') buildToday();
  return true;
}
// From Today: log it, then say so without leaving the tab.
async function logBloodDrawFromToday(btn){
  if(btn){ btn.disabled = true; btn.textContent = 'LOGGING\u2026'; }
  var ok = await logBloodDraw();
  if(btn){
    btn.disabled = false;
    btn.textContent = ok ? '\u2713 LOGGED' : 'LOG DRAW';
  }
}

function _labEntryCard(entry, entries, idx, expanded) {
  var keys = _labEntryKeys(entry);
  var sex = _labSex();
  // safety / out-of-range first, then the rest — summary before detail
  var flagged = [], normal = [];
  keys.forEach(function (k) {
    var m = _labMarkerIndex[k];
    var canon = _labCanonical(entry, k);
    var f = _labFlagOn(entry, k, sex);
    if (f === 'high' || f === 'low' || (m && m.safety)) flagged.push(k); else normal.push(k);
  });
  var ordered = flagged.concat(normal);
  var visible = expanded ? ordered : ordered.slice(0, flagged.length ? flagged.length : Math.min(4, ordered.length));
  var rows = visible.map(function (k) { return _labMarkerRow(entry, entries, idx, k); }).join('');
  var hiddenN = ordered.length - visible.length;
  var moreBtn = hiddenN > 0
    ? '<button onclick="_labToggleEntry(' + idx + ')" style="width:100%;background:none;border:none;color:var(--muted2);font-size:11px;font-weight:700;cursor:pointer;padding:9px;font-family:inherit">Show ' + hiddenN + ' more ▾</button>'
    : (expanded && ordered.length > 4 ? '<button onclick="_labToggleEntry(' + idx + ')" style="width:100%;background:none;border:none;color:var(--muted2);font-size:11px;font-weight:700;cursor:pointer;padding:9px;font-family:inherit">Show less ▴</button>' : '');
  var dateLabel = entry.date || '';
  var _dc = _labDoseContext(entry);
  var ctx = _dc ? '<span style="font-size:10px;color:var(--muted2)"> · ' + _esc(_dc) + '</span>' : '';
  var pending = _labDrawStatus(entry) !== 'done';
  // A pending draw has nothing to show but its date, so it offers the one action that
  // moves it forward rather than an empty body.
  var body = pending
    ? '<div style="padding:12px 16px 14px">'
      + '<div style="font-size:11.5px;color:var(--muted2);line-height:1.5;margin-bottom:10px">'
      + 'Blood taken on this date. The T-Calc curve anchors on the day of the draw, so entering the results later keeps them tied to the right day.</div>'
      + '<button onclick="_labOpenAddSheet(\'' + _esc(entry.date || '') + '\')" style="width:100%;background:var(--accent);color:#000;border:none;border-radius:9px;padding:10px;font-size:12.5px;font-weight:800;cursor:pointer;font-family:inherit">Add results</button>'
      + '</div>'
    : '<div style="padding:2px 16px 6px">'
      + (_labDerivedFreeT(entry, entries) ? '<div style="padding:6px 0 2px">' + _labDerivedFTCard(_labDerivedFreeT(entry, entries)) + '</div>' : '')
      + rows + moreBtn + '</div>';
  return '<div class="card"><div class="card-header">' +
    '<div class="card-title-wrap"><div class="card-dot" style="background:' + (pending ? 'var(--accent4)' : 'var(--accent)') + '"></div>' +
    '<div class="card-title" style="font-size:14px">' + _esc(dateLabel) + '</div></div>' + ctx +
    _labStatusChip(entry) +
    '<button onclick="_labDeleteEntry(\'' + _esc(entry.id || '') + '\')" style="background:none;border:1px solid var(--border);border-radius:7px;color:var(--muted2);font-size:12px;cursor:pointer;padding:4px 10px;font-family:inherit;margin-left:6px">Delete</button>' +
    '</div>' + body + '</div>';
}

// ── THE LIST IS A LIST. THE DETAIL IS BEHIND A TAP. ─────────────────────────
// Henrik, 2026-09-14: "Labs views is too verbose. I want each lab test on a single line
// (can be two rows but no more). For a user with a few cycles there will quickly be 10+
// tests. Clicking a line opens a detailed view of results (this list need to include a
// lot more in the future than todays 3 values)"
//
// Every entry used to render a full card with its markers inline. That is fine for two
// draws and unusable for twenty, and it gets worse with every marker added — which is
// the direction this is going (E2, IGF-1, fasting glucose are all waiting on a form
// field). So the list shows two lines per draw and nothing else, and the full card moves
// behind a tap.
//
// Line 1: date, status, and the headline count. Line 2: what is worth knowing at a
// glance — the out-of-range markers by name, or how many results there are.
function _labRowSummary(entry){
  if(_labDrawStatus(entry) !== 'done') return 'Waiting for results';
  var keys=_labEntryKeys(entry), sex=_labSex();
  var flagged=[];
  keys.forEach(function(k){
    var m=_labMarkerIndex[k];
    var f=_labFlagOn(entry, k, sex);
    if(f==='high'||f==='low') flagged.push({label:(m&&m.label)||k, flag:f, safety:!!(m&&m.safety)});
  });
  if(!flagged.length) return keys.length + (keys.length===1?' result':' results') + ' \u00b7 all in range';
  // Safety markers first — a high haematocrit matters more than a high anything else.
  flagged.sort(function(a,b){ return (b.safety?1:0)-(a.safety?1:0); });
  var names=flagged.slice(0,3).map(function(f){ return f.label+' '+(f.flag==='high'?'\u25b2':'\u25bc'); });
  var more=flagged.length>3?(' +'+(flagged.length-3)):'';
  return names.join(' \u00b7 ')+more;
}
function _labListRow(entry, idx){
  var pending=_labDrawStatus(entry)!=='done';
  var keys=pending?[]:_labEntryKeys(entry);
  var sex=_labSex();
  var worst=null;
  keys.forEach(function(k){
    var m=_labMarkerIndex[k];
    var f=_labFlagOn(entry,k,sex);
    if(f==='high'||f==='low'){ if(!worst||(m&&m.safety)) worst=_labFlagMeta(f,m&&m.safety); }
  });
  var dotCol=pending?'var(--accent4)':(worst?worst.color:'var(--accent3)');
  var chip=pending
    ? '<span style="font-size:8.5px;font-weight:800;letter-spacing:0.4px;color:var(--accent4);border:1px solid var(--accent4);border-radius:4px;padding:1px 5px;flex-shrink:0">DRAWN</span>'
    : (worst?'<span style="font-size:8.5px;font-weight:800;letter-spacing:0.4px;color:'+worst.color+';border:1px solid '+worst.color+';border-radius:4px;padding:1px 5px;flex-shrink:0">'+worst.label.toUpperCase()+'</span>':'');
  var _dc2=_labDoseContext(entry);
  var ctx=_dc2?(' \u00b7 '+_esc(_dc2)):'';
  return '<div onclick="_labOpenDetail('+idx+')" style="display:flex;align-items:center;gap:10px;padding:11px 16px;border-bottom:1px solid var(--border);cursor:pointer">'
    +'<div style="width:8px;height:8px;border-radius:50%;background:'+dotCol+';flex-shrink:0"></div>'
    +'<div style="flex:1;min-width:0">'
      +'<div style="display:flex;align-items:center;gap:7px">'
        +'<span style="font-size:13.5px;font-weight:700;color:var(--text);font-variant-numeric:tabular-nums">'+_esc(entry.date||'')+'</span>'
        +'<span style="font-size:10px;color:var(--muted2)">'+ctx+'</span>'
        +chip
      +'</div>'
      +'<div style="font-size:11px;color:var(--muted2);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'+_esc(_labRowSummary(entry))+'</div>'
    +'</div>'
    +'<span style="color:var(--muted2);font-size:15px;flex-shrink:0">\u203a</span>'
    +'</div>';
}
// The detail. Reuses the full card verbatim — the list is a new way IN to it, not a
// second rendering of the same results that could drift from the first.
var _labDetailIdx = null;
function _labOpenDetail(idx){
  _labDetailIdx = idx;
  var entries=_tcBwEntries||[];
  var entry=entries[idx];
  if(!entry)return;
  var old=document.getElementById('lab-detail-sheet');
  if(old)old.remove();
  var ov=document.createElement('div');
  ov.id='lab-detail-sheet';
  ov.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,0.92);z-index:9998;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px 12px 40px';
  ov.onclick=function(e){ if(e.target===ov) _labCloseDetail(); };
  ov.innerHTML='<div style="max-width:520px;margin:0 auto">'
    +'<div style="display:flex;align-items:center;gap:10px;margin:6px 4px 12px">'
      +'<div style="flex:1;font-size:15px;font-weight:800;color:var(--text)">'+_esc(entry.date||'')+'</div>'
      +'<button onclick="_labCloseDetail()" style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:13px;font-weight:700;padding:6px 14px;cursor:pointer;font-family:inherit">Close</button>'
    +'</div>'
    +_labDrawDateRowHtml(entry)
    +_labEntryCard(entry, entries, idx, true)
    +'</div>';
  document.body.appendChild(ov);
}
function _labCloseDetail(){
  _labDetailIdx=null;
  var ov=document.getElementById('lab-detail-sheet');
  if(ov)ov.remove();
}

// ── PER-MARKER TREND PAGE ─────────────────────────────────────────────────────
// Henrik, 2026-12-05: "I want to be able to see a graph for each test, example if I click
// free testosterone, I want a new page showing all values and trendlines and a colored
// span showing normal range." Tapping a marker opens a full-width chart of every draw for
// it, with a coloured normal-range band (sex-specific, from the catalogue) and a trend line.

// Markers that have at least one stored value, in catalogue order, for the "by test" list.
function _labMarkersWithData(entries) {
  var seen = {};
  (entries || []).forEach(function (e) { _labEntryKeys(e).forEach(function (k) { seen[k] = true; }); });
  var order = (_labMarkers && _labMarkers.markers) ? _labMarkers.markers.map(function (m) { return m.key; }) : Object.keys(seen);
  return order.filter(function (k) { return seen[k]; });
}

// Least-squares line through a dated series (x = days since the first draw, y = value).
// Returns {slope, intercept, x0ms} or null when fewer than two distinct dates. Pure.
function _labLinFit(series) {
  if (!series || series.length < 2) return null;
  var x0 = new Date(series[0].date + 'T12:00:00').getTime();
  var n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
  series.forEach(function (p) {
    var x = (new Date(p.date + 'T12:00:00').getTime() - x0) / 86400000;  // days
    var y = p.value;
    n++; sx += x; sy += y; sxx += x * x; sxy += x * y;
  });
  var den = n * sxx - sx * sx;
  if (Math.abs(den) < 1e-9) return null;          // all on one date
  var slope = (n * sxy - sx * sy) / den;
  var intercept = (sy - slope * sx) / n;
  return { slope: slope, intercept: intercept, x0ms: x0 };
}

var _labMarkerKey = null;

function _labOpenMarker(key) {
  if (!_labMarkerIndex[key]) return;
  _labMarkerKey = key;
  var m = _labMarkerIndex[key];
  var old = document.getElementById('lab-marker-sheet'); if (old && old.remove) old.remove();
  var ov = document.createElement('div');
  ov.id = 'lab-marker-sheet';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.92);z-index:9999;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px 12px 40px';
  ov.onclick = function (e) { if (e.target === ov) _labCloseMarker(); };
  var sex = _labSex();
  var r = _labRangeFor(m, sex) || {};
  var rangeTxt = (r.low != null || r.high != null)
    ? ('Normal ' + (r.low != null ? r.low : '') + (r.low != null && r.high != null ? '–' : (r.high != null ? '≤ ' : '≥ ')) + (r.high != null ? r.high : '') + ' ' + (m.unit || ''))
    : 'No reference range for this marker';
  // Estimated free-T points get their own open-ring legend entry and a caption naming the
  // latest one's value and which SHBG it used, so the calculated value is unmistakably an
  // estimate (Henrik, 2026-12-06: "clearly marked as a estimate based on prior sbhg values").
  var est = (key === 'free_t') ? _labFreeTEstPoints(_tcBwEntries) : [];
  var estLegend = est.length
    ? '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:9px;height:9px;border:2px solid var(--muted2);border-radius:50%;display:inline-block"></span>Calculated (estimate)</span>'
    : '';
  var estCaption = '';
  if (est.length) {
    var le = est[est.length - 1];
    estCaption = '<div style="font-size:11px;color:var(--muted2);margin-top:6px;line-height:1.45">'
      + 'Open rings are a <b>calculated</b> free T for a draw that did not measure it: '
      + _esc(le.date) + ' ≈ <b>' + le.value + ' pmol/L</b>, Vermeulen from total T and '
      + _esc(le.basis) + ' (SHBG ' + le.shbg + ' nmol/L). A calculated free T reads higher than a direct lab assay; enter a measured free T to replace it.'
      + '</div>';
  }
  ov.innerHTML = '<div style="max-width:560px;margin:0 auto">'
    + '<div style="display:flex;align-items:center;gap:10px;margin:6px 4px 10px">'
      + '<div style="flex:1;font-size:16px;font-weight:800;color:var(--text)">' + _esc(m.label) + (m.safety ? ' <span style="color:var(--warning);font-size:11px">◆</span>' : '') + '</div>'
      + '<button onclick="_labCloseMarker()" style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:13px;font-weight:700;padding:7px 14px;cursor:pointer;font-family:inherit">Close</button>'
    + '</div>'
    + '<div class="card"><div style="padding:14px 14px 8px">'
      + '<canvas id="lab-marker-chart" style="width:100%;display:block"></canvas>'
      + '<div style="display:flex;flex-wrap:wrap;gap:12px;margin-top:10px;font-size:11px;color:var(--muted2)">'
        + '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:14px;height:8px;background:var(--accent3);opacity:.22;border-radius:2px;display:inline-block"></span>Normal range</span>'
        + '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:14px;height:2px;background:var(--accent);display:inline-block"></span>Your values</span>'
        + '<span style="display:inline-flex;align-items:center;gap:5px"><span style="width:14px;height:0;border-top:2px dashed var(--muted2);display:inline-block"></span>Trend</span>'
        + estLegend
      + '</div>'
      + '<div style="font-size:12px;color:var(--muted);margin-top:8px">' + _esc(rangeTxt) + '</div>'
      + estCaption
    + '</div></div>'
    + (m.meaning ? '<div class="card"><div style="padding:14px 16px;font-size:12.5px;color:var(--muted2);line-height:1.5">' + _esc(m.meaning) + (m.note ? '<br><br>' + _esc(m.note) : '') + '</div></div>' : '')
    + '</div>';
  document.body.appendChild(ov);
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(function () { _labDrawMarkerChart('lab-marker-chart', key); });
  else _labDrawMarkerChart('lab-marker-chart', key);
}

function _labCloseMarker() {
  _labMarkerKey = null;
  var ov = document.getElementById('lab-marker-sheet'); if (ov && ov.remove) ov.remove();
}

// Draws the marker trend: a coloured normal-range band, each draw as a dot (coloured by
// in/out of range), the draws joined, and a dashed least-squares trend line. Its own
// y-scale in the marker's unit; x is time across the draws.
function _labDrawMarkerChart(canvasId, key) {
  var canvas = document.getElementById(canvasId);
  if (!canvas) return;
  var m = _labMarkerIndex[key]; if (!m) return;
  var sex = _labSex();
  // oldest→newest canonical points, each keeping its entry so the flag goes through
  // _labFlagOn (the total-T-while-free-T-in-range rule), never raw _labFlag.
  var series = (_tcBwEntries || []).map(function (e) {
    var v = _labCanonical(e, key);
    return (v != null && e && e.date) ? { date: e.date, value: v, entry: e } : null;
  }).filter(Boolean).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  // Estimated free-T points (draws with total T but no measured free T) are plotted too,
  // as open rings, clearly marked — never for any other marker.
  var estPts = (key === 'free_t') ? _labFreeTEstPoints(_tcBwEntries) : [];
  var all = series.concat(estPts).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  var dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  var cssW = canvas.offsetWidth || 320, cssH = 210;
  canvas.width = cssW * dpr; canvas.height = cssH * dpr;
  canvas.style.width = cssW + 'px'; canvas.style.height = cssH + 'px';
  var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  var PAD = { top: 12, right: 14, bottom: 26, left: 44 };
  var cW = cssW - PAD.left - PAD.right, cH = cssH - PAD.top - PAD.bottom;

  if (!all.length) {
    ctx.fillStyle = '#888'; ctx.font = '12px -apple-system,system-ui,sans-serif';
    ctx.fillText('No values yet for this test.', PAD.left, PAD.top + 20);
    return;
  }
  var r = _labRangeFor(m, sex) || {};
  // y-range covers the data (measured AND estimated) AND the reference bounds, with a 8% margin.
  var vals = all.map(function (p) { return p.value; });
  var vmin = Math.min.apply(null, vals), vmax = Math.max.apply(null, vals);
  if (r.low != null) { vmin = Math.min(vmin, r.low); vmax = Math.max(vmax, r.low); }
  if (r.high != null) { vmin = Math.min(vmin, r.high); vmax = Math.max(vmax, r.high); }
  if (vmin === vmax) { vmin -= 1; vmax += 1; }
  var span = (vmax - vmin) || 1;
  vmin -= span * 0.08; vmax += span * 0.08;
  if (vmin < 0 && Math.min.apply(null, vals) >= 0 && (r.low == null || r.low >= 0)) vmin = 0;

  // x across dates (single point sits centred), spanning measured + estimated draws.
  var t0 = new Date(all[0].date + 'T12:00:00').getTime();
  var t1 = new Date(all[all.length - 1].date + 'T12:00:00').getTime();
  var tspan = (t1 - t0) || 1;
  function xOf(ms) { return all.length === 1 ? (PAD.left + cW / 2) : (PAD.left + ((ms - t0) / tspan) * cW); }
  function yOf(v) { return PAD.top + cH - ((v - vmin) / (vmax - vmin)) * cH; }

  // Normal-range band (clamped to the plot).
  if (r.low != null || r.high != null) {
    var yHi = (r.high != null) ? yOf(r.high) : PAD.top;
    var yLo = (r.low != null) ? yOf(r.low) : (PAD.top + cH);
    yHi = Math.max(PAD.top, Math.min(PAD.top + cH, yHi));
    yLo = Math.max(PAD.top, Math.min(PAD.top + cH, yLo));
    ctx.fillStyle = 'rgba(52,199,89,0.16)';
    ctx.fillRect(PAD.left, yHi, cW, Math.max(0, yLo - yHi));
    // Edge lines of the band.
    ctx.strokeStyle = 'rgba(52,199,89,0.5)'; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
    if (r.high != null) { ctx.beginPath(); ctx.moveTo(PAD.left, yOf(r.high)); ctx.lineTo(PAD.left + cW, yOf(r.high)); ctx.stroke(); }
    if (r.low != null)  { ctx.beginPath(); ctx.moveTo(PAD.left, yOf(r.low));  ctx.lineTo(PAD.left + cW, yOf(r.low));  ctx.stroke(); }
    ctx.setLineDash([]);
  }

  // y-axis ticks (3) in the marker unit.
  ctx.fillStyle = '#9aa'; ctx.font = '10px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
  for (var ti = 0; ti <= 3; ti++) {
    var vy = vmin + (vmax - vmin) * ti / 3;
    ctx.fillText(String(Math.round(vy * 100) / 100), PAD.left - 5, yOf(vy) + 3);
  }
  ctx.textAlign = 'start';

  // Trend line (dashed) — least squares across the MEASURED draws only, drawn across the
  // whole axis (endpoints from the fit's own origin, so a calculated point never shifts it).
  var fit = _labLinFit(series);
  if (fit) {
    var yA = fit.intercept + fit.slope * ((t0 - fit.x0ms) / 86400000);
    var yB = fit.intercept + fit.slope * ((t1 - fit.x0ms) / 86400000);
    ctx.strokeStyle = 'var(--muted2)'; ctx.strokeStyle = '#8a8f98';
    ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
    ctx.beginPath(); ctx.moveTo(xOf(t0), yOf(yA)); ctx.lineTo(xOf(t1), yOf(yB)); ctx.stroke();
    ctx.setLineDash([]);
  }

  // The line joining the actual (measured) draws.
  ctx.strokeStyle = '#0a84ff'; ctx.lineWidth = 2; ctx.lineJoin = 'round';
  ctx.beginPath();
  series.forEach(function (p, i) {
    var x = xOf(new Date(p.date + 'T12:00:00').getTime()), y = yOf(p.value);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  // A dashed grey connector runs from the last measured draw out to the estimated
  // point(s), so the calculated value reads as a projection, not a measurement.
  function msOf(p) { return new Date(p.date + 'T12:00:00').getTime(); }
  if (estPts.length && series.length) {
    ctx.strokeStyle = '#8a8f98'; ctx.lineWidth = 1.5; ctx.setLineDash([3, 3]);
    ctx.beginPath();
    var lastM = series[series.length - 1];
    ctx.moveTo(xOf(msOf(lastM)), yOf(lastM.value));
    estPts.forEach(function (p) { ctx.lineTo(xOf(msOf(p)), yOf(p.value)); });
    ctx.stroke(); ctx.setLineDash([]);
  }

  // Measured dots: filled, coloured by in/out of range (through _labFlagOn so total-T
  // reads 'expected' rather than high while free T is in its band).
  series.forEach(function (p) {
    var fl = _labFlagOn(p.entry, key, sex);
    var col = (fl === 'high' || fl === 'low') ? (m.safety ? '#ff453a' : '#ff9f0a') : '#34c759';
    var x = xOf(msOf(p)), y = yOf(p.value);
    ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fillStyle = col; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = '#000'; ctx.stroke();
  });

  // Estimated dots: open rings (hollow = calculated, not measured), coloured by the
  // derived value's own band. Flagged through _labFlagOn (the one flag path) by giving it
  // a synthetic entry carrying the calculated value — never a raw _labFlag call.
  estPts.forEach(function (p) {
    var fl = _labFlagOn({ markers: { free_t: { value: p.value, unit: '' } } }, 'free_t', sex);
    var col = (fl === 'high' || fl === 'low') ? (m.safety ? '#ff453a' : '#ff9f0a') : '#34c759';
    var x = xOf(msOf(p)), y = yOf(p.value);
    ctx.beginPath(); ctx.arc(x, y, 3.6, 0, Math.PI * 2);
    ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
  });

  // x-axis date labels: first, middle-ish, last (avoid crowding).
  ctx.fillStyle = '#9aa'; ctx.font = '9px -apple-system,system-ui,sans-serif';
  function dlabel(iso) { var p = iso.split('-'); return p[2] + '/' + p[1]; }
  var idxs = all.length <= 3 ? all.map(function (_, i) { return i; }) : [0, Math.floor((all.length - 1) / 2), all.length - 1];
  idxs.forEach(function (i) {
    var p = all[i];
    var x = xOf(new Date(p.date + 'T12:00:00').getTime());
    ctx.textAlign = i === 0 ? 'left' : (i === all.length - 1 ? 'right' : 'center');
    ctx.fillText(dlabel(p.date), Math.max(PAD.left, Math.min(PAD.left + cW, x)), PAD.top + cH + 14);
  });
  ctx.textAlign = 'start';
}

// "By test" list: every marker you have a value for, latest value + flag + sparkline,
// tapping it opens the per-marker trend page. This is the "click free testosterone →
// its graph" entry point.
function _labByTestCard(entries) {
  var keys = _labMarkersWithData(entries);
  if (!keys.length) return '';
  var sex = _labSex();
  // entries are newest-first; the most recent entry carrying each marker is its "latest".
  var latestFor = {};
  (entries || []).forEach(function (e) {
    if (!e || !e.date) return;
    _labEntryKeys(e).forEach(function (k) {
      if (_labCanonical(e, k) != null && (!latestFor[k] || e.date > latestFor[k].date)) latestFor[k] = e;
    });
  });
  var rows = keys.map(function (k) {
    var m = _labMarkerIndex[k]; if (!m) return '';
    var le = latestFor[k];
    var last = le ? { value: _labCanonical(le, k) } : null;
    var fl = le ? _labFlagOn(le, k, sex) : '';   // through the rule, never raw _labFlag
    var isEst = false;
    // Free T: when the most recent draw measured total T but not free T, the latest value
    // shown here is the calculated estimate (marked "calc"), not the older measured one.
    if (k === 'free_t') {
      var newest = (entries && entries[0]) ? entries[0] : null;
      var der = newest ? _labDerivedFreeT(newest, entries) : null;
      if (der && (!le || (newest.date || '') > le.date)) {
        last = { value: der.ft };
        // through the one flag path (synthetic entry), never a raw _labFlag.
        fl = _labFlagOn({ markers: { free_t: { value: der.ft, unit: '' } } }, 'free_t', sex);
        isEst = true;
      }
    }
    if (!last || last.value == null) return '';
    var meta = _labFlagMeta(fl, m && m.safety);
    var spark = _labSparkline(entries, k);
    var pill = fl ? '<span style="font-size:9px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;color:' + meta.color + ';border:1px solid ' + meta.color + '55;border-radius:5px;padding:1px 5px;flex-shrink:0">' + _esc(meta.label) + '</span>' : '';
    var estChip = isEst ? '<span style="font-size:9px;font-weight:800;letter-spacing:.4px;text-transform:uppercase;color:var(--muted2);border:1px solid var(--muted2);border-radius:5px;padding:1px 5px;flex-shrink:0">calc</span>' : '';
    return '<div onclick="_labOpenMarker(\'' + _esc(k) + '\')" style="display:flex;align-items:center;gap:8px;padding:11px 2px;border-bottom:1px solid var(--border);cursor:pointer">'
      + '<div style="font-size:13px;font-weight:600;color:var(--text)">' + _esc(m.label) + (m.safety ? ' <span style="color:var(--warning);font-size:10px">◆</span>' : '') + '</div>'
      + spark
      + '<div style="margin-left:auto;font-size:13px;font-weight:700;color:var(--text);font-variant-numeric:tabular-nums">' + (Math.round(last.value * 100) / 100) + ' <span style="font-size:10px;color:var(--muted2);font-weight:500">' + _esc(m.unit || '') + '</span></div>'
      + estChip
      + pill
      + '<span style="color:var(--muted2);font-size:14px;flex-shrink:0">›</span>'
      + '</div>';
  }).join('');
  return '<div class="card"><div class="card-header">'
    + '<div class="card-title-wrap"><div class="card-dot" style="background:var(--accent)"></div>'
    + '<div class="card-title">BY TEST</div></div>'
    + '<span style="font-size:11px;color:var(--muted2)">' + keys.length + '</span></div>'
    + '<div style="padding:0 16px 2px">' + rows
    + '<div style="font-size:10.5px;color:var(--muted2);padding:8px 0 2px;line-height:1.4">Tap a test for its full history, trend and normal range.</div>'
    + '</div></div>';
}

var _labExpanded = {};
function _labToggleEntry(idx) { _labExpanded[idx] = !_labExpanded[idx]; buildLabs(); }

function _labRender() {
  var entries = _tcBwEntries || [];
  var html = _labHeader();
  if (!entries.length) {
    html += '<div class="card"><div class="card-body" style="padding:26px 18px;text-align:center;color:var(--muted2)">' +
      '<div style="font-size:26px">🩸</div>' +
      '<div style="font-size:13px;margin-top:8px;font-weight:600;color:var(--text)">No bloodwork yet</div>' +
      '<div style="font-size:11.5px;margin-top:4px">Add your first blood test to see it flagged and trended here — and to power the T-Calc.</div>' +
      '<button onclick="_labOpenAddSheet()" style="margin-top:14px;background:var(--accent);color:#000;border:none;border-radius:9px;padding:11px 20px;font-size:13px;font-weight:800;cursor:pointer;font-family:inherit">Add bloodwork</button>' +
      '</div></div>';
    return html;
  }
  // The safety summary reads the latest draw that actually HAS results. A pending draw
  // is the newest entry by date and carries none, so passing entries[0] blindly would
  // blank the summary the moment a draw is logged.
  var _latestDone = entries.filter(function(e){ return _labDrawStatus(e) === 'done'; })[0];
  if (_latestDone) html += _labSafetyCard(_latestDone);
  html += _labByTestCard(entries);
  html += '<div class="card"><div class="card-header">'
    + '<div class="card-title-wrap"><div class="card-dot" style="background:var(--accent2)"></div>'
    + '<div class="card-title">ALL TESTS</div></div>'
    + '<span style="font-size:11px;color:var(--muted2)">' + entries.length + '</span></div>'
    + '<div style="padding:0 0 2px">'
    + entries.map(function (e, i) { return _labListRow(e, i); }).join('')
    + '</div></div>';
  return html;
}

// ── add sheet ─────────────────────────────────────────────────────────────────

var LAB_QUICK_KEYS = ['total_t', 'free_t', 'shbg', 'estradiol'];

function _labOpenAddSheet(prefillDate, preselect) {
  if (!_labMarkers) { syncLabMarkersFromAgent().then(function () { _labOpenAddSheet(prefillDate, preselect); }); return; }
  _labAdd = { date: _labAddStartDate(prefillDate), dose: '', values: {} };
  // When opened from a cycle checkpoint (#640) with a recommended panel, reveal the
  // full marker list so every recommended marker (incl. advanced ones) is enterable.
  _labMoreOpen = !!(preselect && preselect.length);
  var ol = document.createElement('div');
  ol.id = 'lab-add-overlay';
  ol.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:9999;display:flex;align-items:flex-end;justify-content:center';
  ol.onclick = function (e) { if (e.target === ol) _labCloseAddSheet(); };
  ol.innerHTML = '<div id="lab-add-sheet" style="background:var(--surface);border-radius:16px 16px 0 0;width:100%;max-width:480px;padding:20px 20px 36px;max-height:88vh;overflow-y:auto"></div>';
  document.body.appendChild(ol);
  _labRenderAddSheet();
}

// ⚠️ THE DRAW DATE IS NEVER ASSUMED. THE USER ENTERS IT.
// Henrik, 2026-11-28: "Make user always have to add date do not assume it is today.
// Results always comes a few dates after draw." The sheet used to open on today's date,
// so results typed in on the day they arrived were filed two days late — and the curve
// anchors on the draw date. The one date the sheet may open with is the date of a draw
// that is already in the record (LOG DRAW, then "Add results"): that date was given by
// the user, not guessed. A planned checkpoint date is a guess and is not carried in.
function _labAddStartDate(prefillDate) {
  if (typeof prefillDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(prefillDate)) return '';
  return _labEntryOnDate(prefillDate) ? prefillDate : '';
}

// ── THE DRAW DATE OF A SAVED BLOOD TEST CAN BE CORRECTED ───────────────────
// Same report: a test saved under the wrong date had no way back except delete and
// re-type. The detail sheet carries the date as a field with its own save.
var LAB_DATE_MSG = {
  missing: 'Enter the date the blood was drawn, then save. Results arrive days after the draw, so the app does not assume today.',
  future:  'The draw date cannot be in the future. Pick the day the blood was taken, then save.',
  taken:   'There is already a blood test on that date. Delete one of the two first (Delete on its card), then set the date.',
  failed:  'The date was not saved. Check the connection and press SAVE DATE again.'
};
function _labDrawDateRowHtml(entry) {
  if (!entry || !entry.id) return '';
  var today = new Date().toISOString().slice(0, 10);
  var lSty = 'font-size:11px;font-weight:700;letter-spacing:0.5px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;display:block';
  var iSty = 'background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 12px;color:var(--text);font-size:15px;font-family:inherit;outline:none;flex:1;min-width:0;box-sizing:border-box';
  return '<div style="margin:0 4px 12px"><label style="' + lSty + '">DRAW DATE</label>'
    + '<div style="display:flex;gap:8px;align-items:center">'
    + '<input id="lab-detail-date" type="date" value="' + _esc(entry.date || '') + '" max="' + today + '" style="' + iSty + '">'
    + '<button onclick="_labSaveEntryDate(\'' + _esc(entry.id) + '\')" style="background:var(--accent);color:#000;border:none;border-radius:8px;padding:11px 14px;font-size:12px;font-weight:800;letter-spacing:0.4px;cursor:pointer;font-family:inherit;flex-shrink:0">SAVE DATE</button>'
    + '</div></div>';
}
// Why a new date is refused, or '' when it can be saved. One blood test per date holds
// here as it does for LOG DRAW and the add sheet.
function _labDateChangeProblem(id, date) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return LAB_DATE_MSG.missing;
  if (date > new Date().toISOString().slice(0, 10)) return LAB_DATE_MSG.future;
  var clash = (_tcBwEntries || []).some(function (e) { return e && e.date === date && e.id !== id; });
  return clash ? LAB_DATE_MSG.taken : '';
}
async function _labSaveEntryDate(id, dateStr) {
  if (!id) return false;
  var el = (typeof document !== 'undefined') ? document.getElementById('lab-detail-date') : null;
  var date = (typeof dateStr === 'string') ? dateStr : (el ? el.value : '');
  var cur = (_tcBwEntries || []).filter(function (e) { return e && e.id === id; })[0];
  if (cur && cur.date === date) return true;
  var problem = _labDateChangeProblem(id, date);
  if (problem) { alert(problem); return false; }
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) { alert('Sign in required.'); return false; }
  try {
    var r = await fetch(AGENT_URL + '/bloodwork/' + encodeURIComponent(id), {
      method: 'PUT',
      headers: Object.assign({ 'Content-Type': 'application/json' }, h),
      body: JSON.stringify({ date: date })
    });
    if (!r.ok) { alert(LAB_DATE_MSG.failed); return false; }
  } catch (_e) { alert(LAB_DATE_MSG.failed); return false; }
  _tcBwEntries = null;
  if (typeof _tcBwLoading !== 'undefined') _tcBwLoading = true;
  await _tcFetchBwEntries();
  buildLabs();
  // The list is sorted by date, so the test may sit at a new index: stay on the same test.
  var entries = _tcBwEntries || [];
  for (var i = 0; i < entries.length; i++) {
    if (entries[i] && entries[i].id === id) { _labOpenDetail(i); break; }
  }
  return true;
}

function _labCloseAddSheet() {
  var ol = document.getElementById('lab-add-overlay');
  if (ol) ol.remove();
  _labAdd = null;
}

function _labInput(key) {
  var m = _labMarkerIndex[key];
  if (!m) return '';
  var lSty = 'font-size:11px;font-weight:700;letter-spacing:0.5px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;display:block';
  var iSty = 'background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 12px;color:var(--text);font-size:15px;font-family:inherit;outline:none;width:100%;box-sizing:border-box';
  var cur = _labAdd.values[key] || {};
  var units = [m.unit].concat((m.altUnits || []).map(function (a) { return a.unit; }));
  var unitCtl;
  if (units.length > 1) {
    unitCtl = '<select onchange="_labSetUnit(\'' + key + '\',this.value)" style="background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:9px;color:var(--text);font-size:12px;font-family:inherit;flex-shrink:0">' +
      units.map(function (u) { return '<option value="' + _esc(u) + '"' + ((cur.unit || m.unit) === u ? ' selected' : '') + '>' + _esc(u) + '</option>'; }).join('') + '</select>';
  } else {
    unitCtl = '<span style="font-size:11px;color:var(--muted2);flex-shrink:0;min-width:52px">' + _esc(m.unit) + '</span>';
  }
  return '<div style="margin-bottom:12px"><label style="' + lSty + '">' + _esc(m.label) + (m.safety ? ' <span style="color:var(--warning)">◆</span>' : '') + '</label>' +
    '<div style="display:flex;gap:8px;align-items:center">' +
      '<input type="text" inputmode="decimal" value="' + _esc(cur.value || '') + '" oninput="_labSetVal(\'' + key + '\',this.value)" placeholder="—" style="' + iSty + '">' +
      unitCtl +
    '</div></div>';
}

function _labSetVal(key, v) {
  if (!_labAdd.values[key]) _labAdd.values[key] = { value: '', unit: (_labMarkerIndex[key] || {}).unit || '' };
  _labAdd.values[key].value = v;
  // Total T, SHBG and free T all change the calculated free T — refresh it in place
  // (never a re-render, which would tear out the input being typed into).
  if (key === 'total_t' || key === 'shbg' || key === 'free_t') _labRefreshDerivedFT();
}
function _labSetUnit(key, u) {
  if (!_labAdd.values[key]) _labAdd.values[key] = { value: '', unit: u };
  _labAdd.values[key].unit = u;
  if (key === 'total_t' || key === 'shbg' || key === 'free_t') _labRefreshDerivedFT();
}
function _labSetDate(v) {
  _labAdd.date = v;
  // In place, never a re-render — see the note above _labDoseAtDrawHtml.
  var host = (typeof document !== 'undefined') ? document.getElementById('lab-dose-derived') : null;
  if (host) host.innerHTML = _labDoseAtDrawHtml(v);
  // The date decides which earlier draws can lend their SHBG, so the free-T estimate too.
  _labRefreshDerivedFT();
}
function _labSetDose(v) { _labAdd.dose = v; }
function _labToggleMore() { _labMoreOpen = !_labMoreOpen; _labRenderAddSheet(); }

// The computed half of the DOSE AT DRAW block, on its own so the date field can refresh
// it without re-rendering the sheet around the control being used — the same rule
// trtSolveSet follows, and for the same reason: a full re-render tears out the input
// (and on iOS, closes the date picker mid-interaction).
function _labDoseAtDrawHtml(dateStr) {
  var r = (typeof _tcRateAtDate === 'function') ? _tcRateAtDate(dateStr) : null;
  var out = '';
  if (r && r.mgPerDay > 0) {
    out += '<div style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 12px;margin-bottom:6px">'
      + '<div style="font-size:15px;font-weight:700;color:var(--text)">'
      + (Math.round(r.mgPerDay * 10) / 10) + ' mg T/day'
      + '<span style="font-size:12px;color:var(--muted2);font-weight:400"> \u00b7 '
      + Math.round(r.mgPerWeek) + ' mg/wk equivalent</span></div>'
      + (r.parts.length > 1
          ? ('<div style="font-size:11px;color:var(--muted2);margin-top:4px;line-height:1.5">'
             + r.parts.map(function (p) {
                 return _esc(p.label) + ' ' + (Math.round(p.mgPerDay * 10) / 10) + ' mg/day (' + p.pct + '%)';
               }).join(' \u00b7 ') + '</div>')
          : '')
      + '<div style="font-size:10px;color:var(--muted2);margin-top:5px">From your logged injections. '
      + 'Testosterone delivered, not milligrams of ester \u2014 esters differ in how much '
      + 'testosterone they carry, so their milligrams do not add up.</div></div>';
  } else if (r) {
    out += '<div style="font-size:11px;color:var(--muted2);margin-bottom:6px;line-height:1.5">'
      + 'Nothing on board on this date, from your logged injections.</div>';
  }
  out += '<div style="font-size:10px;color:var(--muted2);margin-bottom:4px">'
    + (r ? 'Override (mg/wk) \u00b7 only if the record is incomplete' : 'mg/wk \u00b7 optional')
    + '</div>';
  return out;
}

function _labRenderAddSheet() {
  var sheet = document.getElementById('lab-add-sheet');
  if (!sheet || !_labAdd) return;
  var today = new Date().toISOString().slice(0, 10);
  var lSty = 'font-size:11px;font-weight:700;letter-spacing:0.5px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;display:block';
  var iSty = 'background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:10px 12px;color:var(--text);font-size:15px;font-family:inherit;outline:none;width:100%;box-sizing:border-box';
  var h = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px">' +
    '<div style="font-family:var(--font-display);font-size:20px;letter-spacing:1px;color:var(--text)">ADD BLOODWORK</div>' +
    '<button onclick="_labCloseAddSheet()" style="background:none;border:none;color:var(--muted2);font-size:22px;cursor:pointer;line-height:1">×</button></div>';
  h += '<div style="margin-bottom:14px"><label style="' + lSty + '">DATE</label>' +
    '<input id="lab-date" type="date" value="' + _esc(_labAdd.date) + '" max="' + today + '" oninput="_labSetDate(this.value)" style="' + iSty + '"></div>';

  // Quick, common markers first (progressive disclosure).
  h += '<div style="font-size:11px;color:var(--muted2);margin-bottom:8px;font-weight:700;letter-spacing:0.5px">COMMON</div>';
  LAB_QUICK_KEYS.forEach(function (k) { if (_labMarkerIndex[k]) h += _labInput(k); });

  // Free T the draw did not measure, calculated from total T + SHBG (own, earlier draw,
  // or population). Refreshed in place by _labRefreshDerivedFT as the inputs change.
  h += '<div id="lab-ft-derived">' + _labAddDerivedFTHtml() + '</div>';

  // ── DOSE AT DRAW: ANSWERED, THEN OFFERED FOR CORRECTION ──────────────────
  // The app computes this from the logged injections now. The field stays, because the
  // record only knows what has been logged — a draw taken before the user started
  // logging, or during dosing done elsewhere, still has nothing to derive from — but it
  // is no longer a question the user has to answer from nothing. When there IS an
  // answer it is stated above the box, in the ester split that makes a single weekly
  // number impossible to give.
  h += '<div style="margin-bottom:12px"><label style="' + lSty + '">DOSE AT DRAW</label>'
    + '<div id="lab-dose-derived">' + _labDoseAtDrawHtml(_labAdd.date) + '</div>'
    + '<input type="text" inputmode="decimal" value="' + _esc(_labAdd.dose || '') + '" oninput="_labSetDose(this.value)" placeholder="\u2014" style="' + iSty + '"></div>';

  // Everything else, grouped by panel, behind a disclosure.
  h += '<button onclick="_labToggleMore()" style="width:100%;background:none;border:1px dashed var(--border);border-radius:8px;color:var(--muted2);font-size:12px;font-weight:700;letter-spacing:0.4px;cursor:pointer;padding:11px;font-family:inherit;margin:4px 0 14px">' +
    (_labMoreOpen ? 'Hide extra markers ▴' : '+ More markers ▾') + '</button>';
  if (_labMoreOpen) {
    (_labMarkers.panels || []).forEach(function (p) {
      var inPanel = (_labMarkers.markers || []).filter(function (m) { return m.panel === p.key && LAB_QUICK_KEYS.indexOf(m.key) < 0; });
      if (!inPanel.length) return;
      h += '<div style="font-size:11px;color:var(--muted2);margin:10px 0 8px;font-weight:700;letter-spacing:0.5px">' + _esc((p.label || p.key).toUpperCase()) + '</div>';
      inPanel.forEach(function (m) { h += _labInput(m.key); });
    });
  }

  h += '<button onclick="_labConfirmAdd()" style="width:100%;background:var(--accent);border:none;border-radius:10px;color:#000;font-size:14px;font-weight:800;letter-spacing:0.5px;padding:14px;cursor:pointer;font-family:inherit;margin-top:6px">SAVE</button>';
  sheet.innerHTML = h;
}

async function _labConfirmAdd() {
  if (!_labAdd) return;
  var date = _labAdd.date;
  if (!date) { alert(LAB_DATE_MSG.missing); return; }
  if (date > new Date().toISOString().slice(0, 10)) { alert(LAB_DATE_MSG.future); return; }

  var markers = {};
  Object.keys(_labAdd.values).forEach(function (k) {
    var v = _labAdd.values[k];
    if (v && v.value !== '' && v.value != null) {
      var num = parseDec(v.value);
      if (!isNaN(num)) markers[k] = { value: num, unit: (v.unit && v.unit !== (_labMarkerIndex[k] || {}).unit) ? v.unit : '' };
    }
  });
  if (!Object.keys(markers).length && !_labAdd.dose) { alert('Enter at least one result.'); return; }

  // canonical-unit mirrors so the free-T model keeps reading total_t/shbg/free_t.
  function mirror(k) {
    var mv = markers[k]; if (!mv) return null;
    return _labConvert(_labMarkerIndex[k], mv.value, mv.unit);
  }
  // Snapshot the SHBG-suppressor doses active NOW (same freeze the T-Calc entry does).
  var ghStack = (typeof _tcGhStack !== 'undefined' && _tcGhStack) ? _tcGhStack : [];
  var suppSnap = ghStack.map(function (gh) {
    var dr = gh.interactions && gh.interactions.shbg && gh.interactions.shbg.doseResponse;
    return { id: gh.pepId, dailyDose: (gh.dailyDose != null ? gh.dailyDose : null), unit: (dr && dr.unit) || '', startDate: gh.startDateStr || '' };
  }).filter(function (s) { return s.id; });

  var entry = {
    date: date,
    total_t: mirror('total_t'),
    shbg: mirror('shbg'),
    free_t: mirror('free_t'),
    dose_at_bw: (_labAdd.dose !== '' && _labAdd.dose != null) ? parseDec(_labAdd.dose) : null,
    markers: markers,
    suppressors: suppSnap
  };
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) { alert('Sign in required.'); return; }
  // ⚠️ RESULTS FOR A DRAW ALREADY LOGGED ARE AN UPDATE, NOT A NEW BLOOD TEST.
  // A pending draw is a real row with a real id — it is the same blood test, entered
  // before its numbers came back. POSTing here is what put 15 Sep in the list twice.
  //
  // Only a PENDING entry is filled in. An entry on this date that already HAS results
  // is a different situation: silently overwriting real numbers is worse than the
  // duplicate this fixes, so that case is left creating a second row as before.
  var _pending = (typeof _labEntryOnDate === 'function') ? _labEntryOnDate(date) : null;
  if (_pending && (_labDrawStatus(_pending) === 'done' || !_pending.id)) _pending = null;
  try {
    var r = await fetch(AGENT_URL + '/bloodwork' + (_pending ? ('/' + encodeURIComponent(_pending.id)) : ''), {
      method: _pending ? 'PUT' : 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, h),
      body: JSON.stringify(entry)
    });
    if (!r.ok) { alert('Failed to save.'); return; }
  } catch (_e) { alert('Network error.'); return; }
  _labCloseAddSheet();
  _tcBwEntries = null;
  if (typeof _tcBwLoading !== 'undefined') _tcBwLoading = true;
  await _tcFetchBwEntries();   // refresh shared store (also re-syncs the T-Calc)
  buildLabs();
  // If logged from a cycle bloodwork checkpoint, refresh that view so the
  // checkpoint reflects the new entry from the unified store.
  if (typeof renderCyclesTab === 'function' && typeof _currentTab !== 'undefined' && _currentTab === 'stacks') {
    try { renderCyclesTab(); } catch (_e) {}
  }
}

// ── Generic CSV import UI ──────────────────────────────────────────────────────
// Any app user, any lab: the file is read in the browser, mapped with the served
// catalogue, previewed, then written under the user's OWN login (POST/PUT /bloodwork).
// Nothing is user-specific — each import lands in the importer's own bloodwork.
function _labImportOpen() {
  if (!_labMarkers) { syncLabMarkersFromAgent().then(function () { _labImportOpen(); }); return; }
  if (typeof authHeaders === 'function' && !authHeaders()) { alert('Sign in to import bloodwork.'); return; }
  var inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.csv,text/csv,text/plain';
  inp.style.display = 'none';
  inp.onchange = function () { if (inp.files && inp.files[0]) _labImportHandleFile(inp.files[0]); document.body.removeChild(inp); };
  document.body.appendChild(inp);
  inp.click();
}

function _labImportHandleFile(file) {
  var reader = new FileReader();
  reader.onload = function () {
    var parsed;
    try { parsed = _labImportParseCsv(String(reader.result || '')); }
    catch (_e) { alert('Could not read that CSV.'); return; }
    if (parsed.error) { alert(parsed.error); return; }
    if (!parsed.mapped.length) { alert('No results in that file matched a known marker.\n\n' + (parsed.unmapped.length ? parsed.unmapped.length + ' row(s) had no matching marker.' : '')); return; }
    _labImportPreview = parsed;
    _labImportRenderSheet();
  };
  reader.onerror = function () { alert('Could not read that file.'); };
  reader.readAsText(file);
}

function _labImportRenderSheet() {
  var p = _labImportPreview; if (!p) return;
  var old = document.getElementById('lab-import-overlay'); if (old) old.remove();
  var ov = document.createElement('div');
  ov.id = 'lab-import-overlay';
  ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.85);z-index:9999;display:flex;align-items:flex-end;justify-content:center';
  ov.onclick = function (e) { if (e.target === ov) _labImportClose(); };
  var today = new Date().toISOString().slice(0, 10);
  var h = '<div style="background:var(--surface);border-radius:16px 16px 0 0;width:100%;max-width:480px;max-height:85vh;overflow:auto;padding:20px 18px 28px">';
  h += '<div style="font-size:16px;font-weight:800;color:var(--text);margin-bottom:4px">Import blood test</div>';
  h += '<div style="font-size:12px;color:var(--muted2);margin-bottom:14px">Mapped from your file against the marker catalogue. Review before saving — results save to your own bloodwork.</div>';
  p.dates.forEach(function (d) {
    var rows = p.mapped.filter(function (m) { return m.date === d; });
    var future = d !== '(no date)' && d > today;
    h += '<div style="background:var(--surface2);border-radius:10px;padding:12px 14px;margin-bottom:10px">';
    h += '<div style="font-size:13px;font-weight:700;color:var(--text);margin-bottom:8px">' + _esc(d === '(no date)' ? 'No date in file' : d) + (future ? ' <span style="color:#f59e0b">(future — skipped)</span>' : '') + ' · ' + rows.length + ' result' + (rows.length === 1 ? '' : 's') + '</div>';
    rows.forEach(function (m) {
      h += '<div style="display:flex;justify-content:space-between;font-size:12.5px;line-height:1.7;color:' + (m.suspect ? '#f59e0b' : 'var(--text)') + '">'
        + '<span style="color:' + (m.suspect ? '#f59e0b' : 'var(--muted)') + '">' + _esc(m.label) + (m.suspect ? ' ⚠' : '') + '</span>'
        + '<span style="font-weight:700">' + (m.censored ? '~' : '') + (Math.round(m.value * 100) / 100) + ' ' + _esc(m.unit) + '</span></div>';
      if (m.suspect) h += '<div style="font-size:10.5px;color:#f59e0b;margin:-2px 0 4px;line-height:1.4">' + _esc(m.suspectReason) + '</div>';
    });
    h += '</div>';
  });
  if (p.unmapped.length) {
    h += '<div style="font-size:11.5px;color:var(--muted2);margin-bottom:12px;line-height:1.5"><b>' + p.unmapped.length + ' row(s) not imported</b> (no matching marker or unit): '
      + _esc(p.unmapped.slice(0, 8).map(function (u) { return u.name; }).join(', ')) + (p.unmapped.length > 8 ? '…' : '') + '</div>';
  }
  var hasImportable = p.dates.some(function (d) { return d !== '(no date)' && d <= today; });
  h += '<div style="display:flex;gap:8px;margin-top:6px">';
  h += '<button onclick="_labImportClose()" style="flex:1;background:var(--surface2);color:var(--text);border:1px solid var(--border);border-radius:9px;padding:11px;font-size:13px;font-weight:700;cursor:pointer;font-family:inherit">Cancel</button>';
  h += '<button onclick="_labImportApply()"' + (hasImportable ? '' : ' disabled') + ' style="flex:2;background:' + (hasImportable ? 'var(--accent)' : 'var(--surface2)') + ';color:' + (hasImportable ? '#000' : 'var(--muted2)') + ';border:none;border-radius:9px;padding:11px;font-size:13px;font-weight:800;cursor:' + (hasImportable ? 'pointer' : 'default') + ';font-family:inherit">Save to bloodwork</button>';
  h += '</div></div>';
  ov.innerHTML = h;
  document.body.appendChild(ov);
}

function _labImportClose() {
  var ov = document.getElementById('lab-import-overlay'); if (ov) ov.remove();
  _labImportPreview = null;
}

// Write each dated group under the user's own login. A draw already on that date is
// UPDATED (its markers merged, existing ones kept) rather than duplicated; a new date
// is created. Mirrors the single-entry save path exactly (same mirrors + suppressor snap).
async function _labImportApply() {
  var p = _labImportPreview; if (!p) return;
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) { alert('Sign in required.'); return; }
  var today = new Date().toISOString().slice(0, 10);
  var ghStack = (typeof _tcGhStack !== 'undefined' && _tcGhStack) ? _tcGhStack : [];
  function suppSnap() {
    return ghStack.map(function (gh) {
      var dr = gh.interactions && gh.interactions.shbg && gh.interactions.shbg.doseResponse;
      return { id: gh.pepId, dailyDose: (gh.dailyDose != null ? gh.dailyDose : null), unit: (dr && dr.unit) || '', startDate: gh.startDateStr || '' };
    }).filter(function (s) { return s.id; });
  }
  var saved = 0, failed = 0;
  for (var di = 0; di < p.dates.length; di++) {
    var d = p.dates[di];
    if (d === '(no date)' || d > today) continue;
    var newMarkers = p.byDate[d];
    var existing = (_tcBwEntries || []).filter(function (e) { return e && e.date === d; })[0];
    var markers = {};
    if (existing && existing.markers) Object.keys(existing.markers).forEach(function (k) { markers[k] = existing.markers[k]; });
    Object.keys(newMarkers).forEach(function (k) { markers[k] = { value: newMarkers[k].value, unit: '' }; });  // canonical already
    function mirror(k) { var mv = markers[k]; return mv ? _labConvert(_labMarkerIndex[k], mv.value, mv.unit) : null; }
    var body = {
      date: d,
      total_t: mirror('total_t'), shbg: mirror('shbg'), free_t: mirror('free_t'),
      dose_at_bw: existing ? (existing.dose_at_bw != null ? existing.dose_at_bw : null) : null,
      markers: markers,
      suppressors: existing && existing.suppressors && existing.suppressors.length ? existing.suppressors : suppSnap()
    };
    try {
      var url = AGENT_URL + '/bloodwork' + (existing && existing.id ? ('/' + encodeURIComponent(existing.id)) : '');
      var r = await fetch(url, { method: existing && existing.id ? 'PUT' : 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, h), body: JSON.stringify(body) });
      if (r.ok) saved++; else failed++;
    } catch (_e) { failed++; }
  }
  _labImportClose();
  _tcBwEntries = null;
  if (typeof _tcBwLoading !== 'undefined') _tcBwLoading = true;
  if (typeof _tcFetchBwEntries === 'function') await _tcFetchBwEntries();
  buildLabs();
  if (failed) alert('Imported ' + saved + ' draw' + (saved === 1 ? '' : 's') + '; ' + failed + ' failed to save.');
}

async function _labDeleteEntry(id) {
  if (!id) return;
  // The row is gone after this; leaving its detail sheet open would show a deleted draw.
  if (typeof _labCloseDetail === 'function') _labCloseDetail();
  if (typeof confirmGlobalDelete === 'function' && !confirmGlobalDelete('this blood test')) return;
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) return;
  try {
    await fetch(AGENT_URL + '/bloodwork/' + encodeURIComponent(id), { method: 'DELETE', headers: h });
  } catch (_e) {}
  _tcBwEntries = null;
  if (typeof _tcBwLoading !== 'undefined') _tcBwLoading = true;
  await _tcFetchBwEntries();
  buildLabs();
}
