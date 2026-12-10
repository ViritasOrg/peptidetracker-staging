/* ── T-HISTORICAL ──────────────────────────────────────────────────────────
 * Historical free-T view.
 *
 * ⚠️ THIS VIEW READS AND PLOTS. IT NEVER CALCULATES. ⚠️
 * The curve is loaded straight from the backend (`/plasma-history`, marker
 * `free_t`) and drawn. It must never re-derive, recompute, backfill or
 * re-capture the series on load — not "just once", not "only when the store
 * looks empty or stale". If the backend has no data the view shows an empty
 * state and says where the data comes from.
 *
 * Writing is owned by T-Calc, which is where the PK model lives, and it happens
 * ONLY on an explicit user action: the "Update saved history" button
 * (`tcSaveHistoryFromCurve`) stores the plasma curve verbatim as displayed.
 * Nothing captures automatically — not on load, not on profile save, not even
 * when a past injection is logged. Stored history stays exactly as the user last
 * saved it until they choose to refresh it.
 *
 * Why the rule exists: buildTHist used to backfill when the store looked empty
 * or the tail looked stale. Opening the History tab therefore recomputed the
 * whole series with whatever the client model happened to be and wrote it back
 * over the stored values — so a model bug silently rewrote saved history, and
 * the view disagreed with the source of truth it was supposed to be showing.
 *
 * A date slider scrubs the as-of day; week / month / year / all zoom levels
 * frame the window; injection ticks annotate the shots.
 *
 * This file also owns the "add a past injection" modal (reachable from the
 * Today view and T-Calc) that onboards a user already mid-cycle: it records a
 * real past injection to `/injections` — the app-wide source of truth — and,
 * for testosterone, mirrors it into the T-Calc manual log so it also surfaces
 * on the T-Calc plasma curve.
 * ------------------------------------------------------------------------- */

var _thZoom      = 'all';      // 'week' | 'month' | 'year' | 'all'
var _thFocusDay  = null;       // as-of day index (days from first stored day); null → last day
var _thPrevLastDay = null;     // series end at the last render — see _thNormFocusDay

// Keep the "as of" readout on the series END unless the user has deliberately moved
// the slider off it.
//
// _thFocusDay is module-level and was only reset when it fell OUTSIDE the series
// (null / <0 / > totalDays). A series that GREW therefore left the focus sitting on
// the OLD last day: after capturing 13–14 Aug the readout still said
// "As of 12 Aug · 858 pmol/L" while T-Calc showed 894 for today — and the chart drew
// the new points, so the curve looked right and only the number was stale.
// Reported 2026-08-14: "T-history shows a similar curve but puts me at 858?"
//
// Nothing was miscalculated: the stored value for 14 Aug was 893.99, matching T-Calc
// exactly. This is a display cursor, not a computation — the view still only reads
// and plots what is stored.
function _thNormFocusDay(series){
  var wasAtEnd = (_thPrevLastDay !== null && _thFocusDay === _thPrevLastDay);
  if (_thFocusDay === null || _thFocusDay < 0 || _thFocusDay > series.totalDays || wasAtEnd)
    _thFocusDay = series.lastDay;
  _thPrevLastDay = series.lastDay;
}
var _thData      = undefined;  // cached /plasma-history rows (undefined until first fetch)
var _thInjections;             // cached /injections rows (for tick marks + capture)
var _TH_MARKER   = 'free_t';
var _TH_TAIL_DAYS = 0;         // curve ends AT the last injection — never plot past it
var _TH_MAX_SANE = 6000;       // pmol/L — above this the calibration is bad; never store it

/* ── data source (backend) ──────────────────────────────────────────────── */

// Logged testosterone injections mapped to the PK model's shape. Only tier
// 'trt' feeds free T. Reads compound_id → compId; dose → doseMg.
function _thLoggedTrt(rows) {
  return (rows || [])
    .filter(function(e){ return e && e.logged && e.tier === 'trt' && e.date && parseDec(e.dose) > 0; })
    .map(function(e){ return { compId: e.compound_id, doseMg: parseDec(e.dose), date: e.date }; });
}

// Merged administered testosterone log used for the free-T computation: the
// T-Calc manual log (the user's recorded history / plan) UNION the logged trt
// injections from the /injections store, de-duplicated by compound+date+dose,
// restricted to the past (<= today), ascending. This is the single input that
// makes the captured history agree with the T-Calc curve.
function _thMergedPastLog() {
  var out = [], seen = {}, today = _thTodayStr();
  function add(compId, doseMg, date) {
    if (!compId || !date || !(parseDec(doseMg) > 0) || date > today) return;
    var k = compId + '|' + date + '|' + parseDec(doseMg);
    if (seen[k]) return; seen[k] = 1;
    out.push({ compId: compId, doseMg: parseDec(doseMg), date: date });
  }
  var mlog = (typeof _tcp !== 'undefined' && _tcp && _tcp.manualLog) ? _tcp.manualLog : [];
  mlog.forEach(function(e){ add(e.compId, e.doseMg, e.date); });
  _thLoggedTrt(_thInjections).forEach(function(e){ add(e.compId, e.doseMg, e.date); });
  out.sort(function(a,b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  return out;
}

function _thTodayStr() {
  var d = new Date(); return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}
function _thUtcDateStr(ms) {
  var d = new Date(ms); return d.getUTCFullYear() + '-' + String(d.getUTCMonth()+1).padStart(2,'0') + '-' + String(d.getUTCDate()).padStart(2,'0');
}

// Free-T history is WRITTEN elsewhere — by T-Calc (which owns the PK model), only on an
// explicit user action (the "Update saved history" button → tcSaveHistoryFromCurve).
// This file does not compute or persist the curve. It fetches and plots. Deliberately no
// _thComputeFreeT / _captureFreeTHistory here — see the header and the HISTORY VIEWS rule
// in CLAUDE.md for why re-deriving in the view is a bug.

/* ── history view (fetch & plot) ────────────────────────────────────────── */

function _thDayToMs(series, day){ return series.firstMs + day * 86400000; }
function _thFmtDate(ms){ var d = new Date(ms); var M=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return d.getDate()+' '+M[d.getMonth()]+' '+String(d.getFullYear()).slice(2); }
var _TH_ZOOM_DAYS = { week: 7, month: 30, year: 365 };

// Zoom levels always available: a fixed 1-week / 1-month / 1-year window, plus
// "All" (the full history). The window is exactly its calendar period regardless
// of how much data exists (a shorter history simply sits inside the fixed window).
function _thZoomLevels() {
  return [{id:'week',label:'W'},{id:'month',label:'M'},{id:'year',label:'Y'},{id:'all',label:'All'}];
}

// The visible day window for a zoom level. Each period zoom is EXACTLY 1 week /
// 1 month / 1 year wide (7 / 30 / 365 days), ending at the as-of day (the slider),
// so it can extend earlier than the first data point (empty axis) but never past
// the latest injection. "All" spans the whole history. Returns {winStart, winEnd}.
function _thWindow(zoom, focusDay, totalDays) {
  if (zoom === 'all') return { winStart: 0, winEnd: totalDays };
  var period = _TH_ZOOM_DAYS[zoom] || totalDays;
  var winEnd = Math.min(totalDays, (focusDay == null ? totalDays : focusDay));
  var winStart = winEnd - period;   // exactly `period` days wide
  return { winStart: winStart, winEnd: winEnd };
}

// Build the render series from the stored free-T values — no PK math. Returns
// {firstMs,totalDays,lastDay,ft:[pmol/L per day],maxFt,injections[],calibrated,unit} or null.
function _thSeries() {
  // History is the PAST. A stored point dated after today is never valid history — drop
  // it before plotting. This is a display-integrity guard, not a calculation: it renders
  // fewer of the stored points, it never invents or recomputes any. (Belt-and-braces with
  // the capture cap in T-Calc, which no longer WRITES future points; this also cleans up
  // any future points an older build already stored, without touching the backend.)
  var _thToday = _thTodayStr();
  var rows = (_thData || [])
    .filter(function(e){ return (e.marker || 'free_t') === _TH_MARKER && e.date && isFinite(e.value) && e.date <= _thToday; })
    .sort(function(a,b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  if (!rows.length) return null;
  var firstMs = new Date(rows[0].date + 'T12:00:00').getTime();
  var lastMs  = new Date(rows[rows.length-1].date + 'T12:00:00').getTime();
  var lastDay = Math.round((lastMs - firstMs) / 86400000);
  if (lastDay < 0) return null;
  var ft = new Float64Array(lastDay + 1), have = new Uint8Array(lastDay + 1), maxFt = 0;
  rows.forEach(function(e){
    var d = Math.round((new Date(e.date + 'T12:00:00').getTime() - firstMs) / 86400000);
    if (d >= 0 && d <= lastDay) { ft[d] = e.value; have[d] = 1; if (e.value > maxFt) maxFt = e.value; }
  });
  // Fill any gaps (normally none — the series is daily) by linear interpolation,
  // carrying the nearest known value at the ends. Purely cosmetic continuity.
  var prev = -1;
  for (var t = 0; t <= lastDay; t++) {
    if (have[t]) {
      if (prev >= 0 && t - prev > 1) {
        var span = t - prev, a = ft[prev], b = ft[t];
        for (var j = prev + 1; j < t; j++) ft[j] = a + (b - a) * (j - prev) / span;
      } else if (prev < 0 && t > 0) {
        for (var j2 = 0; j2 < t; j2++) ft[j2] = ft[t];
      }
      prev = t;
    }
  }
  if (prev >= 0 && prev < lastDay) for (var j3 = prev + 1; j3 <= lastDay; j3++) ft[j3] = ft[prev];
  var unit = rows[0].unit || 'pmol/L';
  var injections = _thMergedPastLog().map(function(e){
    return { day: Math.round((new Date(e.date + 'T12:00:00').getTime() - firstMs) / 86400000), date: e.date };
  }).filter(function(x){ return x.day >= 0 && x.day <= lastDay; });
  return { firstMs: firstMs, totalDays: lastDay, lastDay: lastDay, ft: ft, maxFt: maxFt,
           calibrated: (unit === 'pmol/L'), unit: unit, injections: injections, count: rows.length };
}

// Fetch stored free-T history and injections, then render. If the store is empty
// but the user has injections/history, capture once (backfill) and re-fetch —
// this self-onboards an existing user's data without any manual step.
// Fetch stored free-T history and injections, then render. READ ONLY — this view
// loads what the backend has and plots it. It must never compute, re-derive, backfill
// or re-capture the curve: writing is owned by T-Calc, which is where the PK model
// lives. An earlier version backfilled from here when the store looked empty or stale,
// which meant opening the History tab silently recomputed the whole series with the
// current client model and wrote it back over the stored values.
function buildTHist() {
  var host = document.getElementById('thist-body');
  if (!host) return;
  if (_thData === undefined && _thInjections === undefined)
    host.innerHTML = '<div style="padding:48px;text-align:center"><div class="today-spinner"><div class="today-spinner-dot"></div></div></div>';
  else _thRender(host);
  var hdrs = authHeaders();
  Promise.all([
    fetch(AGENT_URL + '/plasma-history?marker=' + _TH_MARKER, { headers: hdrs }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; }),
    fetch(AGENT_URL + '/injections?active_only=false', { headers: hdrs }).then(function(r){ return r.ok ? r.json() : []; }).catch(function(){ return []; })
  ]).then(function(res){
    _thData       = Array.isArray(res[0]) ? res[0] : [];
    _thInjections = Array.isArray(res[1]) ? res[1] : [];
    if (_currentTab === 'thist') { var h = document.getElementById('thist-body'); if (h) _thRender(h); }
  });
}

function _thRender(host) {
  if (!host) host = document.getElementById('thist-body');
  if (!host) return;
  var series = _thSeries();
  var addBtn = '<button onclick="openPastInjection()" style="width:100%;background:none;border:1px dashed var(--border);border-radius:10px;color:var(--muted2);font-size:13px;font-weight:700;padding:12px;cursor:pointer;font-family:inherit;letter-spacing:0.3px">+ Log a past injection</button>';
  if (!series) {
    var haveInj = _thMergedPastLog().length > 0;
    var msg = haveInj
      ? 'Your injections are recorded, but a free-T curve needs a blood test to calibrate. Add a measured free-T value (and birth year) in <b>T-Calc</b> and it will appear here.'
      : 'Check off your testosterone injections in the <b>Today</b> view as you take them, or log past ones below. Your free-T history then appears here.';
    host.innerHTML = '<div style="display:flex;flex-direction:column;gap:16px;padding:32px 24px 24px"><div style="text-align:center;color:var(--muted2)">' +
      '<div style="font-size:34px;margin-bottom:12px">📉</div>' +
      '<div style="font-size:14px;font-weight:700;color:var(--text);margin-bottom:8px">No free-T history yet</div>' +
      '<div style="font-size:13px;line-height:1.5">' + msg + '</div></div>' + addBtn + '</div>';
    return;
  }
  _thNormFocusDay(series);
  var zooms = _thZoomLevels();
  if (!zooms.some(function(z){ return z.id === _thZoom; })) _thZoom = 'all';
  var zBtns = zooms.map(function(z){
    var sel = _thZoom === z.id;
    return '<button id="th-zoom-'+z.id+'" onclick="_thSetZoom(\''+z.id+'\')" style="flex:1;background:'+(sel?'rgba(224,80,80,0.22)':'none')+';color:'+(sel?'#e05050':'var(--muted2)')+';border:1px solid '+(sel?'#e0505066':'var(--border)')+';border-radius:8px;padding:7px 4px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">'+z.label+'</button>';
  }).join('');
  var h = '<div style="display:flex;flex-direction:column;gap:14px;padding:16px 20px">';
  h += '<div style="font-size:11px;color:var(--muted2);line-height:1.5">Historical free-T from your logged testosterone injections. Read-only — loaded from your saved history.</div>';
  h += '<div style="display:flex;gap:6px">'+zBtns+'</div>';
  h += '<div style="background:var(--surface2);border:1px solid var(--border);border-radius:14px;padding:14px">';
  h += '<canvas id="th-chart" style="width:100%;display:block"></canvas>';
  h += '<div style="margin-top:12px"><input id="th-slider" type="range" min="0" max="'+series.totalDays+'" value="'+_thFocusDay+'" step="1" oninput="_thSetFocusDay(this.value)" style="width:100%;accent-color:#e05050"></div>';
  h += '<div id="th-readout" style="margin-top:8px;font-size:12px;color:var(--text);text-align:center;min-height:16px"></div>';
  h += '</div>';
  if (!series.calibrated) h += '<div style="font-size:11px;color:var(--muted2);line-height:1.5">Add a measured free-T value (and birth year) in T-Calc to calibrate the vertical scale to pmol/L. Showing relative shape until then.</div>';
  h += addBtn;
  h += '</div>';
  host.innerHTML = h;
  _thRedraw();
}

function _thSetZoom(z){ _thZoom = z; ['week','month','year','all'].forEach(function(zz){ var b=document.getElementById('th-zoom-'+zz); if(!b)return; var sel=zz===z; b.style.background=sel?'rgba(224,80,80,0.22)':'none'; b.style.color=sel?'#e05050':'var(--muted2)'; b.style.borderColor=sel?'#e0505066':'var(--border)'; }); _thRedraw(); }
function _thSetFocusDay(v){ _thFocusDay = parseInt(v,10) || 0; _thRedraw(); }

function _thRedraw() {
  var series = _thSeries();
  if (!series) return;
  _thNormFocusDay(series);
  _thDrawChart('th-chart', series, _thZoom, _thFocusDay);
  var ro = document.getElementById('th-readout');
  if (ro) {
    var ftv = series.ft[Math.max(0, Math.min(series.totalDays, _thFocusDay))] || 0;
    var focusMs = _thDayToMs(series, _thFocusDay);
    var val = series.calibrated ? (Math.round(ftv) + ' pmol/L') : (Math.round(ftv*10)/10 + ' (rel.)');
    ro.innerHTML = '<span style="color:var(--muted2)">As of</span> <b>' + _thFmtDate(focusMs) + '</b> · <span style="color:#e05050;font-weight:700">' + val + '</span> free T';
  }
}

function _thDrawChart(canvasId, series, zoom, focusDay) {
  var canvas = document.getElementById(canvasId); if (!canvas) return;
  var dpr = window.devicePixelRatio || 1;
  var cssW = canvas.offsetWidth || 300, cssH = 150;
  canvas.width = cssW*dpr; canvas.height = cssH*dpr; canvas.style.width = cssW+'px'; canvas.style.height = cssH+'px';
  var ctx = canvas.getContext('2d'); ctx.scale(dpr, dpr);
  var _w = _thWindow(zoom, focusDay, series.totalDays);
  var winStart = _w.winStart, winEnd = _w.winEnd;
  if (winEnd <= winStart) winEnd = winStart + 1;
  // The curve/ticks only exist within the data range [0, totalDays]; the axis may
  // extend earlier (a fixed 1-month/1-year window on a shorter history) — draw the
  // curve only where there is data so the empty part of the window stays blank.
  var dStart = Math.max(winStart, 0), dEnd = Math.min(winEnd, series.totalDays);
  var PAD = {top:12, right:12, bottom:26, left:44};
  var cW = cssW - PAD.left - PAD.right, cH = cssH - PAD.top - PAD.bottom;
  var yMax = (series.maxFt > 0 ? series.maxFt : 1) * 1.12, yMin = 0;
  var xOf = function(day){ return PAD.left + (day - winStart) / (winEnd - winStart) * cW; };
  var yOf = function(v){ return PAD.top + cH - (v - yMin) / (yMax - yMin) * cH; };
  ctx.strokeStyle = '#3A352B'; ctx.lineWidth = 0.5;
  ctx.fillStyle = '#777'; ctx.font = '9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
  for (var g = 0; g <= 3; g++) { var gy = PAD.top + cH/3*g; ctx.beginPath(); ctx.moveTo(PAD.left, gy); ctx.lineTo(PAD.left+cW, gy); ctx.stroke(); var lv = yMax - (yMax-yMin)*(g/3); ctx.fillText(series.calibrated ? String(Math.round(lv)) : (Math.round(lv*10)/10).toFixed(1), PAD.left-4, gy+3); }
  series.injections.forEach(function(inj){ if (inj.day < dStart || inj.day > dEnd) return; var x = xOf(inj.day); ctx.strokeStyle = '#e0505055'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, PAD.top); ctx.lineTo(x, PAD.top+cH); ctx.stroke(); ctx.fillStyle = '#e05050'; ctx.beginPath(); ctx.moveTo(x, PAD.top+cH-4); ctx.lineTo(x-3, PAD.top+cH+2); ctx.lineTo(x+3, PAD.top+cH+2); ctx.closePath(); ctx.fill(); });
  if (dEnd > dStart) {
    var grad = ctx.createLinearGradient(0, PAD.top, 0, PAD.top+cH);
    grad.addColorStop(0, '#e0505044'); grad.addColorStop(1, '#e0505000');
    ctx.beginPath(); ctx.moveTo(xOf(dStart), PAD.top+cH);
    for (var d = dStart; d <= dEnd; d++) ctx.lineTo(xOf(d), yOf(series.ft[d] || 0));
    ctx.lineTo(xOf(dEnd), PAD.top+cH); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath();
    for (var d2 = dStart; d2 <= dEnd; d2++) { var x2 = xOf(d2), y2 = yOf(series.ft[d2] || 0); if (d2 === dStart) ctx.moveTo(x2, y2); else ctx.lineTo(x2, y2); }
    ctx.strokeStyle = '#e05050'; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
  }
  if (focusDay >= dStart && focusDay <= dEnd) {
    var fx = xOf(focusDay), fy = yOf(series.ft[focusDay] || 0);
    ctx.strokeStyle = '#e8ff3c'; ctx.lineWidth = 1; ctx.setLineDash([3,3]); ctx.beginPath(); ctx.moveTo(fx, PAD.top); ctx.lineTo(fx, PAD.top+cH); ctx.stroke(); ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(fx, fy, 4, 0, Math.PI*2); ctx.fillStyle = '#e8ff3c'; ctx.fill(); ctx.beginPath(); ctx.arc(fx, fy, 1.8, 0, Math.PI*2); ctx.fillStyle = '#000'; ctx.fill();
  }
  ctx.fillStyle = '#777'; ctx.font = '9px -apple-system,system-ui,sans-serif';
  ctx.textAlign = 'left';   ctx.fillText(_thFmtDate(_thDayToMs(series, winStart)), PAD.left, PAD.top+cH+16);
  ctx.textAlign = 'right';  ctx.fillText(_thFmtDate(_thDayToMs(series, winEnd)), PAD.left+cW, PAD.top+cH+16);
  ctx.textAlign = 'right';  ctx.fillStyle = '#e05050'; ctx.fillText(series.calibrated ? 'pmol/L' : 'rel.', PAD.left+cW, PAD.top+8);
}

/* ── add-a-past-injection modal ─────────────────────────────────────────── */

// { tier, compId, dose, unit, date, time, isSeries, count, intervalDays, logged }
//
// SERIES + "already taken" moved here from T-Calc's Add sheet on 2026-08-20, at
// Henrik's request: "The Add past injections, should instead be able to add a series
// of injections as well as have a checkbox if these old injections should already be
// checked (most common use case for a mid cycle user)."
//
// `logged` defaults TRUE because that is the case this sheet exists for: someone who
// has been running a protocol and is only now entering it. Those doses were taken.
// Leaving it unticked writes them as past-dated PLANNED rows, which the free-T model
// deliberately excludes — so the default is also the one that makes the curve right.
var _piDraft = null;

// Calendar-day stepping, never +86400000 ms. Across a DST boundary the millisecond
// form drifts an hour and eventually lands a dose on the wrong date.
function _piAddDays(dateStr, n) {
  var p = String(dateStr || '').split('-');
  var d = new Date(+p[0], +p[1] - 1, +p[2]);
  d.setDate(d.getDate() + n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' +
         String(d.getDate()).padStart(2, '0');
}

// The dates a draft describes: one, or a run stepping backwards-compatible forward
// from the first. Returns [] when the draft cannot produce any.
function _piDates(d) {
  if (!d || !d.date) return [];
  if (!d.isSeries) return [d.date];
  var n = parseInt(d.count, 10) || 0;
  var iv = parseDec(d.intervalDays) || 0;
  if (!(n > 0) || !(iv > 0)) return [];
  var out = [];
  for (var i = 0; i < n; i++) out.push(_piAddDays(d.date, Math.round(i * iv)));
  return out;
}

// The compounds of a tier, by name (Henrik, 2026-11-19, on this sheet's Peptide list: it
// "isn't sorted by name"). A copy: the catalogues keep their own order.
function _piCat(tier) {
  var list;
  if (tier === 'peptide')  list = (typeof PEPTIDE_CAT !== 'undefined' ? PEPTIDE_CAT : []);
  else if (tier === 'enhanced') list = (typeof ENHANCEMENT_COMPOUNDS !== 'undefined' ? (ENHANCEMENT_COMPOUNDS || []) : []);
  else list = (typeof TRT_CAT !== 'undefined' ? TRT_CAT : []);   // trt
  return list.slice().sort(function(a, b){
    return String(a.name).localeCompare(String(b.name), 'en', {sensitivity:'base', numeric:true});
  });
}
// THE SHEET ASKS FOR THE PEPTIDE CATALOGUE ITSELF WHEN THE APP HOLDS NONE.
// Henrik, 2026-11-19: "I was adding an ad-hoc injection and picked peptide" and PT-141 was
// not in the list. The catalogue is fetched at start and retried for two minutes; an app
// started while the backend was not serving it kept the bundled list until it was closed
// and reopened, and an installed PWA is rarely closed. This sheet is where a peptide that
// is never part of a stack gets logged, so it cannot depend on that.
function _piEnsurePeptides() {
  if (typeof syncPeptideCatalogFromAgent !== 'function' || typeof PEPTIDE_CAT === 'undefined') return Promise.resolve(false);
  var had = PEPTIDE_CAT.length;
  if (PEPTIDE_CAT.some(function(c){ return c._served; })) return Promise.resolve(false);
  return syncPeptideCatalogFromAgent().then(function(){
    var grew = PEPTIDE_CAT.length > had;
    if (grew && _piDraft && _piDraft.tier === 'peptide' && document.getElementById('pi-overlay')) _piRerender();
    return grew;
  }, function(){ return false; });
}
function _piCatEntry(tier, id) {
  return _piCat(tier).find(function(c){ return c.id === id; }) || null;
}
function _piDefaultUnit(tier) { return tier === 'peptide' ? 'µg' : 'mg'; }

// ── MILLILITRES IN, MILLIGRAMS OUT ───────────────────────────────────────────
// Henrik, 2026-12-09: "If I pick Nebido (250mg/ml) and then 5ml I expect the actual
// dose to be calculated." An oil is drawn by volume but the record, the row and the
// free-T curve are all in mg, so when a volume is entered for a compound whose vial
// strength is known it is converted to mg on save (and shown live as it is typed).
// mg/ml comes from the same catalogue the rest of the app reads — never guessed.
function _piConcMgPerMl(tier, id) {
  if (tier === 'trt') return (typeof _trtDefaultConc === 'function') ? (_trtDefaultConc(id) || 0) : 0;
  if (tier === 'enhanced') return (typeof _enhConcMgPerMl === 'function') ? (_enhConcMgPerMl(id) || 0) : 0;
  return 0;  // peptides and anything without a known vial strength keep the unit entered
}
// The stored dose/unit for the current draft: a millilitre volume on an oil with a
// known strength becomes mg; everything else is left exactly as entered.
function _piStoredDose(d) {
  var ml = parseDec(d.dose);
  var conc = _piConcMgPerMl(d.tier, d.compId);
  if (String(d.unit) === 'ml' && conc > 0 && ml > 0) {
    return { dose: String(Math.round(ml * conc * 100) / 100), unit: 'mg', converted: true, conc: conc };
  }
  return { dose: String(parseDec(d.dose)), unit: d.unit || _piDefaultUnit(d.tier), converted: false, conc: conc };
}
function _piMlPreview_html(d) {
  if (!d) return '';
  var conc = _piConcMgPerMl(d.tier, d.compId);
  var ml = parseDec(d.dose);
  if (!(String(d.unit) === 'ml' && conc > 0 && ml > 0)) return '';
  var cat = _piCatEntry(d.tier, d.compId);
  var nm = cat ? cat.name : d.compId;
  return '= <b>' + _esc(String(Math.round(ml * conc * 100) / 100)) + ' mg</b> · ' +
    _esc(nm) + ' ' + _esc(String(conc)) + ' mg/ml';
}
function _piMlPreview() {
  var el = document.getElementById('pi-ml-mg'); if (!el) return;
  var html = _piMlPreview_html(_piDraft);
  if (html) { el.style.display = 'block'; el.innerHTML = html; }
  else { el.style.display = 'none'; el.textContent = ''; }
}

// ── INJECTION SITE, ENTERED WITH THE DOSE ─────────────────────────────────────
// Henrik, 2026-12-09: "when you add an injection the injection site must be entered
// at the same time, not like a weird step later." The site belongs to oils only —
// the same test the Today row uses (_injSiteApplies) — so the control shows for TRT
// and for an enhanced vial, and is absent for peptides, tablets and anything with no
// draw. It opens the SAME body-image picker the Today row opens, in a draft mode that
// writes the chosen site onto the draft instead of a stored row: one picker, one site
// model (inj-site.js), never a second one invented here.
function _piSiteApplies(d) {
  return !!(d && typeof _injSiteApplies === 'function' &&
            _injSiteApplies({ tier: d.tier, compound_id: d.compId }));
}
function _piSiteWrapHtml(d) {
  if (!_piSiteApplies(d)) return '';
  var lSty = 'font-size:10px;font-weight:700;letter-spacing:1px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;display:block';
  var lbl = (typeof _injSiteLabel === 'function') ? _injSiteLabel(d.site) : '';
  var nm  = (typeof _injSiteName  === 'function') ? _injSiteName(d.site)  : '';
  var set = !!lbl;
  var face = set
    ? '<b style="color:var(--accent)">' + _esc(lbl) + '</b> &middot; ' + _esc(nm)
    : 'Tap to choose where you injected';
  return '<label style="' + lSty + '">Injection site</label>' +
    '<button type="button" id="pi-site" onclick="_piChooseSite()" style="width:100%;text-align:left;' +
    'background:var(--surface2);border:1px solid ' + (set ? 'var(--accent)' : 'var(--border)') + ';' +
    'border-radius:8px;padding:11px 12px;color:var(--text);font-size:15px;font-family:inherit;cursor:pointer;margin-bottom:16px">' +
    face + '</button>';
}
// Updated IN PLACE, like the ml preview — a full rerender here would tear out the dose
// field the user may be mid-type in and take the caret with it.
function _piSiteSync() {
  var w = document.getElementById('pi-site-wrap'); if (!w) return;
  w.innerHTML = _piSiteWrapHtml(_piDraft);
}
// A synthetic row for the picker: it reads a row's site, compound, dose and date for its
// title and selected spot. The dose is shown already converted to mg (ml in, mg out) so
// the picker's subtitle matches what the record will hold.
function _piDraftRow() {
  var d = _piDraft || {};
  var cat = _piCatEntry(d.tier, d.compId);
  var st = _piStoredDose(d);
  return { id: 'pi-draft', site: (d.site || null), compound_id: d.compId,
           compound_name: (cat ? cat.name : d.compId), tier: d.tier,
           dose: st.dose, unit: st.unit, date: (d.date || ''), logged: false };
}
function _piChooseSite() {
  if (!_piDraft || typeof openInjSitePicker !== 'function') return;
  openInjSitePicker('pi-draft', { draftRow: _piDraftRow(),
    onPick: function(site){ if (_piDraft) _piDraft.site = (site || null); _piSiteSync(); } });
}

function openPastInjection(tier) {
  var t = (tier === 'peptide' || tier === 'enhanced') ? tier : 'trt';
  var cat = _piCat(t);
  _piDraft = { tier: t, compId: (cat[0] && cat[0].id) || '', dose: '', unit: _piDefaultUnit(t),
               date: _thTodayStr(), time: '',
               isSeries: false, count: 4, intervalDays: 3.5, logged: true };
  var ex = document.getElementById('pi-overlay'); if (ex) ex.remove();
  var wrap = document.createElement('div');
  wrap.innerHTML = _piHtml();
  document.body.appendChild(wrap.firstChild);
  _piEnsurePeptides();
}
function _piClose() { var el = document.getElementById('pi-overlay'); if (el) el.remove(); _piDraft = null; }

function _piHtml() {
  var d = _piDraft;
  var tiers = [{id:'trt',label:'TRT'},{id:'peptide',label:'Peptide'},{id:'enhanced',label:'Enhanced'}];
  var tierBtns = tiers.map(function(tt){
    var sel = d.tier === tt.id;
    return '<button onclick="_piSetTier(\''+tt.id+'\')" style="flex:1;background:'+(sel?'var(--accent)':'none')+';color:'+(sel?'#000':'var(--muted2)')+';border:1px solid '+(sel?'var(--accent)':'var(--border)')+';border-radius:8px;padding:9px 4px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">'+tt.label+'</button>';
  }).join('');
  var iSty = 'background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:11px 12px;color:var(--text);font-size:16px;font-family:inherit;outline:none;width:100%;box-sizing:border-box';
  var lSty = 'font-size:10px;font-weight:700;letter-spacing:1px;color:var(--muted);text-transform:uppercase;margin-bottom:6px;display:block';
  var comps = _piCat(d.tier);
  var compOpts = comps.map(function(c){ return '<option value="'+_esc(c.id)+'"'+(c.id===d.compId?' selected':'')+'>'+_esc(c.name)+'</option>'; }).join('');
  var units = ['mg','ml','IU','µg','%'];
  var unitOpts = units.map(function(u){ return '<option'+(u===d.unit?' selected':'')+'>'+u+'</option>'; }).join('');
  var times = [{id:'',label:'—'}].concat(
    (typeof TIME_SLOTS!=='undefined'?TIME_SLOTS:['AM','PM']).map(function(t){
      return {id:t,label:(typeof _slotLabel==='function')?_slotLabel(t):t};
    }));
  var timeBtns = times.map(function(tm){
    var sel = (d.time||'') === tm.id;
    // The tap is recorded AND drawn. Henrik, 2026-11-19: "The AM / Pre-gym / PM buttons
    // are still dead": the draft took the slot and the sheet was never redrawn, so no
    // button ever lit up.
    return '<button onclick="_piSetField(\'time\',\''+tm.id+'\');_piRerender()" style="flex:1;background:'+(sel?'rgba(224,80,80,0.22)':'none')+';color:'+(sel?'#e05050':'var(--muted2)')+';border:1px solid '+(sel?'#e0505066':'var(--border)')+';border-radius:8px;padding:8px 4px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">'+tm.label+'</button>';
  }).join('');
  var h = '<div id="pi-overlay" onclick="if(event.target===this)_piClose()" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.85);display:flex;align-items:flex-end;justify-content:center;overflow-y:auto;-webkit-overflow-scrolling:touch">';
  h += '<div style="background:var(--surface);border-radius:16px 16px 0 0;width:100%;max-width:480px;padding:20px 20px 40px;box-sizing:border-box">';
  h += '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px">' +
       '<div><div style="font-size:11px;color:var(--muted);letter-spacing:1.5px;font-weight:700">ONBOARD A CYCLE</div>' +
       '<div style="font-size:19px;font-weight:800;color:var(--text);margin-top:2px">Log a past injection</div></div>' +
       '<button onclick="_piClose()" style="background:none;border:none;color:var(--muted2);font-size:24px;cursor:pointer;line-height:1;font-family:inherit">×</button></div>';
  h += '<div style="font-size:11px;color:var(--muted2);line-height:1.5;margin-bottom:16px">Add injections you took before you started tracking. They appear in your history and feed the free-T curve in T-Calc and T-History.</div>';
  h += '<label style="'+lSty+'">Type</label><div style="display:flex;gap:6px;margin-bottom:16px">'+tierBtns+'</div>';
  h += '<label style="'+lSty+'">Compound</label><select onchange="_piSetField(\'compId\',this.value);_piMlPreview();_piSiteSync()" style="'+iSty+';margin-bottom:16px">'+compOpts+'</select>';
  h += '<div style="display:grid;grid-template-columns:1.4fr 1fr;gap:10px;margin-bottom:6px">';
  h += '<div><label style="'+lSty+'">Dose</label><input type="text" inputmode="decimal" value="'+_esc(String(d.dose||''))+'" placeholder="0" oninput="_piSetField(\'dose\',this.value);_piMlPreview()" style="'+iSty+'"></div>';
  h += '<div><label style="'+lSty+'">Unit</label><select onchange="_piSetField(\'unit\',this.value);_piMlPreview()" style="'+iSty+'">'+unitOpts+'</select></div>';
  h += '</div>';
  // Live mg conversion for a volume entered against a known vial strength (hidden until
  // ml is the unit and the compound has a concentration). Updated in place as typed.
  var _piPre = _piMlPreview_html(d);
  h += '<div id="pi-ml-mg" style="font-size:12px;color:var(--accent);min-height:16px;margin-bottom:16px;'+(_piPre?'':'display:none')+'">'+_piPre+'</div>';
  // THE DATE BOX STAYS IN ITS OWN COLUMN. Henrik, 2026-11-19, with a screenshot: he could
  // not tap the Time buttons. iOS gives a date input a minimum width of its own, and a
  // grid column sized `1.4fr` grows to fit it, so the box lay over "—" and AM and took
  // their taps. minmax(0,…) lets the column hold its share, and the input gives up its
  // native width and chrome so it fits inside.
  h += '<div style="display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr);gap:10px;margin-bottom:16px">';
  h += '<div style="min-width:0"><label style="'+lSty+'">'+(d.isSeries?'First injection':'Date')+'</label><input type="date" class="pi-date" value="'+_esc(d.date||'')+'" max="'+_thTodayStr()+'" onclick="try{this.showPicker()}catch(e){}" onchange="_piSetField(\'date\',this.value)" style="'+iSty+';cursor:pointer;min-width:0;max-width:100%;-webkit-appearance:none;appearance:none"></div>';
  h += '<div style="min-width:0"><label style="'+lSty+'">Time</label><div style="display:flex;gap:5px">'+timeBtns+'</div></div>';
  h += '</div>';

  // ── Where the needle went, entered with the dose, not as a step later ──────
  // Henrik, 2026-12-09: "the injection site must be entered at the same time, not
  // like a weird step later." For an oil the site is chosen here, from the same
  // body-image picker the Today row uses — one picker, one site model — and saved
  // on the row. The wrap is always in the DOM so switching to a non-oil compound
  // hides it in place (_piSiteSync) without a full redraw.
  h += '<div id="pi-site-wrap">' + _piSiteWrapHtml(d) + '</div>';

  // ── One dose, or the run a mid-cycle user actually has to enter ────────────
  var oneSel = !d.isSeries;
  h += '<label style="'+lSty+'">How many</label><div style="display:flex;gap:6px;margin-bottom:'+(d.isSeries?'12px':'16px')+'">' +
       '<button onclick="_piSetSeries(false)" style="flex:1;background:'+(oneSel?'var(--accent)':'none')+';color:'+(oneSel?'#000':'var(--muted2)')+';border:1px solid '+(oneSel?'var(--accent)':'var(--border)')+';border-radius:8px;padding:9px 4px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">One dose</button>' +
       '<button onclick="_piSetSeries(true)" style="flex:1;background:'+(!oneSel?'var(--accent)':'none')+';color:'+(!oneSel?'#000':'var(--muted2)')+';border:1px solid '+(!oneSel?'var(--accent)':'var(--border)')+';border-radius:8px;padding:9px 4px;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit">A series</button>' +
       '</div>';
  if (d.isSeries) {
    h += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px">';
    h += '<div><label style="'+lSty+'">Injections</label><input type="number" inputmode="numeric" min="1" max="'+_PI_MAX_SERIES+'" value="'+_esc(String(d.count||''))+'" oninput="_piSetField(\'count\',this.value);_piPreview()" style="'+iSty+'"></div>';
    h += '<div><label style="'+lSty+'">Every (days)</label><input type="text" inputmode="decimal" value="'+_esc(String(d.intervalDays||''))+'" oninput="_piSetField(\'intervalDays\',this.value);_piPreview()" style="'+iSty+'"></div>';
    h += '</div>';
    // Say what will be written, before it is written. A run of doses landing in the
    // record is not something to discover afterwards.
    var preview = _piDates(d);
    var future  = preview.filter(function(x){ return x > _thTodayStr(); });
    h += '<div id="pi-preview" style="font-size:11px;color:var(--muted2);line-height:1.55;margin-bottom:16px">' +
         (preview.length
            ? _esc(String(preview.length)) + ' injection' + (preview.length===1?'':'s') + ', ' +
              _esc(preview[0]) + ' → ' + _esc(preview[preview.length-1]) +
              (future.length ? '<br><span style="color:#e0a050">' + _esc(String(future.length)) +
                 ' fall after today and will not be written — this sheet records the past.</span>' : '')
            : 'Set a count and an interval to see the dates.') +
         '</div>';
  }

  // ── Already taken? ────────────────────────────────────────────────────────
  // Default ON: the mid-cycle user entering doses they have already had is the whole
  // reason this sheet exists. Off writes them as past-dated planned rows, which the
  // free-T model excludes by design — worth saying, because "why is my curve flat"
  // has cost days before.
  h += '<label onclick="_piSetField(\'logged\','+(d.logged?'false':'true')+');_piRerender()" style="display:flex;align-items:center;gap:10px;cursor:pointer;margin-bottom:6px">' +
       '<span style="width:22px;height:22px;flex-shrink:0;border-radius:6px;border:1px solid '+(d.logged?'var(--accent)':'var(--border)')+';background:'+(d.logged?'var(--accent)':'none')+';display:flex;align-items:center;justify-content:center">' +
       (d.logged ? '<svg width="12" height="9" viewBox="0 0 10 8" fill="none"><path d="M1 4l2.5 2.5L9 1" stroke="#0a0a0a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>' : '') +
       '</span>' +
       '<span style="font-size:13.5px;color:var(--text);font-weight:600">Already taken — tick them off</span></label>';
  h += '<div style="font-size:11px;color:var(--muted2);line-height:1.55;margin-bottom:18px">' +
       (d.logged
         ? 'Recorded as injected, and counted by the free-T curve.'
         : 'Recorded as planned but not taken. Past-dated doses that are never ticked stay OUT of the free-T curve.') +
       '</div>';

  h += '<div id="pi-err" style="color:#e05050;font-size:12px;min-height:15px;margin-bottom:8px"></div>';
  var nDates = _piDates(d).filter(function(x){ return x <= _thTodayStr(); }).length;
  h += '<button id="pi-save" onclick="savePastInjection()" style="width:100%;background:var(--accent);color:#000;border:none;border-radius:12px;padding:14px;font-size:15px;font-weight:800;cursor:pointer;font-family:inherit">' +
       (d.isSeries && nDates > 1 ? 'Save ' + nDates + ' injections' : 'Save injection') + '</button>';
  h += '</div></div>';
  return h;
}

function _piSetTier(t) {
  if (!_piDraft) return;
  _piDraft.tier = t;
  var cat = _piCat(t);
  _piDraft.compId = (cat[0] && cat[0].id) || '';
  _piDraft.unit = _piDefaultUnit(t);
  _piDraft.site = null;   // a site belongs to an oil; a new tier starts without one
  var ex = document.getElementById('pi-overlay'); if (ex) ex.remove();
  var wrap = document.createElement('div'); wrap.innerHTML = _piHtml(); document.body.appendChild(wrap.firstChild);
}
function _piSetField(k, v) { if (_piDraft) _piDraft[k] = v; }

// A run this long is a typo, not a protocol — and every entry is a real row written
// to the record, so the cap is a guard rather than a preference.
var _PI_MAX_SERIES = 60;

function _piRerender() {
  var ex = document.getElementById('pi-overlay'); if (ex) ex.remove();
  var wrap = document.createElement('div'); wrap.innerHTML = _piHtml();
  document.body.appendChild(wrap.firstChild);
}
// Updates the preview and the button IN PLACE. A full rerender while the user is
// typing a count would tear out the input they are typing into and take the caret
// with it, which reads as the field clearing itself.
function _piPreview() {
  var d = _piDraft; if (!d) return;
  var today = _thTodayStr();
  var dates = _piDates(d);
  var future = dates.filter(function(x){ return x > today; });
  var el = document.getElementById('pi-preview');
  if (el) {
    el.innerHTML = dates.length
      ? _esc(String(dates.length)) + ' injection' + (dates.length===1?'':'s') + ', ' +
        _esc(dates[0]) + ' → ' + _esc(dates[dates.length-1]) +
        (future.length ? '<br><span style="color:#e0a050">' + _esc(String(future.length)) +
           ' fall after today and will not be written — this sheet records the past.</span>' : '')
      : 'Set a count and an interval to see the dates.';
  }
  var btn = document.getElementById('pi-save');
  if (btn) {
    var n = dates.filter(function(x){ return x <= today; }).length;
    btn.textContent = (d.isSeries && n > 1) ? 'Save ' + n + ' injections' : 'Save injection';
  }
}
function _piSetSeries(on) {
  if (!_piDraft) return;
  _piDraft.isSeries = !!on;
  _piRerender();
}

// `logged` is passed in rather than hardcoded true: the sheet can now record a past
// dose the user did NOT take, and a cache row that claims otherwise would show it
// ticked on Today while the record says it is not.
function _piToCacheRow(e, logged) {
  return { id: e.id, cycle_id: e.cycle_id, date: e.date, compound_id: e.compound_id,
           compound_name: e.compound_name, tier: e.tier, dose: e.dose, unit: e.unit,
           dot: e.dot || '#888', time_of_day: e.time_of_day || null, active: true,
           site: (e.site === undefined ? null : e.site),
           logged: (logged === undefined) ? !!e.logged : !!logged, source: 'manual',
           logged_at: e.logged_at || null };
}

async function savePastInjection() {
  var d = _piDraft; if (!d) return;
  var err = document.getElementById('pi-err');
  var today = _thTodayStr();
  if (!d.compId) { if (err) err.textContent = 'Pick a compound.'; return; }
  if (!(parseDec(d.dose) > 0)) { if (err) err.textContent = 'Enter a dose greater than 0.'; return; }
  if (!d.date || d.date > today) { if (err) err.textContent = 'Pick a date in the past (or today).'; return; }
  if (d.isSeries) {
    var n = parseInt(d.count, 10) || 0;
    if (!(n > 0)) { if (err) err.textContent = 'How many injections?'; return; }
    if (n > _PI_MAX_SERIES) { if (err) err.textContent = 'That is more than ' + _PI_MAX_SERIES + ' injections — check the count.'; return; }
    if (!(parseDec(d.intervalDays) > 0)) { if (err) err.textContent = 'How many days between injections?'; return; }
  }

  // THIS SHEET RECORDS THE PAST. A run whose later dates have not happened yet is not
  // a plan — planning is Plan ▸ Compounds — so those dates are dropped rather than
  // written, and the user is told how many, before anything is sent.
  var dates = _piDates(d).filter(function(x){ return x <= today; });
  if (!dates.length) { if (err) err.textContent = 'None of those dates are in the past.'; return; }

  var cat = _piCatEntry(d.tier, d.compId);
  var name = cat ? cat.name : d.compId;
  var dot  = (cat && cat.dot) ? cat.dot : (d.tier === 'trt' ? '#e05050' : '#888');
  var meta = (typeof _injPkMeta === 'function') ? _injPkMeta(d.tier, d.compId) : { ester: null, half_life_days: null };
  var tier = d.tier, compId = d.compId;
  // A volume on an oil with a known strength is converted to mg here; the record, the
  // row and the free-T curve are all in mg. Anything else is stored exactly as entered.
  var _stored = _piStoredDose(d);
  // The site is written only for a compound that has one (an oil); a peptide or tablet
  // leaves it null, the same rule _injSiteApplies enforces on the Today row.
  var _site = _piSiteApplies(d) ? (d.site || null) : null;
  var logged = !!d.logged;
  // A run entered together is one run. The id lets a restore rebuild it as a group
  // rather than as N identical unrelated rows — the 2026-08-07 lesson, kept.
  var seriesId = (dates.length > 1)
    ? 'past-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7)
    : null;
  if (err) err.textContent = '';

  var btn = document.getElementById('pi-save');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }

  var written = [], failed = 0;
  for (var i = 0; i < dates.length; i++) {
    var body = { cycle_id: 'manual', date: dates[i], compound_id: compId, compound_name: name,
                 tier: tier, dose: _stored.dose, unit: _stored.unit,
                 dot: dot, time_of_day: (d.time || null), active: true, logged: logged,
                 site: _site, source: 'manual', series_id: seriesId,
                 // WHEN it was taken, like a tick on Today writes: a dose dated today is
                 // stamped now, a past one on its own day at its slot's hour (midday with
                 // no slot). Editable from its row on Today. Nothing for a dose not taken.
                 logged_at: (logged && typeof _injStampFor === 'function')
                   ? _injStampFor({ date: dates[i], time_of_day: (d.time || null) }) : null,
                 ester: meta.ester, half_life_days: meta.half_life_days, route: null };
    // Through inj-writer, like every other injection write.
    var r = await injWriteOne(body, 'pastInjection');
    if (!r || !r.ok) { failed++; continue; }
    try {
      var res = await r.json();
      if (res && res.entry) written.push(res.entry); else failed++;
    } catch (e) { failed++; }
  }

  if (btn) { btn.disabled = false; }
  if (!written.length) {
    if (btn) btn.textContent = 'Save injection';
    if (err) err.textContent = 'Could not save — try again.';
    return;
  }

  // Cache the new rows for the Today view (recent window only).
  if (typeof _injectionsCache !== 'undefined') {
    written.forEach(function(e){
      (_injectionsCache[e.date] = _injectionsCache[e.date] || []).push(_piToCacheRow(e, logged));
    });
  }
  // The Timeline holds its own, much wider fetch of /injections and has no idea
  // these rows exist. Patching a flag is not enough here — the row SET changed —
  // so drop its span and let it refetch.
  if (typeof _tlInvalidateInjections === 'function') _tlInvalidateInjections();
  // Mirror testosterone into the T-Calc manual log so it surfaces on the plasma curve —
  // but only what was actually TAKEN. An unticked past dose is deliberately outside the
  // free-T model, and mirroring it here would put it back in through the side door.
  if (tier === 'trt' && logged && typeof _tcp !== 'undefined' && _tcp) {
    _tcp.manualLog = _tcp.manualLog || [];
    written.forEach(function(e){ _tcp.manualLog.push({ compId: compId, doseMg: parseDec(_stored.dose), date: e.date }); });
    _tcp.manualLog.sort(function(a,b){ return (a.date||'') < (b.date||'') ? -1 : (a.date||'') > (b.date||'') ? 1 : 0; });
    if (typeof _tcSaveProfile === 'function') _tcSaveProfile();
  }

  if (failed) {
    // Partial success is reported, never rounded up to "saved". The user has to know
    // the record holds fewer doses than they asked for.
    if (btn) btn.textContent = 'Save injection';
    if (err) err.textContent = 'Saved ' + written.length + ' of ' + dates.length +
                               ' — ' + failed + ' could not be written. Try the rest again.';
    if (typeof buildToday === 'function') buildToday();
    if (typeof buildWeekStrip === 'function') buildWeekStrip();
    return;
  }

  _piClose();
  if (typeof buildToday === 'function') buildToday();
  if (typeof buildWeekStrip === 'function') buildWeekStrip();
  if (typeof buildSchedule === 'function') buildSchedule();
  // Do NOT auto-write history here. Logging a past injection changes the underlying
  // data, but stored history only updates when the user explicitly asks. Refresh the
  // view so the new ticks show; the stored curve stays as the user last saved it.
  if (typeof _tcFetchHistory === 'function') { try { await _tcFetchHistory(true); } catch (e) {} }
  if (_currentTab === 'thist') buildTHist();
}
