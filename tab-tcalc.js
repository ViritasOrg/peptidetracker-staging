// tab-tcalc.js — Smart T-Calc: goal-based PK optimizer

// ── Profile state (persisted to backend + localStorage cache) ─────────────────

var _tcp = {
  totalT:              '',
  shbg:                '',
  birthYear:           '',
  measuredFT:          '',
  currentDoseMgWk:     '',
  targetFT:            '',
  inventory:           [],  // [{compId, totalMg, costTotal}, ...]
  cycleType:           'trt',
  cycleDays:           168,
  preferredFreqDays:   'auto',
  overrideDoseMgWk:    '',
  overrideIntervalDays: '',
  planCompId:          '',  // kept for backward-compat with saved profiles; ignored
  backboneStartDay:    0,   // days into cycle before first backbone injection (default 0)
  manualLog:           [],  // [{compId, doseMg, date}, ...] — manual injection history
  // plannerMode and simplePlan are RETAINED FIELDS, not live ones. T-Calc stopped
  // planning in Phase 6 — the protocol is the only place a schedule is built — but a
  // stored profile still carries whatever the planner last wrote, and dropping the keys
  // would rewrite the user's saved profile as a side effect of a UI change. Nothing
  // reads them; they age out with the next profile write.
  plannerMode:         '',
  simplePlan:          {compId:'', doseMg:'', cadenceDays:0, startDate:''},
  targetStackId:       ''   // stack this T-Calc testosterone is assigned to ('' = unassigned/global)
};

var _tcpSessionLoaded = false;
var _tcCurrentPlan    = null;
var _tcExtraCatalog   = [];   // extra compounds fetched from /trt-catalog at runtime
var _tcAgeMissing     = false; // true when user-settings returned but no user_age found
var _tcBwOpen         = false; // whether the bloodwork panel is expanded
var _tcBwEntries      = null; // null = not loaded; [] = loaded & empty; [...] = loaded
var _tcBwLoading      = false;
var _tcSsPeakPmol     = null;  // steady-state peak in pmol/L, read from the values this
                               // chart just PLOTTED. Never recomputed — T-Calc owns the
                               // model (doc 13, SETTLED) and this must never disagree
                               // with the curve the user is looking at.
var _tcDrawnFT        = null;  // {firstMs,unit,values:[per-day free-T]} cached from the last
                              // CALIBRATED plasma draw — the only source T-History capture may use
var _tcEditSeriesId = null;   // seriesId currently open in the Edit Series sheet
// ⚠️ ONE LIST. Shortest → longest, which is the order the strip renders in.
// The button strip and the click handler used to hardcode this separately and
// had drifted: the strip offered 5 levels, the handler styled 4, so clicking
// 3MO cleared the other four and never lit itself — the strip ended up with
// nothing selected and the level looked broken. Add a level here, once.
var TC_ZOOM_LEVELS = ['today','week','month','3mo','whole'];
var _tcChartZoom   = 'whole'; // active zoom level: 'today' | 'week' | 'month' | '3mo' | 'whole'
var _tcChartPanOffset = 0;   // horizontal pan in days (float, only used in zoomed modes)
var _tcGhStack = [];          // [{pepId, startDateStr, interactions, dailyDose}] — SHBG suppressors from active stacks (dailyDose in the compound's doseResponse unit)
var _tcSysInter = null;       // compounds map from /systemic-interactions
var _tcFtBaseline = null;      // age→free-T population baseline (pmol/L) from /systemic-interactions
var _tcShbgBaseline = null;    // age→SHBG population baseline (nmol/L) from /systemic-interactions
var _tcDoseResponse = null;    // measured TE dose→nadir total T, from /systemic-interactions
var _tcShbgBodyFat = null;     // body-fat→SHBG adjustment params from /systemic-interactions
var _tcE2Model = null;         // estradiol model (MM conversion + AI figure) from /systemic-interactions
// Frontend fallback for the BF→SHBG adjustment so the personalisation still runs
// offline; the backend value overrides this when reachable. Adiposity lowers SHBG.
var _TC_SHBG_BF_FALLBACK = {ref_pct:{male:18,female:27},per_pct_k:{male:0.020,female:0.016},min_factor:0.60,max_factor:1.50};
var _tcActiveStacks = null;   // raw response from /protocol/stacks

// Testosterone → SHBG dose-response model. Exogenous androgens suppress hepatic
// SHBG dose-dependently (SHBG ∝ T^(−β)); this is the dominant driver of free-T
// drift away from a single bloodwork calibration. β is fitted PER USER from their
// own blood tests at runtime (see _tcFitBeta) — the values below are only the
// POPULATION FALLBACK used until a user has ≥2 SHBG labs at different T levels.
// Not tailored to any individual.
var TCALC_TSHBG_BETA    = 0.25;
var TCALC_TSHBG_BETA_LO = 0.15;
var TCALC_TSHBG_BETA_HI = 0.40;
var TCALC_TSHBG_LAG_DAYS = 25;   // SHBG responds over weeks — lag the T level by this τ

// Fit the user's personal SHBG→T dose-response exponent β from their own bloodwork.
// Model: SHBG ∝ totalT^(−β)  ⇒  ln(SHBG) = a − β·ln(totalT). β is the negated slope of a
// least-squares line through the user's (total T, SHBG) blood-test points. The band comes
// from the fit's own scatter (standard error), so it tightens as more labs are logged.
// Returns null when there isn't enough spread/data — the caller then uses the population
// fallback above. This keeps calibration inside the app and adapts to ANY user; nothing
// is hardcoded to a specific person.
function _tcFitBeta(entries) {
  if (!entries || !entries.length) return null;
  var pts = [];
  entries.forEach(function(e) {
    var tt = parseDec(e && e.total_t), sh = parseDec(e && e.shbg);
    if (tt > 0 && sh > 0) pts.push({ x: Math.log(tt), y: Math.log(sh) });
  });
  if (pts.length < 2) return null;
  var xs = pts.map(function(p){ return p.x; });
  if (Math.max.apply(null, xs) - Math.min.apply(null, xs) < 0.05) return null; // T levels too similar
  var n = pts.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
  pts.forEach(function(p){ sx += p.x; sy += p.y; sxx += p.x * p.x; sxy += p.x * p.y; });
  var denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-9) return null;
  var slope = (n * sxy - sx * sy) / denom;
  var beta = Math.max(0.05, Math.min(0.60, -slope));   // clamp to a physiological range
  var half;
  if (n >= 3) {
    var intercept = (sy - slope * sx) / n, ssr = 0;
    pts.forEach(function(p){ var pred = intercept + slope * p.x; ssr += (p.y - pred) * (p.y - pred); });
    var seSlope = Math.sqrt((ssr / (n - 2)) / (sxx - sx * sx / n));
    half = Math.max(0.04, Math.min(0.25, seSlope));    // ~1 SE band, clamped
  } else {
    half = 0.10;                                        // two points: no scatter estimate yet
  }
  return { beta: beta, lo: Math.max(0.02, beta - half), hi: Math.min(0.70, beta + half), n: n };
}

// ── Blood test catalogue ───────────────────────────────────────────────────────

// ── Frequency options ─────────────────────────────────────────────────────────

var _TC_FREQ_OPTS = [
  {label:'Daily',           days:1},
  {label:'EOD',             days:2},
  {label:'3×/week',         days:7/3},
  {label:'2×/week (E3.5D)',days:3.5},
  {label:'Weekly',          days:7},
  {label:'Every 10 days',   days:10},
  {label:'Every 2 weeks',   days:14},
  {label:'Every 3 weeks',   days:21},
  {label:'Every 6 weeks',   days:42},
  {label:'Every 8 weeks',   days:56},
  {label:'Every 10 weeks',  days:70},
  {label:'Every 12 weeks',  days:84}
];

// Injection cadence is entered as a number (1–20) plus a unit, so any interval is
// reachable — every 3 days, every 5 weeks — rather than only the presets above.
// A month is taken as 30 days: the schedule is generated by stepping a fixed
// interval, not by walking calendar months.
var _TC_CADENCE_UNITS = {day:1, week:7, month:30};
var _TC_CADENCE_ORDER = ['day','week','month'];
var _TC_CADENCE_MAX_N = 20;

function _tcCadenceToDays(n, unit){
  var f = _TC_CADENCE_UNITS[unit];
  n = parseInt(n, 10);
  if (!f || !(n > 0)) return 0;
  return n * f;
}
// Best number+unit representation of a day count, for showing a plan that was saved
// before this control existed. Exact multiples win (28 d → 4 weeks, 90 d → 3 months);
// anything else falls back to days.
function _tcCadenceFromDays(days){
  days = parseDec(days) || 0;
  if (!(days > 0)) return {n:0, unit:'week'};
  for (var i = _TC_CADENCE_ORDER.length - 1; i >= 0; i--){
    var u = _TC_CADENCE_ORDER[i], f = _TC_CADENCE_UNITS[u];
    var n = days / f;
    if (Math.abs(n - Math.round(n)) < 1e-9 && Math.round(n) >= 1 && Math.round(n) <= _TC_CADENCE_MAX_N)
      return {n:Math.round(n), unit:u};
  }
  return {n:Math.max(1, Math.min(_TC_CADENCE_MAX_N, Math.round(days))), unit:'day'};
}
function _tcCadenceUnitLabel(unit, n){
  var base = _TC_CADENCE_UNITS[unit] ? unit : 'day';
  return parseInt(n, 10) === 1 ? base : base + 's';
}

var _TC_CYCLE_OPTS = [
  {label:'8 weeks',   days:56},
  {label:'12 weeks',  days:84},
  {label:'16 weeks',  days:112},
  {label:'20 weeks',  days:140},
  {label:'24 weeks',  days:168},
  {label:'6 months',  days:182},
  {label:'9 months',  days:273},
  {label:'12 months', days:365}
];

// ── Backend sync ──────────────────────────────────────────────────────────────

function _tcLoadProfile() {
  var cached = getData('tc-profile');
  if (cached) {
    try { Object.assign(_tcp, JSON.parse(cached)); } catch(e) {}
  }
  // ONE CATALOGUE, INCLUDING THE PK FIGURES. /compounds/catalog carries each compound's
  // trt-catalog entry verbatim under `pk` — same objects, same provenance fields — so
  // the model can read the merged list instead of fetching the PK list separately.
  // /trt-catalog stays as the fallback: it is public, unauthenticated reference data, and
  // it is what an older backend serves.
  //
  // WHAT MUST NOT CHANGE: these numbers are the model. They set the half-life, the
  // uncertainty band, tmax, bioavailability and the ester fraction that the plasma curve
  // integrates. This change was verified by fingerprinting the curve for every ester in
  // the catalogue — PK inputs, raw plasma peak, and the calibrated free-T series — before
  // and after; the outputs are identical to six decimal places.
  _tcLoadPkCatalog();
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) return;
  fetch(AGENT_URL + '/tcalc-profile', {headers: h})
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d) {
      if (!d || Object.keys(d).length === 0) return;
      Object.assign(_tcp, d);
      setData('tc-profile', JSON.stringify(_tcp));
      buildTCalc();
    })
    .catch(function(){});
  // Derive birth year from onboarding age in /user-settings
  fetch(AGENT_URL + '/user-settings', {headers: h})
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(s) {
      var age = s && parseInt(s['user_age']);
      if (age && age > 0) {
        _tcp.birthYear = new Date().getFullYear() - age;
        _tcAgeMissing = false;
      } else {
        _tcAgeMissing = true;
      }
      buildTCalc();
    })
    .catch(function(){ _tcAgeMissing = true; buildTCalc(); });
  // GH→SHBG interaction parameters (public endpoint, no auth)
  fetch(AGENT_URL + '/systemic-interactions')
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d) {
      if (!d || !d.compounds) return;
      _tcSysInter = d.compounds;
      if (d.ftBaseline) _tcFtBaseline = d.ftBaseline;
      if (d.shbgBaseline) _tcShbgBaseline = d.shbgBaseline;
      if (d.shbgBodyFat) _tcShbgBodyFat = d.shbgBodyFat;
      // Measured dose-response anchors, so a surface showing a dose can state
      // how far the model sits from trial data. Served, never hardcoded — two
      // apps quoting different figures for one study is the exact thing the
      // one-number-one-source rule exists to stop.
      if (d.testosteroneDoseResponse) _tcDoseResponse = d.testosteroneDoseResponse;
      if (d.estradiolModel) _tcE2Model = d.estradiolModel;
      _tcComputeGhStack();
      buildTCalc();
    })
    .catch(function(){});
  // Active peptide stacks — find GH compounds for SHBG model
  fetch(AGENT_URL + '/protocol/stacks', {headers: h})
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d) {
      if (!d) return;
      _tcActiveStacks = d;
      _tcComputeGhStack();
      buildTCalc();
    })
    .catch(function(){});
}

function _tcSaveProfile() {
  setData('tc-profile', JSON.stringify(_tcp));
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  if (!h) return;
  fetch(AGENT_URL + '/tcalc-profile', {
    method: 'POST',
    headers: Object.assign({'Content-Type':'application/json'}, h),
    body: JSON.stringify(_tcp)
  }).catch(function(){});
  // NOTE: saving the profile/log does NOT touch stored T-History. History is written
  // only by an explicit user action (tcUpdateSavedHistory, the "Update saved history"
  // button) so it never changes on its own. See the HISTORY VIEWS rule in CLAUDE.md.
}

// Saturating Emax dose-response for SHBG suppression: effMaxSupp(dose) = emax·dose/(dose+ed50).
// ed50/emax are calibrated backend-side so effMaxSupp(typicalDose) == the legacy fixed
// maxSuppression, so a user dosed at the reference sees no change; only off-reference doses scale.
function _tcEffMaxSupp(dr, dose) {
  if (!dr || !(dose > 0) || !(dr.ed50 > 0) || !(dr.emax > 0)) return null;
  return dr.emax * dose / (dose + dr.ed50);
}

// Convert an amount between dosing units (mass only; IU is not mass-convertible).
// Units may carry a "/period" suffix (e.g. "mg/week") which is ignored here.
function _tcConvDose(amt, fromU, toU) {
  fromU = String(fromU || '').toLowerCase().split('/')[0].trim();
  toU   = String(toU   || '').toLowerCase().split('/')[0].trim();
  if (fromU === 'µg') fromU = 'mcg';
  if (toU   === 'µg') toU   = 'mcg';
  if (!(amt > 0) || !fromU || !toU) return null;
  if (fromU === toU) return amt;
  if (fromU === 'iu' || toU === 'iu') return null;   // IU ↔ mass is compound-specific — refuse
  var toMg = { mg: 1, mcg: 0.001, g: 1000 };
  if (toMg[fromU] == null || toMg[toU] == null) return null;
  return amt * toMg[fromU] / toMg[toU];
}

// Average daily dose for an SHBG suppressor, expressed in its backend doseResponse unit.
// Chronic SHBG suppression tracks average exposure, so sub-daily schedules are averaged
// over the week (days-per-week / 7). Returns null when the dose can't be resolved or
// converted — the caller then falls back to the fixed maxSuppression.
function _tcSuppDailyDose(inter, kind, obj) {
  var dr = inter && inter.shbg && inter.shbg.doseResponse;
  if (!dr || !dr.unit || !obj) return null;
  var nativeDaily = 0, nativeUnit = '';
  if (kind === 'peptide') {
    var times = obj.times || ['AM'];
    var _slots = (typeof TIME_SLOTS!=='undefined') ? TIME_SLOTS : ['AM','PM'];
    var per = _slots.reduce(function(sum, t){
      if (times.indexOf(t) < 0) return sum;
      return sum + (parseDec(obj['dose_' + t.toLowerCase()]) || 0);
    }, 0);
    var dpw = (obj.days || [0, 1, 2, 3, 4, 5, 6]).length;
    nativeDaily = per * dpw / 7;
    nativeUnit = obj.unit_am || obj.unit_pm || 'µg';
  } else if (kind === 'compound') {
    var raw = parseDec(obj.dose) || 0;
    var parts = String(obj.unit || 'mg/week').split('/');
    var period = (parts[1] || 'week').toLowerCase();
    var factor = (period === 'day') ? 1 : (period === 'eod' || period === '2day') ? 0.5 : 1 / 7;
    nativeDaily = raw * factor;
    nativeUnit = parts[0] || 'mg';
  } else if (kind === 'supp') {
    // × how many a day: the stored dose is one capsule's strength (_suppDoseMult, 2026-11-05)
    var rawS = (parseDec(obj.dose) || 0) * ((typeof _suppDoseMult === 'function') ? _suppDoseMult(obj) : 1);
    var m = String(obj.dose || '').match(/(mcg|µg|mg|iu|g)/i);
    nativeUnit = m ? m[1] : 'mg';
    var f = (obj.freq === 'weekly') ? 1 / 7 : (obj.freq === 'eod') ? 0.5 : 1;
    nativeDaily = rawS * f;
  }
  return _tcConvDose(nativeDaily, nativeUnit, dr.unit);
}

function _tcComputeGhStack() {
  if (!_tcSysInter) return;
  _tcGhStack = [];
  if (_tcActiveStacks) {
  var idxs = _tcActiveStacks.active_indices ||
    (_tcActiveStacks.active_index != null ? [_tcActiveStacks.active_index] : []);
  idxs.forEach(function(idx) {
    var stack = (_tcActiveStacks.stacks || [])[idx];
    if (!stack) return;
    var cycleStart = stack.cycle_start || '';
    // Peptides — each entry has its own start_date
    (stack.peptides || []).forEach(function(pep) {
      var pepId = pep.id;
      if (!pepId || !_tcSysInter[pepId]) return;
      var inter = _tcSysInter[pepId];
      if (!inter.shbg || inter.shbg.direction !== 'suppress') return;
      _tcGhStack.push({pepId: pepId, startDateStr: pep.start_date || cycleStart, interactions: inter, dailyDose: _tcSuppDailyDose(inter, 'peptide', pep)});
    });
    // Enhanced compounds — no per-compound start_date, fall back to cycle_start
    if (stack.enhanced && stack.enhanced.compounds) {
      (stack.enhanced.compounds || []).forEach(function(c) {
        var cId = c.id;
        if (!cId || !_tcSysInter[cId]) return;
        var inter = _tcSysInter[cId];
        if (!inter.shbg || inter.shbg.direction !== 'suppress') return;
        _tcGhStack.push({pepId: cId, startDateStr: c.start_date || cycleStart, interactions: inter, dailyDose: _tcSuppDailyDose(inter, 'compound', c)});
      });
    }
    // TRT compounds — same fallback
    if (stack.trt && stack.trt.compounds) {
      (stack.trt.compounds || []).forEach(function(c) {
        var cId = c.id;
        if (!cId || !_tcSysInter[cId]) return;
        var inter = _tcSysInter[cId];
        if (!inter.shbg || inter.shbg.direction !== 'suppress') return;
        _tcGhStack.push({pepId: cId, startDateStr: c.start_date || cycleStart, interactions: inter, dailyDose: _tcSuppDailyDose(inter, 'compound', c)});
      });
    }
  });
  }
  // Over-the-counter supplements that affect SHBG (e.g. Boron). Uses the same
  // systemic-interaction model as compounds. The SHBG-model start date is the day the
  // supplement was FIRST CHECKED in the today view (from the supplement log), so it
  // counts from when you actually started taking it — falling back to any explicit
  // start_date. No manual start date needed for a supplement to move the free-T curve.
  var _supps = (typeof _supplements !== 'undefined' && _supplements) ? _supplements : [];
  _supps.forEach(function(s) {
    if (!s || !s.supp_id) return;
    var inter = _tcSysInter[s.supp_id];
    if (!inter || !inter.shbg || inter.shbg.direction !== 'suppress') return;
    var _start = _tcSuppFirstTaken(s.supp_id) || s.start_date || '';
    _tcGhStack.push({pepId: 'supp_' + s.supp_id, startDateStr: _start, interactions: inter, dailyDose: _tcSuppDailyDose(inter, 'supp', s)});
  });
}

// Earliest date a supplement was checked ("taken") in the today view, read from the
// supplement log (_suppLog keys are "suppId|YYYY-MM-DD|slot"). '' if never taken.
function _tcSuppFirstTaken(suppId) {
  if (typeof _suppLog === 'undefined' || !_suppLog) return '';
  var best = '';
  Object.keys(_suppLog).forEach(function(k) {
    if (!_suppLog[k]) return;
    var p = k.split('|');
    if (p[0] !== suppId || !p[1]) return;
    if (!best || p[1] < best) best = p[1];
  });
  return best;
}

// ── Compound helpers ──────────────────────────────────────────────────────────

// Every ester the planners can pick from: the frontend's TRT_CAT plus whatever the
// backend catalogue serves, de-duped. The backend is the source of truth for the PK of
// esters present in both, so an id that appears in both must still be listed once.
// HCG is deliberately excluded — this list feeds testosterone planning only.
function _tcAllCompIds() {
  var ids = [];
  ((typeof TRT_CAT !== 'undefined') ? TRT_CAT.map(function(c){ return c.id; }) : [])
    .concat(_tcExtraCatalog.map(function(c){ return c.id; }))
    .forEach(function(id){ if (id && ids.indexOf(id) === -1) ids.push(id); });
  return ids;
}

// Populate the PK catalogue the model integrates. Prefers the merged catalogue's `pk`
// entries; falls back to /trt-catalog. Either way _tcExtraCatalog ends up holding the
// same trt_catalog rows, which is why the curve cannot move.
function _tcPkRowsFromMerged(payload){
  var list = (payload && (Array.isArray(payload) ? payload : payload.compounds)) || [];
  var rows = [];
  list.forEach(function(c){ if (c && c.pk && c.pk.id) rows.push(c.pk); });
  return rows;
}

function _tcApplyPkCatalog(rows){
  if (!Array.isArray(rows) || !rows.length) return false;
  _tcExtraCatalog = rows;
  if (typeof buildTCalc === 'function') buildTCalc();
  // If the inventory overlay was opened before this resolved, refresh it
  if (document.getElementById('tc-inv-overlay')) _tcOpenInventory();
  return true;
}

function _tcLoadPkCatalog(){
  var h = (typeof authHeaders === 'function') ? authHeaders() : null;
  fetch(AGENT_URL + '/compounds/catalog', h ? {headers: h} : undefined)
    .then(function(r){ return r.ok ? r.json() : null; })
    .then(function(d){
      if (_tcApplyPkCatalog(_tcPkRowsFromMerged(d))) return;
      throw new Error('no pk rows in merged catalogue');
    })
    .catch(function(){
      // Unauthenticated public reference data — the model must still have its numbers
      // even if the merged endpoint is unavailable or the session is not yet valid.
      fetch(AGENT_URL + '/trt-catalog')
        .then(function(r){ return r.ok ? r.json() : []; })
        .then(function(d){ _tcApplyPkCatalog(Array.isArray(d) ? d : []); })
        .catch(function(){});
    });
}

function _tcCompInfo(compId) {
  if (compId === 'hcg') {
    return {id:'hcg', name:'HCG', dot:'#44cc88', halfLifeDays:2.5, halfLifeStr:'~60 hours'};
  }
  // Extra catalog entries (fetched from backend) take priority over hardcoded fallbacks
  var extra = _tcExtraCatalog.find(function(x){ return x.id === compId; });
  if (extra) {
    return {
      id:              compId,
      name:            extra.name,
      dot:             extra.dot,
      halfLifeDays:    extra.halfLifeDays || 1,
      // Depot esters have a genuinely wide half-life range — the backend serves low/high
      // where the literature spread is material (see the backend's
      // docs/enhanced-bodybuilding/11-testosterone-undecanoate-pk.md). Absent an explicit
      // range, low == high == central and no band is drawn.
      halfLifeDaysLow:  extra.halfLifeDaysLow  || extra.halfLifeDays || 1,
      halfLifeDaysHigh: extra.halfLifeDaysHigh || extra.halfLifeDays || 1,
      halfLifeNote:    extra.halfLifeNote || '',
      halfLifeStr:     extra.halfLife || '',
      bioavailability: extra.bioavailability || 1,
      maxDailyDoseMg:  extra.maxDailyDoseMg || null,
      usageNote:       extra.usageNote || '',
      // Documented time-to-peak, where the compound's label/SmPC states one. Drives the
      // absorption constant via _tcKa — see that function. Absent for compounds whose
      // labels state no tmax (cypionate, propionate, gel), which keep the bucket default.
      tmaxDays:        extra.tmaxDays || 0,
      // Mass of testosterone per mass of ester = MW(testosterone) / MW(ester).
      // Backend-served where present; the fallback below is the molecular-weight ratio,
      // a physical constant rather than compound data.
      testosteroneFraction: extra.testosteroneFraction || _TC_T_FRACTION[compId] || 1
    };
  }
  var cat   = (typeof TRT_CAT   !== 'undefined') ? TRT_CAT.find(function(x){ return x.id === compId; })   : null;
  var guide = (typeof TRT_GUIDE !== 'undefined') ? TRT_GUIDE[compId] : null;
  var hl    = guide ? (_parseHalfLifeDays(guide.halfLife) || 7) : 7;
  return {
    id:           compId,
    name:         cat   ? cat.name  : compId,
    dot:          cat   ? cat.dot   : '#e8a020',
    halfLifeDays: hl,
    halfLifeDaysLow:  hl,
    halfLifeDaysHigh: hl,
    halfLifeNote: '',
    halfLifeStr:  guide ? guide.halfLife : '',
    // The offline path must carry the ester correction too. Without this the whole
    // fraction is silently 1 whenever the /trt-catalog fetch fails — the model would
    // quietly go back to treating a 100 mg undecanoate dose as 100 mg of testosterone
    // (it is 63.1 mg), which is the exact error the field exists to fix.
    testosteroneFraction: _TC_T_FRACTION[compId] || 1
  };
}

// Testosterone mass fraction of each ester = MW(testosterone, 288.4) / MW(ester).
// Physical constants (molecular weights), not compound data — the same class as the
// Vermeulen binding constants below. Backend-served via /trt-catalog; this is the
// offline fallback. Every weight is from PubChem, recorded in the backend's
// docs/enhanced-bodybuilding/sources/pubchem-*.txt:
//   propionate C22H32O3 344.5 | enanthate C26H40O3 400.6
//   cypionate  C27H40O3 412.6 | undecanoate C30H48O3 456.7
// Sustanon 250 is a blend: 30 mg propionate + 60 phenylpropionate + 60 isocaproate +
// 100 decanoate (SmPC composition), whose testosterone masses sum to 176.2 mg of the
// 250 mg label dose -> 0.7046.
// ── TESTOSTERONE IS TESTOSTERONE, WHATEVER TIER IT IS FILED UNDER ────────────
// The same drug carries two ids depending on where it was configured: the TRT tier
// uses the /trt-catalog ids (nebido, enanthate, …) and the Enhanced tier uses the
// enhanced-catalogue ids (test_u, test_e, …). The free-T model only ever accepted
// tier === 'trt', so a user whose testosterone lives in an Enhanced protocol had
// EVERY dose discarded — past and planned.
//
// Found 2026-08-14 by reading the record rather than the UI. One account's prod data:
// 4 logged enhanced doses (8/10/12/14 Aug, 100 mg each) missing from the curve, which
// is what produced the reported plateau, and 26 scheduled enhanced doses against 0 trt
// ones, so the entire forward projection decayed to baseline as if the protocol had
// stopped.
var _TC_TESTO_ALIAS = {
  test_u: 'nebido', test_e: 'enanthate', test_c: 'cypionate',
  test_p: 'propionate', sustanon: 'sustanon'
};
// The canonical id for PK lookup and for de-duplication. Returning the same id for
// both spellings is what stops one injection recorded under both tiers on the same day
// counting twice — the curve de-duplicates on (compId|date), so the key must not depend
// on which tier the row came from.
function _tcCanonCompId(compId){
  var c = String(compId || '');
  return Object.prototype.hasOwnProperty.call(_TC_TESTO_ALIAS, c) ? _TC_TESTO_ALIAS[c] : c;
}
// Does this row describe injected testosterone the free-T model should account for?
// tier 'trt' always; tier 'enhanced' only for a known testosterone ester. Everything
// else in an Enhanced stack (nandrolone, GH, orals) is deliberately NOT testosterone
// and must not be fed to a testosterone PK model.
function _tcIsTestoRow(tier, compId){
  if (tier === 'trt') return true;
  if (tier !== 'enhanced') return false;
  return Object.prototype.hasOwnProperty.call(_TC_TESTO_ALIAS, String(compId || ''));
}

var _TC_T_FRACTION = {
  propionate:  0.8372,
  enanthate:   0.7199,
  testoviron:  0.7199,
  cypionate:   0.6990,
  nebido:      0.6315,
  sustanon:    0.7046,
  topical:     1.0
};

// ─────────────────────────────────────────────────────────────────────────────
// FREE-T MODEL — ABSOLUTE, NOT SCALE-FITTED. Read this before changing it.
//
// The curve is computed from physiology and calibrated by SOLVING for the user's
// own baseline. It is never scaled to make a single lab value land on the line.
//
//   total[t]  = testosterone APPEARANCE RATE, mg/day  (ke * PkConc, integrates to
//               the injected mass) + endogenous production P
//   TT(t)     = TT_base * total[t] / P
//   FT(t)     = Vermeulen(TT(t), SHBG(t))
//
// Testosterone's own elimination half-life is ~1 h, far faster than any depot's
// release, so serum level tracks appearance rate and the SAME clearance applies to
// endogenous and injected testosterone. That is what makes the ratio total/P the
// whole story, and why no scale factor is needed.
//
// WHY THE OLD ARCHITECTURE FAILED (do not reintroduce it). It picked calFT so the
// curve passed through one measured free T, and it invented an "endogenous baseline"
// from the drug curve itself (the peak/trough mean, or total[today]). That slab set
// the entire multiplier while meaning nothing physically, so the same protocol with
// the same labs returned 435-15789 pmol/L depending only on how far into it you were.
// Prod projected 8457 pmol/L for a protocol whose true plateau is ~1565, and its curve
// missed the user's own measured baseline by 3x. Both directions, one cause.
//
// calFT_arr[t] is now just FT(t)/total[t] — the conversion from appearance rate to
// free T at time t — kept so existing callers still render total[t]*calFT_arr[t].
// It is NOT a fitted constant. Do not "restore" a calibration factor.
// ─────────────────────────────────────────────────────────────────────────────

// HPTA suppression: your own production is NOT a constant once you inject.
// Exogenous androgen suppresses LH/FSH, so testicular output falls toward zero — at
// supraphysiological doses it is essentially fully shut down. Adding a fixed P at every
// timepoint therefore overstates the plateau: for a 100 mg TU q2d protocol the modelled
// steady state ran (rate+P)/P instead of (rate+P_suppressed)/P, about 20% high.
//
//     P(rate) = P0 · ( (1 − adrenal) · exp(−rate/k)  +  adrenal )
//
// TWO TERMS, BECAUSE THERE ARE TWO SOURCES. Roughly 95% of a man's circulating
// testosterone is Leydig-cell secretion under LH control, and about 5% is adrenal,
// driven by ACTH. Exogenous testosterone suppresses the first and CANNOT touch the
// second. The old single-term form drove the whole thing to zero — 0.0% of P0 at
// 500 mg/wk — which is not a thing that happens to a human.
//
// ⚠️ k IS NOT P0. Until 2026-09-12 the suppression scale WAS P0, on the argument that
// it introduced no free parameter. Elegant, and measurably too steep in both directions:
//
//   | TE dose  | rate mg T/d | old model | measured                      |
//   |----------|-------------|-----------|-------------------------------|
//   | 50 mg/wk | 5.14        | 35.8%     | 50%   (Matsumoto 1990, ED50)  |
//   | 200 mg/wk| 20.57       |  1.6%     | ~6%   (Coviello 2005, ITT)    |
//
// k = 7.42 mg/day is derived from ONE of those: Matsumoto's ED50 of 50 mg/week for
// gonadotropin suppression, so exp(−5.14/k) = 0.50 by construction. The second point is
// then a genuine out-of-sample test, four times further along the curve — and the model
// lands on 10.9% of P0 against Coviello's ITT 6% (testicular) plus the ~5% adrenal that
// his intratesticular assay could not see. That agreement is the reason to believe this
// shape rather than merely to prefer it.
//
// WHAT THIS STILL GETS WRONG: there is no lag. P is an instantaneous function of the
// current appearance rate, so in the washout tail the curve recovers your own production
// exactly as fast as the drug clears. Reality is far slower — LH returns over 2–16 weeks,
// serum T over roughly 3 months, and a substantial minority never fully recover. Modelling
// that needs a sourced time constant and is deliberately NOT attempted here; see
// docs/enhanced-bodybuilding/13-free-t-model.md.
var TCALC_HPTA_SCALE_MGD = 7.42;   // Matsumoto 1990 ED50, 50 mg TE/wk → 5.14 mg T/day
var TCALC_ADRENAL_FRAC   = 0.05;   // ACTH-driven, not LH-driven: exogenous T cannot suppress it
function _tcEndogAt(drugRateMgd, p0) {
  if (!(p0 > 0)) return 0;
  var r = drugRateMgd > 0 ? drugRateMgd : 0;
  return p0 * ((1 - TCALC_ADRENAL_FRAC) * Math.exp(-r / TCALC_HPTA_SCALE_MGD) + TCALC_ADRENAL_FRAC);
}

// Endogenous testosterone production, mg/day. The one link between "my own level" and
// "mg I inject", so it sets how far above baseline any protocol lands.
//
// 5, not the 6.5 used until 2026-08-02. Handelsman's Endotext chapter "Androgen
// Physiology, Pharmacology, Use and Misuse" sources a tracer-derived range of 3-10
// mg/day, and anchors it concretely: an 800 mg implant "releasing ~5 mg per day
// ... replicating the testosterone production rate in healthy eugonadal men".
// Nothing published states 6.5 — it was a mid-range guess. Backend
// ENDOGENOUS_T_PRODUCTION carries the full citation; keep the two in step.
var TCALC_ENDOG_T_MGD = 5;

// ── DOSE -> TOTAL T. THE SLOPE IS POPULATION DATA. THE OFFSET IS THE PERSON. ──
// nmol/L of serum total testosterone per (mg testosterone/day) of appearance rate.
//
//     TT(t) = slope * total[t] + offset,   offset = TT_at_draw - slope * total[anchorDay]
//
// CHANGED 2026-09-09 at Henrik's explicit instruction, replacing
//     TT(t) = TT_base * total[t] / P0
// which took the SLOPE of the dose->level line from the user's own baseline draw.
//
// ⚠️ WHY, AND IT IS NOT "THE TRIAL SAYS SO". The old form makes an error in the anchor
// propagate MULTIPLICATIVELY through the whole dose-response; this one makes it
// propagate ADDITIVELY. On the reproduction case, letting the true baseline range over
// 17.0-24.3 nmol/L moves the projected peak by 3523 pmol/L under the old form and by
// 294 under this one — the old architecture is 12x more sensitive to a wrong baseline.
//
// That mattered concretely. The user's single calibrating draw (2026-06-26) was later
// established as UNRELIABLE: taken under acute conditions that depress testosterone, so
// it understates the true baseline by an unknown amount. A personal-slope model anchored
// on it scales its entire dose-response off that number. The whole justification for
// personal anchoring is that the user's own datapoint describes them better than a
// population average does; when the datapoint is unreliable, it does not. A model must
// degrade gracefully when its one input is wrong, and this one does.
//
// THE VALUE. Bhasin et al., "Testosterone dose-response relationships in healthy young
// men", Am J Physiol Endocrinol Metab 281:E1172 (2001), PMID 11701431. 61 eugonadal men,
// GnRH agonist to suppress endogenous production, then 25/50/125/300/600 mg/week
// testosterone enanthate for 20 weeks. Mean NADIR total T: 253, 306, 542, 1345, 2370 ng/dL.
//
// Those are troughs on WEEKLY dosing and this model is driven by mean appearance rate,
// so they are converted to steady-state means (mean/nadir 1.517 at t1/2 4.5 d, tmax
// 2.25 d, tau 7 d) before fitting. Least squares over the 50-600 mg/wk arms gives 1.947
// (fit vs actual: 16.2/16.1, 31.2/28.5, 66.3/70.8, 126.4/124.7). Close to LINEAR once
// that correction is made — the apparent flattening in the raw nadirs is a peak-to-trough
// artifact of once-weekly injection, not saturable clearance. Do not "restore" a
// saturating term on the strength of the raw trough figures.
//
// ONE SLOPE FOR ALL TESTOSTERONE. Endogenous and injected testosterone are the same
// molecule cleared the same way, and total[] carries both. An earlier attempt gave the
// two halves separate slopes and the curve DIPPED below baseline at low doses, implying
// a mg from the testes raises serum further than a mg from a depot. It cannot.
//
// ⚠️ KEEP IN STEP WITH THE BACKEND, which is the source of truth: this is the offline
// fallback. /systemic-interactions serves testosteroneDoseResponse.mean_slope_nmol_per_mgd
// with the full derivation, and _tcTtPerMgd() prefers it.
//
// ⚠️ THE GAP THIS DOES NOT CLOSE. docs/enhanced-bodybuilding/17-the-model-vs-measured-gap.md
// records that the model still disagrees with these data, that BOTH sides are sourced, and
// that the disagreement is dose-dependent. This change does not resolve that and must not
// be described as having done so. It changes WHICH quantity is personalised, not whether
// the pharmacology is right.
var TCALC_TT_PER_MGD = 1.947;

// The slope actually used: backend-served when available, the constant above otherwise.
function _tcTtPerMgd() {
  var d = (typeof _tcDoseResponse !== 'undefined') ? _tcDoseResponse : null;
  var v = d ? parseDec(d.mean_slope_nmol_per_mgd) : 0;
  return (v > 0) ? v : TCALC_TT_PER_MGD;
}

// ── Vermeulen free-T calculator ───────────────────────────────────────────────

// ── Vermeulen binding: the SATURABLE quadratic, not a linearisation ──
// Testosterone OCCUPIES SHBG's binding sites, so the free fraction is not a constant:
// as total T rises SHBG saturates and free T rises FASTER than proportionally. Solving
// the law of mass action gives a quadratic in free T.
//
// This replaced a linearised form, FT = TT/(1 + K_SHBG*[SHBG] + K_ALB*[Alb]), which pins
// the free fraction at ~2.08% at every level — 2x total T gave exactly 2x free T. That is
// acceptable near baseline, where SHBG is only partly occupied, and badly wrong above it:
// at a supraphysiological TT ~65-78 nmol/L the true free fraction is ~3%, so the linear
// form under-reported free T by ~51% (1565 vs 2368 pmol/L on a real user's protocol).
// Under-reporting free androgen is the direction that invites dose escalation.
// Independently verified 2026-08-01. Do not "simplify" this back to a constant fraction.
var TCALC_K_SHBG = 1.0e9;   // L/mol, testosterone-SHBG association constant (Vermeulen)
var TCALC_K_ALB  = 3.6e4;   // L/mol, testosterone-albumin
var TCALC_ALB_GL = 43;      // g/L, assumed albumin (Vermeulen's default)
var TCALC_ALB_MW = 66430;   // g/mol

function _tcAlbN() {
  return 1 + TCALC_K_ALB * (TCALC_ALB_GL / TCALC_ALB_MW);
}

// totalT and shbg in nmol/L -> free T in pmol/L.
function _tcVermeulenFT(totalT, shbg) {
  if (!totalT || !shbg || totalT <= 0 || shbg <= 0) return null;
  var T = totalT * 1e-9, S = shbg * 1e-9;
  var N = _tcAlbN();
  var a = TCALC_K_SHBG * N;
  var b = N + TCALC_K_SHBG * (S - T);
  var disc = b * b + 4 * a * T;
  if (!(disc >= 0)) return null;
  var ft = (-b + Math.sqrt(disc)) / (2 * a);
  return ft > 0 ? ft * 1e12 : null;
}

// free T in pmol/L + SHBG in nmol/L -> total T in nmol/L. Exact inverse of the above.
function _tcInvVermeulenTT(freeFT, shbg) {
  if (!(freeFT > 0) || !(shbg > 0)) return 0;
  var FT = freeFT * 1e-12, S = shbg * 1e-9;
  var tt = FT * _tcAlbN() + TCALC_K_SHBG * S * FT / (1 + TCALC_K_SHBG * FT);
  return tt * 1e9;
}

// Population SHBG baseline (nmol/L) for an age, from the backend age→SHBG table.
// 0 when the table isn't loaded or the age is unknown (model then can't run).
function _tcShbgBaselineForAge(age) {
  var b = _tcShbgBaseline;
  if (!b || !b.bands || !(age > 0)) return 0;
  for (var i = 0; i < b.bands.length; i++) {
    if (age <= b.bands[i].max_age) return b.bands[i].value;
  }
  return b.bands[b.bands.length - 1].value;
}

// Body-fat multiplier on the population SHBG baseline. Adiposity lowers SHBG, so a
// leaner person of the same age runs a higher SHBG (→ lower free-T fraction). Pure +
// testable. Returns 1 (no change) when BF% is unknown or params are missing. Applied
// ONLY to the population estimate — a measured SHBG is never touched.
function _tcShbgBodyFatFactor(bf, sex) {
  if (!(bf > 0)) return 1;
  var cfg = _tcShbgBodyFat || _TC_SHBG_BF_FALLBACK;
  if (!cfg) return 1;
  sex = (sex === 'female') ? 'female' : 'male';
  var ref = cfg.ref_pct && cfg.ref_pct[sex];
  var k   = cfg.per_pct_k && cfg.per_pct_k[sex];
  if (!(ref > 0) || !(k > 0)) return 1;
  var f  = Math.exp(-k * (bf - ref));
  var lo = (cfg.min_factor > 0) ? cfg.min_factor : 0.5;
  var hi = (cfg.max_factor > 0) ? cfg.max_factor : 1.6;
  return Math.max(lo, Math.min(hi, f));
}

// Nudge a chart label's y so it stays at least `gap` px clear of any already-placed
// label y, moving away from the collision and clamping to [lo,hi]. Keeps the peak /
// today / average axis labels readable when the curve is flat (tight zooms) and their
// values land on top of each other. Pure + testable.
function _tcNudgeLabelY(y, used, gap, lo, hi) {
  y = Math.max(lo, Math.min(hi, y));
  var moved = true, guard = 0;
  while (moved && guard++ < 50) {
    moved = false;
    for (var i = 0; i < (used || []).length; i++) {
      if (Math.abs(y - used[i]) < gap) {
        y = (y <= used[i]) ? (used[i] - gap) : (used[i] + gap);
        y = Math.max(lo, Math.min(hi, y));
        moved = true;
      }
    }
  }
  return y;
}

// ── PK helpers ────────────────────────────────────────────────────────────────

// Time to peak for a 1-compartment depot: tmax = ln(ka/ke)/(ka-ke). Exported for tests.
function _tcTmax(ka, ke) {
  if (!(ka > 0) || !(ke > 0) || Math.abs(ka - ke) < 1e-12) return 1 / ke;
  return Math.log(ka / ke) / (ka - ke);
}

// Solve the absorption constant that reproduces an OBSERVED tmax, given the half-life.
// Returns null when no ka > ke can produce that tmax — tmax is bounded above by 1/ke
// (= halfLife/ln2), so a documented tmax beyond it is inconsistent with this model and
// must fall back rather than silently fit something else.
function _tcKaFromTmax(halfLifeDays, tmaxDays) {
  if (!(halfLifeDays > 0) || !(tmaxDays > 0)) return null;
  var ke = Math.LN2 / halfLifeDays;
  if (tmaxDays >= 1 / ke) return null;
  // tmax decreases monotonically in ka for ka > ke, so bisect on that branch.
  var lo = ke * 1.0000001, hi = 500;
  if (_tcTmax(hi, ke) > tmaxDays) return null;      // even a huge ka peaks too late
  for (var i = 0; i < 80; i++) {
    var mid = (lo + hi) / 2;
    if (_tcTmax(mid, ke) > tmaxDays) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function _tcKa(halfLifeDays, tmaxDays) {
  // Absorption rate constant (1/day) for the 1-compartment depot model.
  //
  // PREFERRED PATH: when the backend serves a documented tmax for the compound
  // (tmaxDays, sourced from its label/SmPC), ka is SOLVED so the modelled peak lands
  // where the document says it does. That makes the curve's shape evidence-based in the
  // same way halfLifeDays makes its decay evidence-based, instead of inheriting whichever
  // bucket the half-life happened to fall in.
  //
  // Documented tmax values (all primary-verified, see the backend catalogue):
  //   enanthate/testoviron 1.5-3 d (Testoviron SmPC) · nebido median 7 d (AVEED §12.3)
  //   sustanon 24-48 h (Sustanon SmPC)
  // The old buckets put enanthate's peak at ~1.0 d against a documented 1.5-3 d, and
  // nebido's at ~9.0 d against a documented median of 7 d.
  var solved = _tcKaFromTmax(halfLifeDays, tmaxDays);
  if (solved !== null) return solved;

  // FALLBACK, for compounds with no documented tmax (cypionate, propionate, gel — their
  // labels state none). Bucketed by half-life, as before.
  //   Nebido (hl≥20d) → tmax≈7d | Cypionate (hl≥9d) → tmax≈2d
  //   Enanthate (hl≥3d) → tmax≈1d | Propionate (hl≥0.5d) → tmax≈0.4d | Gel → near-immediate
  // The propionate boundary is 0.5 d, not 1 d: propionate's half-life was corrected to
  // the published 0.8 d (2026-07-29), and at a 1 d boundary that would have dropped it
  // into the near-immediate bucket — halving its tmax from ~9.8 h to ~4.8 h as a silent
  // rider on the half-life change. At ka 8 it keeps tmax ≈ 7.5 h, closest to the ≈0.4 d
  // this table is calibrated to. No other compound sits in [0.5, 1) d.
  if (halfLifeDays >= 20)  return 0.40;
  if (halfLifeDays >= 9)   return 1.50;
  if (halfLifeDays >= 3)   return 3.00;
  if (halfLifeDays >= 0.5) return 8.00;
  return 15.0;
}

function _tcPkConc(dose, ka, ke, dt) {
  // 1-compartment first-order absorption model:
  // C(dt) = dose * ka/(ka-ke) * (exp(-ke*dt) - exp(-ka*dt))
  if (dt < 0) return 0;
  if (Math.abs(ka - ke) < 1e-9) return dose * ke * dt * Math.exp(-ke * dt);
  return dose * ka / (ka - ke) * (Math.exp(-ke * dt) - Math.exp(-ka * dt));
}

function _tcPeakTroughRatio(halfLifeDays, intervalDays) {
  return Math.exp(Math.LN2 / halfLifeDays * intervalDays);
}

function _tcSnapInterval(targetDays) {
  var opts = [1, 2, 7/3, 3.5, 7, 10, 14, 21, 42, 56, 70, 84];
  var best = opts[0], bestDist = Infinity;
  opts.forEach(function(d) {
    var dist = Math.abs(d - targetDays);
    if (dist < bestDist) { bestDist = dist; best = d; }
  });
  return best;
}

function _tcIntervalLabel(days) {
  var opt = _TC_FREQ_OPTS.find(function(f){ return Math.abs(f.days - days) < 0.25; });
  return opt ? opt.label : days.toFixed(1) + '-day interval';
}

// ── Inventory overlay ─────────────────────────────────────────────────────────

function _tcCategorizeComps() {
  var cats = [
    {label:'SHORT ESTERS',  borderColor:'#e8a020', ids:[]},
    {label:'MEDIUM ESTERS', borderColor:'#6688cc', ids:[]},
    {label:'LONG ESTERS',   borderColor:'#8866cc', ids:[]},
    {label:'DEPOT',         borderColor:'#44aa88', ids:[]}
  ];
  // De-dupe: the backend catalogue now serves PK for esters that are ALSO in the
  // frontend's TRT_CAT (it is the source of truth for their half-lives, not just a
  // source of extra compounds). Concatenating blind listed those esters twice in
  // the inventory picker. _tcAllCompIds already de-duped; this path did not.
  var trtIds = [];
  ((typeof TRT_CAT !== 'undefined') ? TRT_CAT.map(function(c){ return c.id; }) : [])
    .concat(_tcExtraCatalog.map(function(c){ return c.id; }))
    .forEach(function(id){ if (trtIds.indexOf(id) === -1) trtIds.push(id); });
  trtIds.forEach(function(id) {
    var hl = _tcCompInfo(id).halfLifeDays;
    if      (hl < 3)  cats[0].ids.push(id);
    else if (hl < 9)  cats[1].ids.push(id);
    else if (hl < 20) cats[2].ids.push(id);
    else              cats[3].ids.push(id);
  });
  return cats.filter(function(c){ return c.ids.length > 0; });
}

function _tcOpenInventory() {
  var equippedIds = _tcp.inventory.map(function(i){ return i.compId; });
  var cats = _tcCategorizeComps();

  var iSty = 'background:#0a0a0a;border:1px solid #2a2a2a;border-radius:6px;padding:8px 10px;color:#ccc;font-size:14px;font-family:inherit;outline:none;width:100%;box-sizing:border-box';

  function cardHtml(id, isHCG) {
    var cd  = _tcCompInfo(id);
    var inv = _tcp.inventory.find(function(i){ return i.compId === id; });
    var eq  = !!inv;
    var unit = isHCG ? 'IU' : 'mg';

    if (eq) {
      return '<div style="background:#0a0a0a;border:2px solid ' + cd.dot + ';border-radius:14px;padding:14px;box-shadow:0 0 20px ' + cd.dot + '33">' +
        '<div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px">' +
          '<div>' +
            '<div style="display:flex;align-items:center;gap:7px">' +
              '<span style="width:9px;height:9px;border-radius:50%;background:' + cd.dot + ';display:inline-block;flex-shrink:0;box-shadow:0 0 8px ' + cd.dot + '"></span>' +
              '<span style="font-size:13px;font-weight:800;color:#fff;letter-spacing:0.3px">' + _esc(cd.name) + '</span>' +
            '</div>' +
            (cd.halfLifeStr ? '<div style="font-size:10px;color:#555;margin-top:3px;padding-left:16px">t½ ' + _esc(cd.halfLifeStr) + '</div>' : '') +
          '</div>' +
          '<button onclick="_tcToggleCompound(\'' + id + '\')" style="background:none;border:none;color:#444;font-size:20px;cursor:pointer;padding:0;line-height:1;margin-top:-2px">✕</button>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">' +
          '<div>' +
            '<div style="font-size:9px;color:#444;letter-spacing:1.2px;font-weight:700;margin-bottom:5px">STOCK (' + unit + ')</div>' +
            '<input type="text" inputmode="decimal" value="' + _esc(inv.totalMg || '') + '" placeholder="' + (isHCG ? '5000' : '1000') + '" onchange="_tcInvSetField(\'' + id + '\',\'totalMg\',this.value)" style="' + iSty + '">' +
          '</div>' +
          '<div>' +
            '<div style="font-size:9px;color:#444;letter-spacing:1.2px;font-weight:700;margin-bottom:5px">TOTAL PAID</div>' +
            '<input type="text" inputmode="decimal" value="' + _esc(inv.costTotal || '') + '" placeholder="e.g. 45" onchange="_tcInvSetField(\'' + id + '\',\'costTotal\',this.value)" style="' + iSty + '">' +
          '</div>' +
        '</div>' +
        (cd.usageNote ? '<div style="font-size:10px;color:#555;margin-top:10px;line-height:1.4">' + _esc(cd.usageNote) + '</div>' : '') +
      '</div>';
    } else {
      return '<div onclick="_tcToggleCompound(\'' + id + '\')" style="background:#0d0d0d;border:1px solid #1e1e1e;border-radius:14px;padding:14px;cursor:pointer;position:relative;overflow:hidden">' +
        '<div style="position:absolute;top:0;left:0;right:0;height:2px;background:linear-gradient(90deg,' + cd.dot + '44,transparent)"></div>' +
        '<span style="width:8px;height:8px;border-radius:50%;background:' + cd.dot + '55;display:inline-block"></span>' +
        '<div style="font-size:13px;font-weight:800;color:#555;margin-top:8px;letter-spacing:0.3px">' + _esc(cd.name) + '</div>' +
        (cd.halfLifeStr ? '<div style="font-size:10px;color:#333;margin-top:3px">t½ ' + _esc(cd.halfLifeStr) + '</div>' : '') +
        '<div style="font-size:9px;color:#2a2a2a;letter-spacing:1.2px;font-weight:700;margin-top:10px">TAP TO EQUIP</div>' +
      '</div>';
    }
  }

  var html = '<div id="tc-inv-overlay" onclick="if(event.target===this)_tcCloseInventory()" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.92);backdrop-filter:blur(16px);overflow-y:auto;-webkit-overflow-scrolling:touch">' +
    '<div style="max-width:480px;margin:0 auto;padding:16px 16px 60px">';

  // Header
  html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 0 24px">' +
    '<div>' +
      '<div style="font-size:11px;color:#444;letter-spacing:2px;font-weight:700;margin-bottom:4px">T-CALC</div>' +
      '<div style="font-size:22px;font-weight:900;color:#fff;letter-spacing:0.5px">⚗ COMPOUND INVENTORY</div>' +
      '<div style="font-size:12px;color:#444;margin-top:4px">' + equippedIds.length + ' compound' + (equippedIds.length === 1 ? '' : 's') + ' equipped</div>' +
    '</div>' +
    '<button onclick="_tcCloseInventory()" style="background:#111;border:1px solid #333;border-radius:10px;color:#777;font-size:24px;cursor:pointer;padding:4px 14px;line-height:1;font-family:inherit">×</button>' +
  '</div>';

  // Compound categories
  cats.forEach(function(cat) {
    html += '<div style="display:flex;align-items:center;gap:10px;margin:20px 0 12px">' +
      '<div style="height:1px;width:16px;background:' + cat.borderColor + '44"></div>' +
      '<div style="font-size:10px;color:#444;letter-spacing:1.8px;font-weight:700;white-space:nowrap">' + cat.label + '</div>' +
      '<div style="flex:1;height:1px;background:' + cat.borderColor + '22"></div>' +
    '</div>';
    html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">';
    cat.ids.forEach(function(id) { html += cardHtml(id, false); });
    html += '</div>';
  });

  // Support / HCG
  html += '<div style="display:flex;align-items:center;gap:10px;margin:20px 0 12px">' +
    '<div style="height:1px;width:16px;background:#44cc8844"></div>' +
    '<div style="font-size:10px;color:#444;letter-spacing:1.8px;font-weight:700">SUPPORT</div>' +
    '<div style="flex:1;height:1px;background:#44cc8822"></div>' +
  '</div>';
  html += '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">';
  html += cardHtml('hcg', true);
  html += '</div>';

  html += '</div></div>';

  var existing = document.getElementById('tc-inv-overlay');
  if (existing) existing.remove();
  var tmp = document.createElement('div');
  tmp.innerHTML = html;
  document.body.appendChild(tmp.firstChild);
}

function _tcCloseInventory() {
  var el = document.getElementById('tc-inv-overlay');
  if (el) el.remove();
  buildTCalc();
}

function _tcToggleCompound(compId) {
  var idx = _tcp.inventory.findIndex(function(i){ return i.compId === compId; });
  if (idx === -1) {
    _tcp.inventory.push({compId: compId, totalMg: '', costTotal: ''});
  } else {
    _tcp.inventory.splice(idx, 1);
  }
  _tcSaveProfile();
  _tcOpenInventory();
  buildTCalc();
}

function _tcInvSetField(compId, field, val) {
  var inv = _tcp.inventory.find(function(i){ return i.compId === compId; });
  if (!inv) return;
  inv[field] = val;
  _tcSaveProfile();
  buildTCalc();
}

// ── Manual injection log overlay ──────────────────────────────────────────────

function _tcManualComps() {
  var ids = [];
  ((typeof TRT_CAT !== 'undefined') ? TRT_CAT : []).forEach(function(c) {
    if (c.id !== 'hcg') ids.push(c.id);
  });
  _tcExtraCatalog.forEach(function(c) {
    if (c.id !== 'hcg' && ids.indexOf(c.id) === -1) ids.push(c.id);
  });
  return ids;
}

// ── Simple planner ────────────────────────────────────────────────────────────
// Ester + dose + cadence, and the curve renders. The advanced manual log is still
// there underneath for multi-compound work, historical injections and what-ifs —
// this is a second way in, not a replacement.




// ── Historical note: the plan used to live in the stack (2026-08-07) ────────
// The simple planner kept its own {compId, doseMg, cadence, startDate} and generated
// injections from it — a testosterone schedule outside a protocol. It produced the
// contradiction reported that day: the plan card read "Testoviron Depot · 75 mg ·
// every 2 days from 4 Aug" while the protocol it was assigned to held Nebido 100 mg,
// and the curve's "the plan owns this day" rule then SUPPRESSED the protocol's real
// injections in favour of the stale plan.
//
// Phase 6 removed the planner outright, which is the version of that fix that cannot
// come apart: there is no second plan to reconcile, no adoption rule, and no
// suppression. The protocol is the schedule.



var _TC_PLAN_FIELDS = ['compId','doseMg','cadenceN','cadenceUnit','cadenceDays','startDate'];



function _tcBlankSimplePlan(){
  return {compId:'', doseMg:'', cadenceN:0, cadenceUnit:'week', cadenceDays:0, startDate:''};
}

// Write a bound plan's OWN injections, directly.
//
// ⚠️ THE STACK GENERATOR CANNOT DO THIS. Since 2026-08-14 _genInjBatches suppresses
// testosterone in both tiers because T-Calc owns it — _isTestosteroneComp is
// `tier==='trt'` for the whole TRT tier. _tcWritePlanToStack nevertheless still deleted
// the ester's future rows and then called generateAndPushInjections to recreate them,
// and the generator returns nothing for testosterone. Measured on a real protocol:
//   DELETEs issued           : cycle_id=P2&compound_id=nebido&from_date=<today>…
//   batches POSTed           : []
//   testosterone rows created: 0
// So saving a plan DELETED the schedule and created nothing to replace it. Reported
// 2026-08-15 as "no Nebido injections scheduled" on a protocol whose T-Calc card read
// "Injections are saved into Protocol 2" — the configuration was saved, the injections
// were destroyed.
//
// Expansion mirrors _tcSimplePlanInjections exactly: calendar-day stepping (never
// milliseconds — that is DST-unsafe and drops or doubles a dose at each transition),
// the cumulative offset rounded so fractional cadences land on whole days, and the same
// horizon and count caps. Bounded by the stack's own cycle end when it has one, and it
// never writes before `fromDate`, because the delete above only clears from there.
// ── T-Calc no longer schedules (Phase 5) ─────────────────────────────────────
// Henrik, 2026-08-16: "we are dropping the T-calc style scheduling […] The
// visualisation of Free T will still be avail under Levels, but we wont keep the
// planning from t-calc at all."
//
// Phase 5 gave the protocol generator testosterone back. If T-Calc kept writing too,
// the app would have two schedulers for one molecule again — the exact failure the
// 2026-08-14 rule was invented to stop, arriving from the other direction.
//
// So every write path here returns early, in ONE place, rather than being deleted
// piecemeal: the curve, the history and the whole read side keep working while the
// planner UI is removed in Phase 6. A guard that can be read in a single function is
// also a guard that can be verified in a single test.
//
// Record entry is not planning, and it no longer lives here at all: the Add sheet and
// _tcCreateLoggedInjections moved to Today's "+ Log a past injection" on 2026-08-20,
// which enters a run and can mark it already taken. T-Calc draws the curve.
var _TC_PLANNING_REMOVED = true;

function _tcWritesDisabled(what){
  if(!_TC_PLANNING_REMOVED) return false;
  if(typeof alert === 'function'){
    alert((what || 'Scheduling') + ' has moved to Plan ▸ Compounds.\n\n' +
          'T-Calc still shows the curve and the history; the protocol is what ' +
          'schedules an injection now, so there is only ever one stream per compound.');
  }
  return true;
}



// How long the post-save confirmation stays on the card. It is a rendered line, not
// a toast, so it survives the redraw that follows the save.
var _tcPlanSavedAt = 0;
var _TC_SAVED_NOTICE_MS = 20000;
function _tcJustSaved(){ return _tcPlanSavedAt && (Date.now() - _tcPlanSavedAt) < _TC_SAVED_NOTICE_MS; }

function _tcDiscardPlanDraft(){
  _tcPlanDraft = null;
  buildTCalc();
}






// How far ahead a simple plan projects. Long enough to show a depot ester reaching
// steady state (Nebido needs months), bounded so a daily cadence cannot generate an
// unbounded list.
var _TC_SIMPLE_HORIZON_DAYS = 365;
var _TC_SIMPLE_MAX_INJ      = 800;





// ── Planned TRT protocol → T-Calc ─────────────────────────────────────────────
// A testosterone protocol configured in the Stack builder used to be invisible to
// T-Calc: the two kept separate injection lists, so a user who planned TRT in
// Protocols saw an empty curve here and had to re-enter everything by hand.
//
// The stack already pushes fully-specified entries to /injections (compound_id,
// date, dose, unit, tier), so no new data is needed — T-Calc just has to read them.
//
// ⚠️ The one trap, and the reason this is filtered rather than merged wholesale:
// T-Calc's own "push log to schedule" writes ITS entries back into the same store
// under cycle_id 'tcalc' / 'tcalc:<stackId>'. Those are copies of manualLog. Pulling
// them back in would count every T-Calc injection twice and double the curve.
function _tcIsTcalcOwned(cycleId){
  var c = String(cycleId || '');
  return c === 'tcalc' || c.indexOf('tcalc:') === 0;
}

// TRT injections that came from a stack's own protocol config. Excludes T-Calc's own
// round-tripped entries, inactive entries, and any dose whose unit is not mg — a
// silent unit mix-up here would corrupt the curve, so unknown units are dropped
// rather than assumed.
// The schedule T-Calc shows is the stack's stored injections — not a private copy.
//
// _tcp.manualLog used to be a SECOND store: T-Calc wrote it to tcalc_profiles.json
// and pushed a copy into injections.json, one way, never reading back. When the two
// diverged you got the exact report of 2026-08-06 — "t-calc is empty ie has nothing
// in it, even though the t-calc injections are in the today view". Nothing could
// reconcile them because nothing ever read back.
//
// manualLog is now a CACHE of those rows, refilled from the stack on load. The
// stored injections are the source of truth; simplePlan stays in the profile because
// it is the plan's INPUT (compound, dose, cadence, start), not a derived schedule.
// ── A CHECKED INJECTION IS THE PAST. FULL STOP. ──────────────────────────────
// Henrik, 2026-08-07: "any checked injection needs to be counted regardless of which
// stack it actually belonged to. Also the Stack concept might be changed or updated
// in the future, so the checked injections is the only source of truth to the past."
//
// This does NOT contradict "the stack is the container". That rule governs WRITING:
// nothing new is ever written outside a stack. This one governs READING the past:
// when reconstructing what is already in the body, the stack an injection was filed
// under is irrelevant history. Ticking the box is the assertion that it went in.
//
// So the past is selected on `logged`, and on nothing else:
//   * NOT on cycle_id      — a protocol can be renamed, restored, replaced or deleted
//                            and its derived cycle id moves with it. The dose does not
//                            un-happen.
//   * NOT on the stack being active — switching a protocol off is not a retraction.
//   * NOT on `active`      — that flag retires a SCHEDULE, not a recorded event.
//   * NOT on a date window — see _TC_HISTORY_FROM below.
// A past-dated dose that was never ticked is a plan the user did not confirm taking,
// and is deliberately excluded: the curve shows what went in, not what was intended.
//
// What triggered this (2026-08-07): six weeks of logged TRT — two Testoviron Depot
// then 100 mg Nebido E2D from 26 June — rendered as roughly 40% of the real
// accumulated level. Three filters compounded: refreshInjectionsCache fetches only
// today-14d, drops any cycle id whose stack is inactive, and this function then kept
// only the bound stack's id. With Nebido's 56-day half-life essentially nothing from
// June had cleared, so two thirds of the accumulated dose was simply invisible.

// How far back the history reaches. 400 days, confirmed by Henrik 2026-08-07 against
// the real-world washout of the longest-acting ester in the catalogue. It is a
// generous bound however you measure that: at the app's settled Nebido half-life of
// 56 days it is ~7.1 half-lives, leaving under 1% of a dose contributing.
//
// This is a PHARMACOLOGICAL bound, not a convenience one, and that is the whole
// difference from the 14-day cache window this replaces. Anything dropped by it has
// decayed to nothing; the 14-day window dropped doses that were still most of the
// level in the body.
var _TC_HISTORY_LOOKBACK_DAYS = 400;
var _TC_HISTORY_HORIZON_DAYS  = 400;
var _tcHistory       = null;   // logged TRT injections in that window — null until fetched
var _tcHistoryState  = 'idle'; // idle | loading | ready | error
// Past-dated TRT doses that were SCHEDULED but never ticked. They are deliberately NOT
// part of the curve — a plan the user did not confirm taking is not the past, and that
// rule stays. What was missing is that nothing said so: two unticked doses left a
// six-day hole that flattened the curve across "today" and read ~50 pmol/L low, while
// the series card quietly re-derived its cadence around the hole and called an EOD run
// "every 6 days". Collected here (same 400-day fetch, no extra request) purely to be
// REPORTED. Never add these to _tcCurveLog.
var _tcSkippedPast   = [];

// The injections T-Calc treats as the past. Read from _tcHistory (all time), never
// from _injectionsCache — that cache is scoped to what Today needs and is the reason
// this was broken.
function _tcLoggedHistory(){
  return (_tcHistory || []).slice();
}

async function _tcFetchHistory(force){
  if (_tcHistoryState === 'loading') return;
  if (_tcHistory && !force) return;
  if (typeof authHeaders !== 'function') return;
  _tcHistoryState = 'loading';
  try{
    var from = new Date(NOW.getTime() - _TC_HISTORY_LOOKBACK_DAYS * 86400000);
    var to   = new Date(NOW.getTime() + _TC_HISTORY_HORIZON_DAYS  * 86400000);
    var r  = await fetch(AGENT_URL + '/injections?date_from=' + dateKey(from) +
                         '&date_to=' + dateKey(to) + '&active_only=false',
                         {headers: authHeaders()});
    if (!r.ok){ _logHttp('tcHistory', r.status, '/injections'); _tcHistoryState = 'error'; return; }
    var all = await r.json();
    var rows = [];
    var _skipped = [], _todayK = dateKey(NOW);
    (Array.isArray(all) ? all : []).forEach(function(e){
      // Testosterone from EITHER tier — see _tcIsTestoRow. The unit check further down
      // stays strict: an Enhanced row may carry a weekly RATE ('350', 'mg/week'), which
      // is not a per-injection dose and must never be treated as one.
      if (!e || !_tcIsTestoRow(e.tier, e.compound_id)) return;
      // Scheduled, past-dated, never ticked. Recorded for the note only — see
      // _tcSkippedPast. It stays out of the curve, which is the documented rule.
      if (!e.logged && e.active !== false && (e.date || '') < _todayK) {
        var _sm = parseDec(e.dose);
        if ((e.unit || 'mg').toLowerCase() === 'mg' && _sm > 0)
          _skipped.push({compId: _tcCanonCompId(e.compound_id), doseMg: String(_sm), date: e.date,
                         seriesId: e.series_id || undefined,
                         // injId and cycleId make the row addressable: the series editor
                         // has to be able to keep, retire or recreate it rather than
                         // silently dropping it (see _tcSaveEditSeries).
                         injId: e.id || undefined, cycleId: String(e.cycle_id || '')});
      }
      if (!e.logged) return;                        // checked, or it is not the past
      var unit = (e.unit || 'mg').toLowerCase();
      if (unit !== 'mg') return;                    // a unit mix-up would corrupt the curve
      var mg = parseDec(e.dose);
      if (!(mg > 0)) return;
      // injId is what makes a stored row deletable. Without it the log list can only
      // splice a cache that is rebuilt from this fetch on the next render, so the row
      // reappears and the delete is a silent no-op (2026-08-07).
      rows.push({compId: _tcCanonCompId(e.compound_id), doseMg: String(mg), date: e.date,
                 injId: e.id || undefined,
                 seriesId: e.series_id || undefined, source: 'logged'});
    });
    rows.sort(function(a,b){ return (a.date||'') < (b.date||'') ? -1 : (a.date||'') > (b.date||'') ? 1 : 0; });
    _skipped.sort(function(a,b){ return (a.date||'') < (b.date||'') ? -1 : (a.date||'') > (b.date||'') ? 1 : 0; });
    // A DATE THAT ALREADY HAS A LOGGED DOSE IS NOT A SKIPPED DOSE.
    // An unlogged row sitting on a day the user has ticked is not a missed injection —
    // it is a second row for the same dose. Duplicates should not exist (the editor no
    // longer creates them) but some are already stored from before that fix, and
    // deleting rows from the injection log to tidy up is not something this code gets
    // to do on its own — the log is the record and every delete is global.
    //
    // Reporting them as missed is what made ticking look futile: the dose was recorded,
    // the curve counted it, and the note still said "2 scheduled doses were never
    // ticked" because the twin was still sitting there unlogged. Selecting on the DAY
    // rather than the row costs nothing when there are no duplicates and makes the
    // stale ones harmless. The curve is unaffected either way — it already de-duplicates
    // on (compound, date), so a twin never double-counted.
    var _loggedDays = {};
    rows.forEach(function(e){ _loggedDays[e.compId + '|' + e.date] = true; });
    _tcHistory      = rows;
    _tcSkippedPast  = _skipped.filter(function(e){ return !_loggedDays[e.compId + '|' + e.date]; });
    _tcHistoryState = 'ready';
  }catch(e){
    _logErr('tcHistory', e);
    _tcHistoryState = 'error';
  }
  buildTCalc();
}

// manualLog is the ADVANCED planner's editable list. It is filled from the logged
// history (the past) plus this stack's own future rows, so opening the tab shows
// everything that has actually happened rather than a fortnight of it.
//
// ⚠️ It must never be narrowed from an incomplete source. Before 2026-08-07 this read
// _injectionsCache — a 14-day window — and assigned the result over manualLog; the
// next _tcSaveProfile() then persisted that truncated list into tcalc_profiles.json.
// Bail out rather than write a partial list.
function _tcLoadLogFromStack(){
  if(!_tcp)return false;
  if(_tcHistoryState!=='ready')return false;   // incomplete source → do not touch manualLog
  var cid=_tcTargetCycleId();
  var rows=_tcLoggedHistory();
  var seen={};
  rows.forEach(function(e){seen[e.compId+'|'+e.date]=true;});
  // This stack's own FUTURE rows: planned, not yet taken, so they are not in the
  // logged history but they are what the user is editing.
  if(cid&&typeof _injectionsCache!=='undefined'&&_injectionsCache){
    var todayKey=dateKey(NOW);
    Object.keys(_injectionsCache).forEach(function(dk){
      (_injectionsCache[dk]||[]).forEach(function(e){
        // ⚠️ manualLog IS THE EDITABLE PLANNER LIST, AND IT IS WRITTEN BACK.
        // Only rows T-Calc owns belong here. Pulling the PROTOCOL's own testosterone in
        // (tier 'enhanced', generated by _genInjBatches) put ~30 loose single-injection
        // rows into the log with no series card, and every one of them was deletable —
        // the user removed four real logged doses believing they were spurious new
        // entries. _tcSyncLogToBackend would also have re-posted them under T-Calc's
        // cycle id with a canonicalised compound id, cloning the protocol's plan into a
        // second stream.
        // The CURVE still counts enhanced testosterone: _tcFetchHistory supplies the
        // past and _tcProtocolInjections the future, and both are read-only. Reading is
        // the fix; owning it is not.
        if(!e||e.tier!=='trt')return;
        if(e.logged)return;                       // already covered by the history above
        if(e.active===false)return;
        if((e.date||'')<todayKey)return;          // past + unticked is not the past
        if(String(e.cycle_id||'')!==cid)return;   // this stack's plan only
        var unit=(e.unit||'mg').toLowerCase();
        if(unit!=='mg')return;
        var mg=parseDec(e.dose);
        if(!(mg>0))return;
        if(seen[e.compound_id+'|'+e.date])return;
        seen[e.compound_id+'|'+e.date]=true;
        // CANONICAL, like every other source. _tcCurveLog de-duplicates on
        // compId+date, and _tcFetchHistory and _tcProtocolInjections both store
        // _tcCanonCompId(...). Storing the raw id here put manualLog in a different
        // id space, so the same injection under two spellings (test_u vs nebido)
        // produced two keys and was counted twice.
        rows.push({compId:_tcCanonCompId(e.compound_id),doseMg:String(mg),date:e.date,seriesId:e.series_id||undefined});
      });
    });
  }
  // T-Calc is a PLANNING tool: the flow is add doses, read the curve, and only then
  // Save to protocol — which is what binds a stack and flushes the plan to the record
  // (_tcSetTargetStack -> _tcSyncLogToBackend). So a planned dose necessarily exists
  // before any stack does, and this rebuild ran on every buildTCalc() and assigned
  // manualLog outright from the record — erasing the draft on the very next render.
  // That is why a 10-dose series starting today kept only the one logged dose for
  // today: the past half was a record, the future half was a draft, and the draft
  // never survived long enough to be saved.
  // Only entries explicitly marked draft are carried, and only for today onwards —
  // the record owns the past. A draft the record has caught up with is already in
  // `seen`, so it retires itself rather than duplicating.
  var todayK=dateKey(NOW);
  (_tcp.manualLog||[]).forEach(function(e){
    if(!e||!e.draft)return;
    if((e.date||'')<todayK)return;
    if(seen[e.compId+'|'+e.date])return;
    seen[e.compId+'|'+e.date]=true;
    rows.push(e);
  });
  // PAST-DATED DOSES THAT WERE SCHEDULED BUT NEVER TICKED BELONG TO THE PLAN.
  // They are NOT part of the curve — that rule is unchanged, and `unticked` is what
  // _tcCurveLog filters on — but dropping them from manualLog entirely made the
  // planner lose them. Editing a series regenerates every dose as a draft, the sync
  // only writes from today forward, and the draft carry-forward above is
  // today-onwards, so each save silently deleted the past-dated doses that were not
  // already logged records: "edit to 10 injections every 2 days" saved as 8, and
  // every further edit shed another two. The run is the user's plan; only the CURVE
  // is restricted to confirmed doses.
  (_tcSkippedPast||[]).forEach(function(e){
    if(!e||!e.date)return;
    if(cid&&String(e.cycleId||'')!==cid)return;    // this stack's plan only
    if(seen[e.compId+'|'+e.date])return;
    seen[e.compId+'|'+e.date]=true;
    rows.push(Object.assign({},e,{unticked:true}));
  });
  rows.sort(function(a,b){return(a.date||'')<(b.date||'')?-1:(a.date||'')>(b.date||'')?1:0;});
  _tcp.manualLog=rows;
  return true;
}

// PLANNED protocol injections — the future. The past comes from _tcLoggedHistory()
// and nothing else, so this deliberately excludes anything already ticked (that row
// is in the history, and counting both would double it) and anything past-dated but
// unticked (a plan the user never confirmed taking).
// Rows the cache still holds for protocols that are not active, kept for the debug
// dump so a stale or orphaned schedule is still visible even though it no longer
// reaches the curve.
var _tcInjExcluded = {count:0, cycles:{}};
// ⚠️ THE CURVE RENDERS ACTIVE PROTOCOLS ONLY.
// Henrik, 2026-08-28: "Deactivate a protocol doesn't directly remove it from t-calc
// curve render, it requires restarting."
//
// This read _injectionsCache and trusted it to be correct. The cache IS filtered by
// active cycle id — but only when refreshInjectionsCache rebuilds it, so between the
// toggle and that round trip the curve went on plotting a protocol the user had just
// switched off. Restarting "fixed" it because startup rebuilds the cache from scratch.
//
// Deciding it here makes the curve right at the moment of the toggle and independent
// of a network round trip. An orphaned cycle — one no protocol owns any more — is not
// active either, so it stops driving the curve too.
function _tcActiveCycleIds(){
  var set = {};
  if (typeof _activeStackIndices === 'undefined' || typeof _userStacks === 'undefined') return null;
  // ⚠️ AN EMPTY STACK LIST MEANS "NOT LOADED", NOT "NOTHING IS ACTIVE".
  // Filtering on it would hide every row during boot, before loadStacks returns — a
  // blank curve that fills in a moment later, which is worse than the bug being fixed.
  // Once stacks exist, an empty _activeStackIndices genuinely means nothing is active
  // and hiding everything is correct.
  if (!(_userStacks && _userStacks.length)) return null;
  (_activeStackIndices || []).forEach(function(si){
    var st = _userStacks[si];
    if (!st) return;
    var cid = (typeof _stackCycleId === 'function') ? _stackCycleId(st) : st.id;
    if (cid) set[cid] = true;
  });
  return set;
}

// ── GHOST DOSES — A DEAD PROTOCOL'S SCHEDULE IS NOT A MISSED INJECTION ───────
// _tcSkippedPast is collected inside _tcFetchHistory, off a fetch that is
// deliberately active_only=false: the CURVE needs every logged dose whatever stack
// it was filed under, and narrowing that fetch is what broke the curve once already.
// The skipped list inherited that breadth without inheriting the curve's own
// filters. _tcProtocolInjections drops rows whose protocol is switched off or no
// longer exists (_tcActiveCycleIds) and T-Calc's round-tripped copies
// (_tcIsTcalcOwned); nothing applied either to the skipped list.
//
// Reported 2026-09-08: the chart drew a run of amber "never ticked" stems across
// late August on a plan where every scheduled Nebido dose HAD been ticked in Today.
// They were rows left behind by a protocol that had been deleted or deactivated —
// the same orphans the debug dump already warns about ("no such protocol — left
// behind by a delete"). The logged-day de-duplication in _tcFetchHistory cannot
// catch these: it drops a scheduled row only when a ticked dose exists for the same
// compound on the SAME DAY, and a dead protocol's schedule sits on its own dates.
//
// A dose the curve never counted cannot be a dose the curve is missing. Filtering
// here keeps the two statements consistent — the stems and the note describe exactly
// the rows the model WOULD have used had they been ticked, and nothing else.
//
// ⚠️ FILTERED AT READ TIME, NOT IN _tcFetchHistory.
// The history fetch can land before loadStacks does, and _tcActiveCycleIds() returns
// null until stacks exist. Baking that null in would freeze the unfiltered answer
// until the next forced refetch — the same class of bug as caching a curve built on
// partial inputs. Both callers run inside a render, by which time stacks are loaded.
function _tcSkippedVisible(){
  var activeIds = _tcActiveCycleIds();
  return (_tcSkippedPast || []).filter(function(e){
    if (!e) return false;
    // T-Calc's own copies of the plan are never a separate missed injection.
    if (_tcIsTcalcOwned(e.cycleId)) return false;
    // null = stack state not loaded (tests, early boot). Report everything rather
    // than hide a real miss behind a race — the same fallback the curve uses.
    if (activeIds && !activeIds[e.cycleId || '']) return false;
    return true;
  });
}
function _tcProtocolInjections(){
  if (typeof _injectionsCache === 'undefined' || !_injectionsCache) return [];
  var out = [], todayKey = dateKey(NOW);
  var activeIds = _tcActiveCycleIds();
  _tcInjExcluded = {count:0, cycles:{}};
  Object.keys(_injectionsCache).forEach(function(dateKeyStr){
    (_injectionsCache[dateKeyStr] || []).forEach(function(e){
      if (!e || !_tcIsTestoRow(e.tier, e.compound_id)) return;
      if (e.active === false) return;
      if (e.logged) return;                       // the history owns every checked dose
      if ((e.date || '') < todayKey) return;      // past + unticked ≠ the past
      if (_tcIsTcalcOwned(e.cycle_id)) return;
      // null means the app's stack state is not loaded here (tests, early boot) — in
      // that case fall back to the cache's own filtering rather than hiding everything.
      if (activeIds && !activeIds[e.cycle_id || '']) {
        _tcInjExcluded.count++;
        var _ck = e.cycle_id || '(no cycle id)';
        _tcInjExcluded.cycles[_ck] = (_tcInjExcluded.cycles[_ck] || 0) + 1;
        return;
      }
      var unit = (e.unit || 'mg').toLowerCase();
      if (unit !== 'mg') return;
      var mg = parseDec(e.dose);
      if (!(mg > 0)) return;
      out.push({ compId: _tcCanonCompId(e.compound_id), doseMg: String(mg), date: e.date,
                 source: 'protocol', cycleId: e.cycle_id || '' });
    });
  });
  return out;
}

// The injection list the CURVE is built from: the manual log plus any planned
// protocol TRT injections, de-duplicated by (compound, date).
//
// MANUAL WINS on conflict. A manual entry is a recorded event — the user typed a
// dose they actually took; a protocol entry is a plan for that day. Where both
// describe the same compound on the same date they are the same injection, and
// counting both would double it.
// ── THE CURVE IS DRAWN ONCE, FROM COMPLETE INPUTS ────────────────────────────
// It rests on three sources that arrive at DIFFERENT TIMES: the logged history
// (_tcFetchHistory), the injection cache (refreshInjectionsCache) and the bloodwork that
// calibrates it (_tcFetchBwEntries). Drawing before they have all landed renders a curve
// built from whatever happens to have arrived, and it changes under the user as the rest
// turns up — which reads as the curve inflating on its own.
//
// Captured in the field on 2026-08-16, one page load, eight seconds apart:
//   peak 1969, calFT 340   — bloodwork absent, so the age-based population default
//   peak 1176, cache 0     — injection cache empty, 31 doses, plan ending 26 Aug
//   peak 1690, cache 30    — cache arrived: 51 doses to 5 Oct, the real record
// Only the last was the whole truth. The first two were not "wrong maths" — they were
// correct maths on partial data, which is worse, because they look authoritative.
//
// Nothing here changes what the curve MEANS. It defers the drawing until the inputs are
// all in, and each fetch already calls buildTCalc when it completes, so the wait ends by
// itself.
function _tcInputsReady(){
  if (typeof _tcHistoryState !== 'undefined' && _tcHistoryState !== 'ready' && _tcHistoryState !== 'error') return false;
  if (typeof _injCacheReady !== 'undefined' && !_injCacheReady) return false;
  if (typeof _tcBwEntries !== 'undefined' && _tcBwEntries === null) return false;
  return true;
}

// ── STORED DOSES (diagnostic) ────────────────────────────────────────────────
// Testosterone doses are surviving a delete that should reach them. The delete keys on
// (cycle_id, compound_id), and both of those are invisible from the UI — the curve shows
// a canonicalised compId, not what is actually stored — so the field reports and my
// reading of the code cannot be reconciled without seeing the raw rows.
//
// Read-only: one GET, no writes, nothing cached. Remove once the cause is found.
var _tcStoredRows = null;
async function _tcLoadStoredRows(){
  var out = document.getElementById('tc-stored-out');
  if (out) out.textContent = 'Loading…';
  try{
    var h = (typeof authHeaders === 'function') ? authHeaders() : null;
    if (!h){ if (out) out.textContent = 'Not signed in.'; return; }
    var r = await fetch(AGENT_URL + '/injections?active_only=false', {headers: h});
    if (!r.ok){ if (out) out.textContent = 'Fetch failed: ' + r.status; return; }
    var all = await r.json();
    var todayK = dateKey(NOW);
    // Testosterone only, and only what is still ahead — that is where the strays are.
    var rows = (Array.isArray(all) ? all : []).filter(function(e){
      if (!e || !e.date || e.date < todayK) return false;
      var id = String(e.compound_id || '');
      return (typeof _tcIsTestoRow === 'function') ? _tcIsTestoRow(e.tier, id)
           : /test|nebido|enanth|cypion|propion|sustanon/i.test(id);
    });
    rows.sort(function(a,b){ return (a.date||'') < (b.date||'') ? -1 : 1; });
    _tcStoredRows = rows;
    // Group by the two fields the delete actually keys on, which is the whole question.
    var groups = {};
    rows.forEach(function(e){
      var k = (e.cycle_id||'(none)') + '  |  ' + (e.compound_id||'(none)') + '  |  tier=' + (e.tier||'?');
      if (!groups[k]) groups[k] = {n:0, logged:0, first:e.date, last:e.date};
      var g = groups[k];
      g.n++; if (e.logged) g.logged++;
      if (e.date < g.first) g.first = e.date;
      if (e.date > g.last)  g.last  = e.date;
    });
    var txt = rows.length + ' testosterone dose(s) stored from today onward\n\n';
    Object.keys(groups).sort().forEach(function(k){
      var g = groups[k];
      txt += k + '\n    ' + g.n + ' rows, ' + g.logged + ' logged, ' + g.first + ' \u2192 ' + g.last + '\n\n';
    });
    txt += 'The delete targets cycle_id = ' +
           ((typeof _tcTargetCycleId === 'function') ? (_tcTargetCycleId() || '(none)') : '?') + '\n';
    if (out) out.textContent = txt;
  }catch(e){ if (out) out.textContent = 'Error: ' + (e && e.message || e); }
}
function buildStoredRowsCard(){
  var card = document.getElementById('s-stored-card');
  if (!card) return;
  card.innerHTML = '<div style="background:var(--surface);border:1px solid var(--border);border-radius:12px;overflow:hidden;">'
    + sSecHdr('stored','Stored Doses') + sSecBody('stored')
    + '<div style="padding:14px 16px;">'
    + '<div style="font-size:12px;color:var(--muted2);margin-bottom:10px;line-height:1.5">'
    + 'Lists the testosterone doses actually stored from today onward, grouped by the '
    + 'cycle id and compound id a delete keys on. Read-only.</div>'
    + '<button onclick="_tcLoadStoredRows()" style="background:var(--accent);color:#000;border:none;border-radius:8px;padding:8px 18px;font-size:13px;font-weight:600;cursor:pointer;font-family:var(--font-ui);">Load</button>'
    + '<pre id="tc-stored-out" style="white-space:pre-wrap;word-break:break-all;user-select:text;-webkit-user-select:text;background:#0a0a0a;border:1px solid #2a2a2a;border-radius:8px;padding:10px;font-size:11px;line-height:1.45;color:#ccc;max-height:360px;overflow:auto;margin:10px 0 0">Tap Load.</pre>'
    + '</div></div></div>';
}

function _tcCurveLog(){
  // The greyed-out planner does not contribute. Its data is untouched and comes
  // straight back when the switch is flipped, but a planner that is visibly
  // disabled must not be silently driving the curve.
  // THREE KEYS, BECAUSE THERE ARE THREE DIFFERENT QUESTIONS.
  //   _rec     compound|date|injId   — is this the same RECORDED administration?
  //   _claimed compound|date         — does a record already exist for that day?
  //   _plan    compound|date|cycleId — is this the same PLANNED row?
  // One key for all three is what broke: keyed on compound|date alone, the log allowed
  // exactly ONE dose of a compound per day and silently dropped every other. Reported
  // 2026-09-13 — an extra 75 mg Nebido on a day the protocol already had 100 mg never
  // reached the model, so 175 mg went in and the curve integrated 100. Every level,
  // peak and solved recommendation downstream was computed from a dose nobody took.
  var _rec = {}, _claimed = {}, _plan = {}, merged = [];
  function _add(list, isRecord){
    (list || []).forEach(function(e){
      if (!e || !e.date || !(parseDec(e.doseMg) > 0)) return;
      // A past-dated dose that was never ticked is a plan the user did not confirm
      // taking, and is excluded — unchanged. manualLog now CARRIES those rows so the
      // planner and the series card can show the real run (and so editing a series
      // stops deleting them), which is exactly why the exclusion has to be enforced
      // here as well as by the date filters. `unticked` is set only in
      // _tcLoadLogFromStack, from the record's own unlogged past rows.
      if (e.unticked) return;
      // CANONICALISE AT THE KEY. Fixing this only where manualLog is built covers
      // logs built that way and nothing else — a draft pushed by the Add sheet, or
      // an older profile, still carries whatever id it was created with. One
      // injection under two spellings (test_u / nebido) then makes two keys and is
      // counted twice, which is what doubled the forward curve after a save
      // (2026-08-15). Doing it here is the only place that holds for every source.
      var _cid = (typeof _tcCanonCompId === 'function') ? _tcCanonCompId(e.compId) : e.compId;
      var _day = _cid + '|' + e.date;
      if (isRecord) {
        // THE DOSE IS THE DISCRIMINATOR, NOT THE ROW ID.
        // Tempting to key on injId — two stored rows, two injections — but it is wrong:
        // ONE administration is routinely stored TWICE, under the Enhanced tier as
        // test_u and under TRT as nebido, with different ids. Counting both is the
        // doubling that inflated the forward curve on 2026-08-15. Same canonical
        // compound, same day, same amount = one injection recorded more than once.
        // A DIFFERENT amount is a different injection, which is what the 2026-09-13
        // report was: 100 mg from the protocol and an extra 75 mg added by hand.
        // Two genuinely separate shots of the identical amount on one day still
        // collapse; that is the old behaviour and the safe direction when the data
        // cannot tell them apart.
        var _rk = _day + '|d' + parseDec(e.doseMg);
        if (_rec[_rk]) return;
        _rec[_rk] = true;
        _claimed[_day] = true;
      } else {
        // ⚠️ THE RECORD OUTRANKS THE PLAN, on the same compound and day. A logged dose
        // and a leftover unlogged row for it are one administration, and counting both
        // is the doubling this whole function exists to prevent.
        if (_claimed[_day]) return;
        var _pk = _day + '|' + (e.cycleId || '');
        if (_plan[_pk]) return;
        _plan[_pk] = true;
      }
      // Carry the canonical id forward too, so the PK lookup downstream resolves the
      // same ester the key collapsed on — history and protocol rows already do.
      merged.push((e.compId === _cid) ? e : Object.assign({}, e, { compId: _cid }));
    });
  }

  // ── 1. THE PAST, first and outranking everything ───────────────────────────
  // Every checked injection, whatever stack it was filed under. Added before the
  // planners so a recorded event always beats a plan for the same day — including a
  // draft preview, which must be able to change the future without rewriting what
  // already went in. This layer is what was missing entirely in simple mode: the
  // curve was built from the plan and the protocol's future rows, so six weeks of
  // logged TRT contributed nothing (2026-08-07).
  _add(_tcLoggedHistory(), true);

  // ── 2. THE PLAN, which is now only ever the protocol's ────────────────────
  // Phase 6 removed T-Calc's planner. What used to sit here — the simple plan, the
  // manual-log drafts, and the suppression rule that let an unbound plan own its days
  // against the protocol's stored rows — is gone with it. That apparatus existed to
  // reconcile two planners; with one there is nothing to reconcile.
  //
  // Leaving it would have been worse than untidy: the planner mode is still whatever
  // the profile last stored, so a user left on 'simple' would have had an invisible
  // plan driving the curve with no UI to see it or edit it.
  //
  // The curve is now exactly: every logged dose (above) plus the protocol's stored
  // rows (below) — the same two sources Today and the week strip read.

  // ── 3. the protocol's planned future ──────────────────────────────────────
  _add(_tcProtocolInjections(), false);
  merged.sort(function(a,b){ return (a.date||'') < (b.date||'') ? -1 : (a.date||'') > (b.date||'') ? 1 : 0; });
  return merged;
}

// One line under the chart naming the history it rests on: how many checked
// injections, and since when. Loading and failure are stated rather than rendered as
// a quietly-too-low curve.
function _tcHistoryNoteHtml(){
  var box = 'padding:8px 16px 0;font-size:11px;line-height:1.5;';
  if (_tcHistoryState === 'loading' || _tcHistoryState === 'idle')
    return '<div style="' + box + 'color:var(--muted2)">Loading your logged injections…</div>';
  if (_tcHistoryState === 'error')
    return '<div style="' + box + 'color:#e8a020">Could not load your logged injections, so this curve is missing everything you have already taken. ' +
           '<button onclick="_tcFetchHistory(true)" style="background:none;border:none;color:#e8a020;text-decoration:underline;font-size:11px;cursor:pointer;font-family:inherit;padding:0">Retry</button></div>';
  var h = _tcLoggedHistory();
  if (!h.length)
    return '<div style="' + box + 'color:var(--muted2)">No checked injections yet — this curve is your plan only. Tick doses off in Today and they become your history.</div>';
  // COUNT WHAT THE CURVE COUNTS: DISTINCT (compound, date).
  // This was h.length — raw stored rows. _tcCurveLog de-duplicates on (compId|date), so
  // a duplicate row inflated the headline number without moving the curve, and the line
  // stopped describing what it sits under. It also made the number useless for the one
  // comparison it is naturally used for: prod read 22 and staging 25 for schedules the
  // user believed identical, and the gap could have been three real doses or three
  // duplicate rows with no way to tell them apart from the UI.
  var _seenDose = {}, _dupes = 0;
  h.forEach(function(e){
    var k = e.compId + '|' + e.date;
    if (_seenDose[k]) { _dupes++; return; }
    _seenDose[k] = true;
  });
  var _nDoses = Object.keys(_seenDose).length;
  // Duplicate rows do not affect the curve (it de-duplicates), but they are stored data
  // the user may want to clean up, and staying silent about them is what made the two
  // environments impossible to compare. Reported, never auto-deleted — the injection log
  // is the record and every delete is global.
  var _dupHtml = _dupes ? ' <span style="color:#e8a020">' + _dupes + ' duplicate row' +
    (_dupes === 1 ? '' : 's') + ' on days already recorded — counted once here, and ' +
    (_dupes === 1 ? 'it does' : 'they do') + ' not affect the curve.</span>' : '';
  var first = h[0].date;
  var d = parseLocalDate(first);
  // Doses scheduled in the past and never ticked are NOT counted — that is the rule.
  // Say so, in the same breath as the count, and name the dates. Silence here is what
  // made a gap read as a low number instead of as missing data (the same reason this
  // line states what it stands on at all).
  var _sk = _tcSkippedVisible().filter(function(e){ return (e.date || '') >= first; });
  var _skHtml = '';
  if (_sk.length) {
    var _skDates = _sk.slice(-3).map(function(e){
      var _d2 = parseLocalDate(e.date);
      return _d2 && !isNaN(_d2.getTime()) ? fmtDate(_d2) : _esc(e.date);
    }).join(', ');
    _skHtml = ' <span style="color:#e8a020">' + _sk.length + ' scheduled dose' +
      (_sk.length === 1 ? ' was' : 's were') + ' never ticked (' +
      (_sk.length > 3 ? 'latest ' : '') + _skDates + ')' +
      ', so ' + (_sk.length === 1 ? 'it is' : 'they are') + ' not in this curve. ' +
      'Tick them in Today if you took them.</span>';
  }
  return '<div style="' + box + 'color:var(--muted2)">Built on <strong style="color:var(--text)">' + _nDoses +
         ' checked injection' + (_nDoses === 1 ? '' : 's') + '</strong> since ' +
         (d && !isNaN(d.getTime()) ? fmtDate(d) : _esc(first)) + ', plus the plan ahead.' +
         _dupHtml + _skHtml + '</div>';
}

// How many entries in the curve came from a planned protocol rather than the log.
function _tcProtocolCount(){
  return _tcCurveLog().filter(function(e){ return e.source === 'protocol'; }).length;
}

function _tcOpenManualLog() {
  var log   = _tcp.manualLog || [];
  var comps = _tcManualComps();
  var iSty  = 'background:#0a0a0a;border:1px solid #2a2a2a;border-radius:6px;padding:7px 10px;color:#ccc;font-size:13px;font-family:inherit;outline:none;box-sizing:border-box';

  var html = '<div id="tc-log-overlay" onclick="if(event.target===this)_tcCloseManualLog()" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.92);backdrop-filter:blur(16px);overflow-y:auto;-webkit-overflow-scrolling:touch">' +
    '<div style="max-width:480px;margin:0 auto;padding:16px 16px 60px">';

  html += '<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 0 24px">' +
    '<div>' +
      '<div style="font-size:11px;color:#444;letter-spacing:2px;font-weight:700;margin-bottom:4px">T-CALC</div>' +
      '<div style="font-size:22px;font-weight:900;color:#fff;letter-spacing:0.5px">INJECTION LOG</div>' +
      '<div style="font-size:12px;color:#444;margin-top:4px">' + log.length + ' injection' + (log.length === 1 ? '' : 's') + ' logged</div>' +
    '</div>' +
    '<button onclick="_tcCloseManualLog()" style="background:#111;border:1px solid #333;border-radius:10px;color:#777;font-size:24px;cursor:pointer;padding:4px 14px;line-height:1;font-family:inherit">×</button>' +
  '</div>';

  if (log.length > 0) {
    html += '<div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px">';
    log.forEach(function(entry, idx) {
      var cd = _tcCompInfo(entry.compId || (comps[0] || 'topical'));
      var compSelect = '<select onchange="_tcSetManualField(' + idx + ',\'compId\',this.value)" style="' + iSty + ';flex:1;min-width:0">';
      comps.forEach(function(id) {
        var n = _tcCompInfo(id).name;
        compSelect += '<option value="' + _esc(id) + '"' + (entry.compId === id ? ' selected' : '') + '>' + _esc(n) + '</option>';
      });
      compSelect += '</select>';

      html += '<div style="background:#0d0d0d;border:1px solid #1e1e1e;border-radius:12px;padding:12px">' +
        '<div style="display:flex;align-items:center;gap:8px;margin-bottom:10px">' +
          '<span style="width:8px;height:8px;border-radius:50%;background:' + cd.dot + ';display:inline-block;flex-shrink:0"></span>' +
          compSelect +
          '<button onclick="_tcConfirmRemove(' + idx + ')" style="background:none;border:none;color:#444;font-size:18px;cursor:pointer;padding:0;flex-shrink:0;line-height:1">✕</button>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">' +
          '<div style="min-width:0"><div style="font-size:9px;color:#444;letter-spacing:1.2px;font-weight:700;margin-bottom:5px">DOSE (mg)</div>' +
          '<input type="text" inputmode="decimal" value="' + _esc(String(entry.doseMg || '')) + '" placeholder="e.g. 100" onchange="_tcSetManualField(' + idx + ',\'doseMg\',+this.value)" style="' + iSty + ';width:100%"></div>' +
          '<div style="min-width:0"><div style="font-size:9px;color:#444;letter-spacing:1.2px;font-weight:700;margin-bottom:5px">DATE</div>' +
          '<input type="date" value="' + _esc(entry.date || '') + '" onchange="_tcSetManualField(' + idx + ',\'date\',this.value)" style="' + iSty + ';width:100%"></div>' +
        '</div>' +
      '</div>';
    });
    html += '</div>';
  } else {
    html += '<div style="text-align:center;padding:32px 0;color:#444;font-size:13px">No injections logged yet.<br><span style="font-size:12px;color:#2a2a2a">Tap + ADD INJECTION to start.</span></div>';
  }

  // Injections the curve is using that came from a planned TRT protocol rather than
  // this log. They are NOT listed as editable rows — the protocol owns them, and
  // editing them here would fork the two. Surfaced so the curve never contains
  // doses the user cannot account for.
  var _protoN = _tcProtocolCount();
  if (_protoN > 0) {
    html += '<div style="background:rgba(102,136,204,0.08);border:1px solid rgba(102,136,204,0.25);border-radius:10px;padding:11px 13px;margin-bottom:12px">' +
      '<div style="font-size:12px;color:#6688cc;font-weight:600">+ ' + _protoN + ' injection' + (_protoN === 1 ? '' : 's') + ' from your TRT protocol</div>' +
      '<div style="font-size:11px;color:var(--muted2);margin-top:3px;line-height:1.45">Included in the curve below. Edit them in Protocols — a dose you log here for the same compound and day overrides the plan.</div>' +
    '</div>';
  }

  // The "+ ADD INJECTION" button that stood here called _tcAddManualEntry, removed with
  // the Add sheet on 2026-08-20. This editor is itself unreachable (see the note above
  // _tcOpenManualLog); leaving a button pointing at a deleted function would be the
  // dmWhere shape all over again.

  var validLog = _tcCurveLog();
  if (validLog.length > 0) {
    html += '<div style="background:#0a0a0a;border:1px solid #1e1e1e;border-radius:14px;padding:14px">' +
      '<div style="font-size:10px;color:#444;letter-spacing:1.8px;font-weight:700;margin-bottom:10px">PLASMA CURVE</div>' +
      '<canvas id="tc-manual-chart" style="width:100%;display:block;"></canvas>' +
    '</div>';
  }

  html += '</div></div>';

  var existing = document.getElementById('tc-log-overlay');
  if (existing) existing.remove();
  var tmp = document.createElement('div');
  tmp.innerHTML = html;
  document.body.appendChild(tmp.firstChild);

  if (validLog.length > 0) {
    requestAnimationFrame(function() { _tcDrawManualChart('tc-manual-chart', validLog); });
  }
}

function _tcCloseManualLog() {
  var el = document.getElementById('tc-log-overlay');
  if (el) el.remove();
}

var _tcAddSheet = null;

// RECORD ENTRY, NOT PLANNING (Phase 6). The Add sheet is the only way to enter a dose
// that was already taken — the mid-cycle onboarding path — so it survives the planner's
// removal with its future half closed off: the date cannot be set past today, and the
// heading says what the sheet is for.









// Back-fill: turn past-dated additions into REAL logged injection records.
//
// The mirror of the delete bug (2026-08-07). manualLog became a cache, so pushing a
// past-dated row into it and calling buildTCalc() rebuilt the cache from the backend
// and the row vanished — and _tcSyncLogToBackend only writes entries from TODAY
// forward, so nothing persisted it either. Adding a past injection was a no-op.
//
// This is the same thing T-History's "+ Log a past injection" has always done
// (savePastInjection in tab-thist.js): POST a record with logged:true, which is what
// makes it the past. The body shape is kept identical to that one so both back-fill
// paths produce indistinguishable rows.
//
// cycle_id: the bound stack's when there is one, so the dose also shows in Today and
// the week strip. With no stack bound there is nothing to attach it to and it falls
// back to 'manual' — the namespace refreshInjectionsCache renders unconditionally and
// which tab-thist.js already writes for exactly this case.



// RECORD ENTRY SURVIVES; PLANNING DOES NOT (Phase 5).
// The Add sheet does two different things through one button: dates already gone by are
// doses the user says they TOOK (records), and dates ahead are a PLAN. Phase 5 removed
// T-Calc's planning, but removing record entry with it would take away the only way to
// log a past dose — the mid-cycle onboarding path — and §8 of the plan has not yet
// settled where that lives. So the past half still writes, and the future half is
// refused, naming where planning went.


function _tcConfirmRemove(idx) {
  var ex = document.getElementById('tc-del-confirm');
  if (ex) ex.remove();
  // THE "DELETE ALL N IN SERIES" BRANCH IS GONE (Phase 8, 2026-08-20). Its button
  // called _tcRemoveSeries, which Phase 6 deleted with the rest of the series
  // machinery — so the more destructive of the two choices was a ReferenceError,
  // and the sheet offered it in red as the primary action. Only the fact that this
  // whole editor is unreachable kept anyone from pressing it.
  //
  // Not rebuilt: a run of doses belongs to a protocol now, and Plan ▸ Compounds is
  // where one is shortened or removed. What is left here deletes the one entry the
  // user pointed at, which is the part that still works and still means something.
  var d = document.createElement('div');
  d.id = 'tc-del-confirm';
  d.style.cssText = 'position:fixed;inset:0;background:#000c;z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px';
  d.innerHTML =
    '<div style="background:#141414;border:1px solid #2a2a2a;border-radius:16px;padding:24px;max-width:300px;width:100%;text-align:center">' +
      '<div style="font-size:13px;color:var(--accent);font-weight:700;letter-spacing:0.5px;margin-bottom:6px">Delete this injection?</div>' +
      '<div style="font-size:12px;color:#555;margin-bottom:20px">This cannot be undone.</div>' +
      '<div style="display:flex;gap:10px">' +
      '<button onclick="document.getElementById(\'tc-del-confirm\').remove()" style="flex:1;background:#1a1a1a;border:1px solid #2a2a2a;border-radius:10px;color:#888;font-size:13px;font-weight:700;padding:12px;cursor:pointer;font-family:inherit">Cancel</button>' +
      '<button onclick="document.getElementById(\'tc-del-confirm\').remove();_tcRemoveManualEntry(' + idx + ')" style="flex:1;background:var(--accent);border:none;border-radius:10px;color:#000;font-size:13px;font-weight:700;padding:12px;cursor:pointer;font-family:inherit">Delete</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(d);
}

// ── Deleting a row has to reach the stored injection ─────────────────────────
// manualLog stopped being a store on 2026-08-07 and became a cache rebuilt from the
// logged history on every render. Splicing it and calling buildTCalc() therefore
// deleted nothing: the row came straight back from injections.json, and
// _tcSyncLogToBackend only ever rewrites entries from TODAY forward, so a past dose
// was never reachable at all. Reported the same day — a test 1000 mg Nebido on 5 July
// that could not be removed and was distorting the whole curve.
//
// A row carrying injId IS a stored injection: delete the record. Everything else is
// a profile-only row and keeps the old local behaviour.
// Moved into inj-writer.js as injDeleteOne (Phase 8 follow-up, 2026-08-20): it was the
// last injection DELETE issued outside that module. One module owns every write.
async function _tcDeleteStoredInjection(injId) {
  if (typeof authHeaders !== 'function') return false;
  return injDeleteOne(injId, 'tcDelInj');
}

async function _tcRemoveManualEntry(idx) {
  if (!_tcp.manualLog) return;
  var row = _tcp.manualLog[idx];
  if (!row) return;
  if (row.injId) {
    // Reaches the backend, so it is gone from every device — say so first.
    if (typeof confirmGlobalDelete === 'function' &&
        !confirmGlobalDelete('this ' + (row.doseMg ? row.doseMg + ' mg ' : '') + 'injection on ' + row.date)) return;
    if (!await _tcDeleteStoredInjection(row.injId)) { buildTCalc(); return; }
    await _tcFetchHistory(true);                                  // re-read; do not guess
    if (typeof refreshInjectionsCache === 'function') await refreshInjectionsCache();
    _tcLoadLogFromStack();
    buildTCalc();
    if (typeof buildToday === 'function') buildToday();
    if (typeof buildWeekStrip === 'function') buildWeekStrip();
    return;
  }
  _tcp.manualLog.splice(idx, 1);
  _tcSaveProfile();
  buildTCalc();
  // The _tcSyncLogToBackend() call that stood here went with the function (Phase 8):
  // rewriting the record from manualLog is the protocol's job now.
}







function _tcSetChartZoom(z) {
  _tcChartZoom = z;
  _tcChartPanOffset = 0;
  var validLog = _tcCurveLog();
  _tcDrawManualChart('tc-main-chart', validLog, z);
  _tcAttachPanListeners(document.getElementById('tc-main-chart'));
  TC_ZOOM_LEVELS.forEach(function(zz) {
    var btn = document.getElementById('tc-zoom-' + zz);
    if (!btn) return;
    btn.style.background   = zz === z ? 'rgba(102,136,204,0.25)' : 'none';
    btn.style.color        = zz === z ? '#6688cc' : 'var(--muted2)';
    btn.style.borderColor  = zz === z ? '#6688cc66' : 'var(--border)';
  });
}

// Steady-state average reference line — shown by default, hideable via the chart
// checkbox. Read the raw flag (getData's `|| default` would turn a stored false
// back into true, so check the string directly). Default = shown.
// ── Whole-view tail trim ──────────────────────────────────────────────────────
// A plan that ends washes back toward the anchor and then sits there for months.
// On Whole that flat run ate most of the width.
//
// ⚠️ TWO CRITERIA HAVE FAILED HERE. Do not reach for a third without measuring.
//
// 1. "last day the curve is >= the anchor" — could never fire, for anyone. The
//    model's endogenous baseline IS the anchor, so the curve approaches it from
//    above and never crosses. Every day passed; nothing was ever trimmed.
//
// 2. "last day the curve is >10% above the anchor" — fired, but nowhere near
//    far enough on a long ester. Measured on the reported case (nebido, washout
//    sized from its 75-day high-end half-life, totalDays 472): it cut at day 414,
//    14 Aug 2027, still months of dead flat. Landing on the wanted date needed a
//    ~50% tolerance, which is not a defensible reading of "close to the last lab"
//    and would savage a short ester, whose curve really does reach the anchor.
//
// The mistake both share is measuring PROXIMITY to a number. What makes the tail
// dead is that nothing is HAPPENING in it. So measure that instead: the curve is
// done when the next 30 days barely move it, relative to its own full range. That
// is scale-free — it reads the same on a propionate plan and a nebido depot — and
// it needs no assumption about where the curve eventually lands.
//
// Nothing is discarded: this sets the WINDOW, and Whole pans out to totalDays.
var TC_FLAT_WINDOW = 30;    // days to look ahead
var TC_FLAT_FRAC   = 0.02;  // of (peak - final). 2% over 30 days on the reported
                            // case cuts at day 216, 28 Jan 2027 — the ask was
                            // "anything around 1 Feb". 3% cuts to 19 Dec, which
                            // eats the washout itself; 1% only reaches 13 Apr.

// valueAt(t) → free T on day t. floorDay: a day the window must always reach (the
// last injection) so the plan can never be trimmed away, and so the scan starts
// after dosing stops — a mid-plan steady plateau is also "flat" and would
// otherwise cut the protocol in half.
function _tcSettleDay(valueAt, totalDays, floorDay) {
  if (!(totalDays > 0)) return totalDays;
  var peak = 0, peakDay = 0, t;
  for (t = 0; t <= totalDays; t++) { var vv = valueAt(t); if (vv > peak) { peak = vv; peakDay = t; } }
  var range = peak - valueAt(totalDays);
  if (!(range > 0)) return totalDays;            // nothing rises and falls — nothing to trim
  var thresh = range * TC_FLAT_FRAC;
  var from = (floorDay > 0) ? floorDay : peakDay;
  from = Math.max(0, Math.min(totalDays, from));
  for (t = from; t <= totalDays; t++) {
    var ahead = valueAt(Math.min(totalDays, t + TC_FLAT_WINDOW));
    if (Math.abs(valueAt(t) - ahead) < thresh) return Math.max(1, Math.min(totalDays, t));
  }
  return totalDays;
}

// ── PER-ESTER ATTRIBUTION ───────────────────────────────────────────────────
// Henrik, 2026-09-09: "T-calc curve needs to show attribution from different esters
// when more than one is used for the total free T curve."
//
// Contrasting palette, deliberately NOT each compound's own `dot`. Two testosterone
// esters are the same class of drug and carry near-identical dots — fine on a list
// row, useless for telling two overlaid lines apart on one chart, and the ask was
// explicitly for contrasting colours.
var _TC_ATTR_COLORS = ['#6ea8fe', '#ff7eb6', '#c77dff', '#ffd166', '#7ee0c0', '#f4845f'];
var _TC_ATTR_ENDOG_ID = '__endog__';
var _TC_ATTR_ENDOG_COLOR = '#8891a5';   // recessive grey: own production is context, not a dose

function _tcAttrKey(id) { return 'tc-attr-' + id; }
function _tcAttrVisible(id) {
  // Own production defaults to HIDDEN: on any loaded protocol it sits flat on the floor
  // (under 2% of the total), so it is clutter rather than information. The row stays in
  // the legend — it is what makes the lines reconcile with the curve, and it is the only
  // place shutdown and recovery would ever be visible — but you have to ask for it.
  var onByDefault = (id !== _TC_ATTR_ENDOG_ID);
  try {
    var v = localStorage.getItem(_tcAttrKey(id));
    return onByDefault ? (v !== 'false') : (v === 'true');
  } catch (e) { return onByDefault; }
}
function _tcToggleAttr(id, el) {
  var v = el ? !!el.checked : !_tcAttrVisible(id);
  setData(_tcAttrKey(id), v);
  if (typeof pushPepSettingsToAgent === 'function') {
    var _pp = {}; _pp[_tcAttrKey(id)] = v; pushPepSettingsToAgent(_pp);
  }
  _tcDrawManualChart('tc-main-chart', _tcCurveLog(), _tcChartZoom);
}

// The compounds the attribution will split the curve into, in the order they first
// appear in the log. Derived from the LOG, not from a run of the model, so the legend
// and the chart cannot list different esters — but it is the same set _tcFreeTSeries
// keys byComp by, and a test holds those two in step.
// Fewer than two compounds → no attribution: with one ester its line is the total
// curve less a flat baseline, which says nothing and just clutters the plot.
function _tcAttrCompIds(log) {
  var seen = {}, ids = [];
  (log || []).slice().sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; })
    .forEach(function(e) {
      if (!e || !e.compId || seen[e.compId]) return;
      seen[e.compId] = 1; ids.push(e.compId);
    });
  return ids.length >= 2 ? ids : [];
}

// Legend rows: one per compound, plus own production. Own production is included
// because without it the lines visibly fail to sum to the total curve — one chart
// showing two irreconcilable accounts of the same quantity, which is the thing
// CLAUDE.md's ONE NUMBER, ONE SOURCE rule exists to prevent.
function _tcAttrRows(log) {
  var ids = _tcAttrCompIds(log);
  if (!ids.length) return [];
  var rows = ids.map(function(id, i) {
    return { id: id, label: (_tcCompInfo(id).name || id),
             color: _TC_ATTR_COLORS[i % _TC_ATTR_COLORS.length] };
  });
  if (TCALC_ENDOG_T_MGD > 0) {
    rows.push({ id: _TC_ATTR_ENDOG_ID, label: 'Own production', color: _TC_ATTR_ENDOG_COLOR });
  }
  return rows;
}

// ── WHAT WAS ON BOARD AT A BLOOD DRAW — DERIVED, NEVER ASKED ────────────────
// Henrik, 2026-09-16: "App knows exactly how much testosterone I been taking, and the
// current ramp up is impossible for an end user to just say a weekly dosage, its a
// combination of slow Test U already injected and the ramp up using Test E. The app
// needs to answer this question NOT the user."
//
// `dose_at_bw` was a typed number in mg/week, and during an ester transition there is no
// such number to type. On 15 Sep 2026 the honest answer was "a decaying undecanoate
// depot injected weeks ago, plus a ramping enanthate schedule" — no weekly figure
// describes that. Asking for one gets a guess or a blank, and that draw carried null,
// which is the field that turns a measurement into a calibration.
//
// The record already holds every logged injection and the model already integrates them.
// This reads the answer out of the same series the curve is drawn from, so the number in
// Labs and the number under the chart cannot disagree.
//
// ⚠️ THE UNIT IS mg TESTOSTERONE PER DAY, NOT mg OF ESTER PER WEEK. Esters carry
// different testosterone mass fractions — undecanoate 0.6315, enanthate 0.7199 — so
// adding their milligrams together adds two different substances and lands between the
// two answers, wrong for both. The appearance rate is what the model actually works in
// (`total[]`), and it is the same number whichever ester delivered it. A mg/week figure
// is offered alongside it as mg of TESTOSTERONE per week, which is a conversion of the
// rate and not a prescription: it is not the mg of ester to draw up.
//
// ENDOGENOUS PRODUCTION IS EXCLUDED. "What dose were you on" asks about administered
// drug. The model's own-production term is a separate line, already reported separately
// by the attribution chart, and folding it in here would inflate the denominator of
// every dose-response figure computed from this.
var _TC_RATE_MEMO = null;
function _tcRateAtDate(dateStr) {
  if (!dateStr) return null;
  var log = (typeof _tcCurveLog === 'function') ? _tcCurveLog() : null;
  if (!log || !log.length) return null;
  // Memoised on the shape of the log, because Labs asks this once per row and the
  // series is the same for all of them. Any change to the record changes the key.
  var sig = log.length + '|' + log[0].date + '|' + log[log.length - 1].date;
  if (!_TC_RATE_MEMO || _TC_RATE_MEMO.sig !== sig) {
    var sorted = log.slice().sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var S = null;
    try { S = _tcFreeTSeries(sorted, {}); } catch (e) { return null; }
    if (!S || !S.byComp) return null;
    _TC_RATE_MEMO = { sig: sig, S: S, rows: _tcAttrRows(sorted) };
  }
  var S = _TC_RATE_MEMO.S;
  // Local noon on both sides — see the note at the top of _tcFreeTSeries. Mixing a bare
  // new Date('YYYY-MM-DD') (UTC midnight) with this series' local-noon origin leaves a
  // half-day remainder that Math.round promotes to a whole day, and the draw reads the
  // rate from the day next to the one it happened on.
  var t = Math.round((new Date(dateStr + 'T12:00:00').getTime() - S.firstDate.getTime()) / 86400000);
  if (!(t >= 0) || t > S.totalDays) return null;     // outside what the record covers
  var parts = [], drug = 0;
  (_TC_RATE_MEMO.rows || []).forEach(function(r) {
    if (r.id === _TC_ATTR_ENDOG_ID) return;
    var arr = S.byComp[r.id];
    if (!arr) return;
    var v = arr[t] || 0;
    if (!(v > 0)) return;
    drug += v;
    parts.push({ id: r.id, label: r.label, mgPerDay: v });
  });
  parts.sort(function(a, b){ return b.mgPerDay - a.mgPerDay; });
  if (drug > 0) parts.forEach(function(p){ p.pct = Math.round(100 * p.mgPerDay / drug); });
  return { date: dateStr, mgPerDay: drug, mgPerWeek: drug * 7, parts: parts,
           endogMgPerDay: (S.endog && S.endog[t]) || 0 };
}
// One sentence for the surfaces that show it. Names the esters when more than one is on
// board, because "78 mg/wk" during a transition hides the thing that makes it hard.
function _tcRateLabel(r) {
  if (!r) return '';
  if (!(r.mgPerDay > 0)) return 'nothing on board';
  var head = Math.round(r.mgPerWeek) + ' mg/wk T';
  if (r.parts.length < 2) return head;
  return head + ' (' + r.parts.map(function(p){ return p.label + ' ' + p.pct + '%'; }).join(', ') + ')';
}

// Split the PLOTTED free-T curve into one line per component.
//
// EXACT, not an approximation. At each day the model turns a single appearance rate
// into pmol/L with one factor — calFT_arr[t] — so multiplying each component's share
// of that rate by the SAME factor gives lines that sum to the total curve at every
// point, by construction.
//
// WHAT IT IS NOT: "what this ester would give you on its own". That factor is set by
// everything on board (SHBG suppression, the solved baseline, HPTA suppression of own
// production), so dropping one ester would move the others' lines. Each line is that
// ester's share of the level you actually have, in this stack.
function _tcAttrSeries(S, log) {
  if (!S || !S.byComp) return [];
  var rows = _tcAttrRows(log || S.sorted);
  if (!rows.length) return [];
  var out = [];
  rows.forEach(function(r) {
    var arr = (r.id === _TC_ATTR_ENDOG_ID) ? S.endog : S.byComp[r.id];
    if (!arr) return;
    out.push({ id: r.id, label: r.label, color: r.color, rate: arr });
  });
  return out;
}

function _tcShowAvg() {
  try { return localStorage.getItem('tc-avg-line') !== 'false'; } catch (e) { return true; }
}
function _tcToggleAvgLine(el) {
  var v = el ? !!el.checked : !_tcShowAvg();
  setData('tc-avg-line', v);
  if (typeof pushPepSettingsToAgent === 'function') pushPepSettingsToAgent({ 'tc-avg-line': v });
  var validLog = _tcCurveLog();
  _tcDrawManualChart('tc-main-chart', validLog, _tcChartZoom);
}

// Estradiol prediction is OFF by default: the card and the chart's E2 overlay both
// read this. A missing/other value means hidden; only an explicit 'true' shows it.
function _tcShowE2() {
  try { return localStorage.getItem('tc-show-e2') === 'true'; } catch (e) { return false; }
}
function _tcToggleE2(el) {
  var v = el ? !!el.checked : !_tcShowE2();
  setData('tc-show-e2', v);
  if (typeof pushPepSettingsToAgent === 'function') pushPepSettingsToAgent({ 'tc-show-e2': v });
  // Toggle the card in place (no rebuild → the view does not shift) and redraw the
  // chart so its E2 overlay appears or disappears.
  if (typeof document !== 'undefined') {
    var wrap = document.getElementById('tc-e2-card-wrap');
    if (wrap) wrap.style.display = v ? '' : 'none';
  }
  var validLog = _tcCurveLog();
  _tcDrawManualChart('tc-main-chart', validLog, _tcChartZoom);
}

function _tcAttachPanListeners(canvas) {
  if (!canvas) return;
  if (canvas._tcTouchStart) {
    canvas.removeEventListener('touchstart', canvas._tcTouchStart);
    canvas.removeEventListener('touchmove', canvas._tcTouchMove);
    canvas.removeEventListener('touchend', canvas._tcTouchEnd);
    canvas.removeEventListener('mousedown', canvas._tcMouseDown);
    canvas.removeEventListener('mousemove', canvas._tcMouseMove);
    canvas.removeEventListener('mouseup', canvas._tcMouseEnd);
    canvas._tcTouchStart = null;
  }
  var state = canvas._tcPanState;
  if (!state || (state.zoom === 'whole' && !state.canPan)) { canvas.style.cursor = ''; canvas.style.touchAction = ''; return; }
  canvas.style.cursor = 'grab';
  canvas.style.touchAction = 'pan-y';
  var _pDX = null, _pDY = null, _pOff = null;
  canvas._tcTouchStart = function(e) {
    var t = e.touches ? e.touches[0] : e;
    _pDX = t.clientX; _pDY = t.clientY; _pOff = _tcChartPanOffset;
  };
  canvas._tcTouchMove = function(e) {
    if (_pDX === null) return;
    var t = e.touches ? e.touches[0] : e;
    var dx = t.clientX - _pDX, dy = t.clientY - (_pDY || 0);
    if (e.touches && Math.abs(dx) <= Math.abs(dy)) return;
    if (e.preventDefault) e.preventDefault();
    var s = canvas._tcPanState || state;
    _tcChartPanOffset = _pOff - dx * ((s.xEnd - s.xStart) / (s.cW || 250));
    // Redraw from the LIVE planner's schedule. This used to filter _tcp.manualLog, which
    // is empty whenever the simple planner is the live one — so dragging redrew an empty
    // chart and the curve simply would not pan. Same mistake as the curve gate in
    // buildTCalc; _tcCurveLog() is the single source both must use.
    _tcDrawManualChart(canvas.id, _tcCurveLog(), _tcChartZoom);
  };
  canvas._tcTouchEnd = function() { _pDX = null; };
  canvas._tcMouseDown = canvas._tcTouchStart;
  canvas._tcMouseMove = function(e) { if (e.buttons & 1) canvas._tcTouchMove(e); };
  canvas._tcMouseEnd = canvas._tcTouchEnd;
  canvas.addEventListener('touchstart', canvas._tcTouchStart, {passive: true});
  canvas.addEventListener('touchmove', canvas._tcTouchMove, {passive: false});
  canvas.addEventListener('touchend', canvas._tcTouchEnd);
  canvas.addEventListener('mousedown', canvas._tcMouseDown);
  canvas.addEventListener('mousemove', canvas._tcMouseMove);
  canvas.addEventListener('mouseup', canvas._tcMouseEnd);
}




function _tcSetManualField(idx, field, val) {
  if (!_tcp.manualLog || !_tcp.manualLog[idx]) return;
  _tcp.manualLog[idx][field] = val;
  _tcSaveProfile();
  // Both branches used to end in _tcSyncLogToBackend(), deleted in Phase 8:
  // rewriting the record from manualLog is the protocol's job now. Editing here
  // moves the profile and the drawing, and nothing else.
  if (field === 'compId') {
    buildTCalc();
  } else {
    var validLog = _tcCurveLog();
    if (validLog.length > 0 && document.getElementById('tc-main-chart')) {
      _tcDrawManualChart('tc-main-chart', validLog, _tcChartZoom);
    } else {
      buildTCalc();
    }
  }
}

// Toggle bloodwork panel open/closed
function _tcToggleBw() {
  _tcBwOpen = !_tcBwOpen;
  buildTCalc();
}

// ── Bloodwork backend functions ───────────────────────────────────────────────

// ── THE ONE RULE FOR "WHICH DRAW CALIBRATES" ─────────────────────────────
// Rows that carry a usable reading (free T or total T) and are not dated in the future,
// newest first. A pending draw (Log Draw, results not back yet) carries no values and is
// never one of them. Every surface that asks "what is the latest blood test" for the
// curve reads this, so the curve and the notes about the curve cannot disagree.
function _tcCalibratingEntries(entries) {
  var _n = new Date();
  var today = _n.getFullYear() + '-' + String(_n.getMonth() + 1).padStart(2, '0') + '-' +
    String(_n.getDate()).padStart(2, '0');
  return (entries || []).filter(function(e){
    return e && e.date && e.date <= today &&
      (parseDec(e.free_t) > 0 || parseDec(e.total_t) > 0);
  }).sort(function(a, b){ return a.date === b.date ? 0 : (b.date < a.date ? -1 : 1); });
}

// The "how well is this curve calibrated" note. Pure: entries + plan start date in,
// note text (or null) out. Pending draws are not blood tests yet, so they neither count
// as a draw nor date the calibration.
function _tcCalibrationNote(entries, startDate) {
  var cal = _tcCalibratingEntries(entries);
  if (!cal.length)
    return 'No bloodwork on file, so the curve is scaled from a population '
      +'estimate for your age rather than from a measurement. Levels are indicative; '
      +'add a draw and the whole plan re-scales to it.';
  var latest = cal[0];
  var ageD = Math.round((new Date(startDate+'T12:00:00')-new Date(latest.date+'T12:00:00'))/86400000);
  var msgs = [];
  if (cal.length === 1) msgs.push('one draw');
  if (ageD >= 56) msgs.push('taken '+ageD+' days before this plan starts');
  if (!msgs.length) return null;
  return 'Calibrated on '+msgs.join(', ')+'. The whole curve is scaled off that '
    +'single point, so treat the absolute levels as approximate — the SHAPE of the '
    +'ramp is far more reliable than the numbers on it. A more recent draw tightens '
    +'every figure here.';
}

async function _tcFetchBwEntries() {
  var h = (typeof authHeaders==='function') ? authHeaders() : null;
  if (!h) { _tcBwEntries = []; _tcBwLoading = false; buildTCalc(); return; }
  try {
    var r = await fetch(AGENT_URL + '/bloodwork', {headers: h});
    var _bw = r.ok ? (await r.json()) : [];
    // A payload that is not a list is not bloodwork. Assigning it straight through threw
    // on the sort below and took the whole tab's build with it — the calibration source
    // failing should degrade to "no bloodwork", which the curve already handles.
    _tcBwEntries = Array.isArray(_bw) ? _bw : (_bw && Array.isArray(_bw.entries) ? _bw.entries : []);
  } catch(_e) { _tcBwEntries = []; }
  // ⚠️ A COMPARATOR THAT NEVER RETURNS 0 DECIDES TIES BY ACCIDENT.
  // This returned 1 for two entries on the SAME date — "a goes after b" — so the order
  // of same-day draws came out of whichever algorithm the engine picked for that array
  // length, not out of the data. Henrik has two entries dated 2026-09-15: one carrying
  // free T 634 and one carrying no marker values at all. On his three rows the blank one
  // sorted to the front.
  _tcBwEntries.sort(function(a,b){
    var da=a.date||'', db=b.date||'';
    return da===db ? 0 : (db < da ? -1 : 1);
  });
  // ── THE DATE AND THE VALUE MUST COME FROM THE SAME ROW ──────────────────
  // Henrik, 2026-09-18, on a blank 15 Sep row sitting beside a real one: "Remove the
  // blank rows, most likely a leftover from the bug."
  //
  // They are, and deleting them is right — but the reason a blank row MATTERS is this
  // line, and that is a bug on its own. The calibration anchor was chosen by two
  // different rules: _bwAnchorDate (below) walks the list for the newest entry that
  // actually carries a value, while this took _tcBwEntries[0] whatever it held. With a
  // blank row at the front the two disagree — the anchor DATE moves to the new draw
  // while `if (latest.free_t != null)` declines to update the VALUE, so the curve is
  // calibrated as "the old free T was measured on the new date". Anchored on 15 Sep at
  // whatever _tcp still held rather than at the 634 that was actually drawn, every level
  // on the plot is wrong by that ratio, and nothing on screen says so.
  //
  // One rule now: the newest row carrying a usable reading. A blank row cannot become
  // the calibration source, whether it is deleted or not.
  // ⚠️ AND THE SAME DATE FILTER _bwAnchorDate APPLIES, or the split comes back the
  // other way round. A level cannot have been measured on a day that has not happened,
  // so a future-dated draw is not a measurement yet; _bwAnchorDate skips it, and a
  // `latest` that did not would feed the curve a value from a row the anchor refused.
  var latest = _tcCalibratingEntries(_tcBwEntries)[0] || null;
  if (latest) {
    if (latest.total_t    != null) _tcp.totalT         = String(latest.total_t);
    if (latest.shbg       != null) _tcp.shbg           = String(latest.shbg);
    if (latest.free_t     != null) _tcp.measuredFT     = String(latest.free_t);
    // ⚠️ DERIVED FIRST, TYPED ONLY AS A FALLBACK. The record knows what was on board;
    // a typed mg/week is at best a summary of it and during an ester transition is not
    // expressible at all. Guarded because this runs on the bloodwork fetch, which can
    // land before the injection history the rate is computed from — when it does,
    // _tcRateAtDate returns null and the stored value still applies.
    var _dr = (typeof _tcRateAtDate === 'function') ? _tcRateAtDate(latest.date) : null;
    if (_dr && _dr.mgPerDay > 0)        _tcp.currentDoseMgWk = String(Math.round(_dr.mgPerWeek));
    else if (latest.dose_at_bw != null) _tcp.currentDoseMgWk = String(latest.dose_at_bw);
  }
  _tcBwLoading = false;
  buildTCalc();
  // Vitamin D recommendation in the Supplements tab reads from bloodwork too.
  if (typeof buildSupplements === 'function' && typeof _currentTab !== 'undefined' && _currentTab === 'supplements') buildSupplements();
}


// Age→free-T reference midpoint (pmol/L) used when no measured free T is entered.
// The table is reference DATA and lives in the backend (/systemic-interactions →
// ftBaseline); we only hold it here once fetched. Returns 0 (neutral) until it loads
// so no population numbers are ever hardcoded in the frontend.
function _tcDefaultFT(birthYear) {
  var b = _tcFtBaseline;
  if (!b || !b.bands) return 0;
  if (!birthYear) return b.default || 0;
  var age = new Date().getFullYear() - birthYear;
  for (var i = 0; i < b.bands.length; i++) {
    if (age <= b.bands[i].max_age) return b.bands[i].value;
  }
  return b.bands[b.bands.length - 1].value;
}

// ── ESTRADIOL (E2) PREDICTION ────────────────────────────────────────────────
// Predicts serum E2 from the SAME modelled total-T curve the free-T model uses, so
// there is one pharmacology and the two never disagree. The shape is sourced
// (Lakshman 2010, in-vivo aromatase Km 1.83 nM, saturable Michaelis-Menten); the
// SCALE (Vmax) is solved from the user's own paired total-T + E2 draw and is NEVER
// hardcoded. With no paired draw, a band is returned instead of a line. An aromatase
// inhibitor applies the ONE sourced figure (anastrozole 1 mg/day → ~80% E2 drop); a
// smaller dose returns a band bounded by 0% and that figure, never a false point —
// matching the backend estradiolModel (docs/enhanced-bodybuilding/24-estradiol-model.md).
//
//   ttAtFn(t) : modelled TOTAL testosterone (nmol/L) at day t
//   bwEntries : bloodwork rows (for the paired T/E2 draw that fixes Vmax)
//   aiMgPerDay: average aromatase-inhibitor dose over the window, mg/day (0 if none)
// Returns null when the model has not loaded; otherwise an object the chart renders.
function _tcE2Series(ttAtFn, totalDays, bwEntries, aiMgPerDay) {
  var M = _tcE2Model;
  if (!M || !M.conversion) return null;               // model not loaded yet
  var km = M.conversion.km_nmol_l;                    // sourced curvature, nmol/L
  var band = M.conversion.band_frac || 0.35;

  // Vmax from the NEWEST row carrying BOTH total T and estradiol (same row — never
  // a date from one row and a value from another, the calibration bug the free-T
  // model already guards). A future-dated row is not a measurement yet.
  var todayStr = (function(){ var d=new Date(); return d.getFullYear()+'-'+('0'+(d.getMonth()+1)).slice(-2)+'-'+('0'+d.getDate()).slice(-2); })();
  var vmax = null, calDraw = null, pairs = [];
  var rows = Array.isArray(bwEntries) ? bwEntries : [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var tt = parseDec(r.total_t), e2 = parseDec((r.estradiol != null) ? r.estradiol : (r.markers && r.markers.estradiol && r.markers.estradiol.value));
    if (tt > 0 && e2 > 0 && r.date && r.date <= todayStr) {
      pairs.push({ date: r.date, tt: tt, e2: e2 });
      if (!calDraw || r.date > calDraw.date) calDraw = { date: r.date, tt: tt, e2: e2 };  // newest wins
    }
  }
  // Km source: sourced literature value by default. With ≥2 paired draws, try to fit BOTH
  // Vmax and Km (personal curvature) by Lineweaver-Burk — a line through (1/T, 1/E2), where
  // slope=Km/Vmax and intercept=1/Vmax. Accept ONLY a physical fit (Vmax>0 AND Km>0): a
  // saturating curve needs E2:T to FALL as T rises, so draws where it rises give a negative
  // Km and are rejected, keeping the sourced Km and the newest-draw scale. (Mirrors the
  // free-T model fitting β from ≥2 labs and falling back to the population value.)
  var kmFitted = null, fitN = 0;
  if (pairs.length >= 2) {
    var _n=0,_sx=0,_sy=0,_sxx=0,_sxy=0;
    for (var _p=0; _p<pairs.length; _p++) {
      var _x=1/pairs[_p].tt, _y=1/pairs[_p].e2;
      _n++; _sx+=_x; _sy+=_y; _sxx+=_x*_x; _sxy+=_x*_y;
    }
    var _den=_n*_sxx-_sx*_sx;
    if (Math.abs(_den) > 1e-12) {
      var _slope=(_n*_sxy-_sx*_sy)/_den;          // Km/Vmax
      var _inter=(_sy-_slope*_sx)/_n;             // 1/Vmax
      var _vmaxFit=_inter>0 ? 1/_inter : -1;
      var _kmFit=(_vmaxFit>0) ? _slope*_vmaxFit : -1;
      if (_vmaxFit>0 && _kmFit>0) { vmax=_vmaxFit; km=_kmFit; kmFitted=_kmFit; fitN=_n; }
    }
  }
  if (vmax == null && calDraw) vmax = calDraw.e2 * (km + calDraw.tt) / calDraw.tt;  // personal scale, sourced Km

  var n = totalDays + 1;
  // mid is a plain Array (not Float64Array) because a Float64Array coerces null→0, and
  // "no central line" (a sub-anchor AI band) must stay null, not read as 0 pmol/L.
  var mid = new Array(n), lo = new Float64Array(n), hi = new Float64Array(n);
  // AI multiplier: 1 = no AI. A measured dose ≥ the anchor applies the full sourced
  // reduction; below the anchor we DON'T pick a point — hi = no effect, lo = full
  // reduction, so the chart shows a band until the user's own before/after draws pin it.
  var ai = M.aromatase_inhibitor || {};
  var anchorMgd = ai.anchor_dose_mg_per_day || 1;
  var fullDrop = ai.anchor_e2_reduction_frac || 0.80;     // fraction removed at anchor
  var aiMid = 1, aiLo = 1, aiHi = 1, aiBand = false;
  if (aiMgPerDay > 0) {
    if (aiMgPerDay >= anchorMgd) {
      aiMid = aiLo = aiHi = (1 - fullDrop);               // at/above anchor: sourced point
    } else {
      aiBand = true;                                       // below anchor: BAND, no point
      aiHi = 1;                                            // upper: no effect assumed
      aiLo = (1 - fullDrop);                               // lower: full anchor reduction
      aiMid = null;                                        // deliberately no central line
    }
  }

  for (var t = 0; t < n; t++) {
    var TT = ttAtFn(t); if (!(TT > 0)) TT = 0;
    var conv = vmax ? (vmax * TT / (km + TT)) : 0;         // Michaelis-Menten
    if (vmax) {
      // Uncalibrated conversion band collapses to zero at the draw and is ±band_frac
      // elsewhere; with a single paired draw we apply the flat band (one point can't
      // fit a slope). AI band multiplies on top.
      var cLo = conv * (1 - band), cHi = conv * (1 + band);
      hi[t]  = cHi * aiHi;
      lo[t]  = Math.max(0, cLo * aiLo);
      mid[t] = (aiMid == null) ? null : conv * aiMid;
    } else {
      mid[t] = null; lo[t] = 0; hi[t] = 0;                 // no scale → no numbers
    }
  }
  var scaleNote = kmFitted
    ? ('Personal curve fitted from ' + fitN + ' paired draws (Km ' + kmFitted.toFixed(1) + ' nM, your own aromatisation).')
    : (calDraw
        ? ('Scaled to your ' + calDraw.date + ' draw (TT ' + calDraw.tt + ', E2 ' + calDraw.e2 + '). Saturable curve, sourced Km 1.83 nM (Lakshman 2010). '
            + (pairs.length >= 2
                ? 'Your draws don’t yet support a personal curvature fit (E2 rose faster than T, which a saturating curve can’t hold) — a draw taken at the same dose and point in the week would.'
                : 'A second paired draw unlocks a personal curvature fit.'))
        : '');
  return {
    unit: 'pmol/L',
    calibrated: !!vmax,
    calDraw: calDraw,
    pairCount: pairs.length,
    kmFitted: kmFitted, fitN: fitN,
    mid: mid, lo: lo, hi: hi,
    aiBand: aiBand, aiMgPerDay: aiMgPerDay || 0, aiReductionAtAnchor: fullDrop,
    km: km, vmax: vmax,
    note: !vmax
      ? 'Add a blood test with BOTH total testosterone and estradiol on the same draw to predict your E2.'
      : (aiBand
          ? 'E2 shown as a band: your aromatase-inhibitor dose is below the only sourced dose (1 mg/day anastrozole), so the drop is bounded by 0% and ~' + Math.round(fullDrop*100) + '%. Two draws with the AI running will pin your response.'
          : scaleNote)
  };
}

// Average aromatase-inhibitor dose (mg/day) over the last `windowDays` of the log.
// AIs are in the merged history as their own rows (compId anastrozole/exemestane);
// this reads them the same way the testosterone model reads injections — the log is
// the true record. Returns 0 when none.
function _tcAiMgPerDay(sorted, windowDays) {
  if (!Array.isArray(sorted) || !sorted.length) return 0;
  windowDays = windowDays || 14;
  var cutoffMs = Date.now() - windowDays * 86400000;
  var totMg = 0;
  sorted.forEach(function(e){
    var cid = _tcCanonCompId(e.compId);
    if (cid !== 'anastrozole' && cid !== 'exemestane') return;
    var ms = new Date(e.date + 'T12:00:00').getTime();
    if (!isFinite(ms) || ms < cutoffMs || ms > Date.now()) return;
    var mg = parseDec(e.doseMg); if (mg > 0) totMg += mg;
  });
  return totMg > 0 ? totMg / windowDays : 0;
}

// Builds the Estradiol prediction card HTML. Reads the E2 series off the SAME
// _tcFreeTSeries the chart uses (no second model), reports the steady-state value
// (or band), and always says what it is calibrated on and what would sharpen it.
// Never shows a number with no source: with no paired T/E2 draw it shows the band
// prompt, not a figure.
function _tcE2CardHtml() {
  var log = (typeof _tcCurveLog === 'function') ? _tcCurveLog() : [];
  var hdr = '<div class="card" style="margin-top:12px"><div style="padding:14px 16px">'
    + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">'
    + '<div class="card-dot" style="background:#e879c9"></div>'
    + '<div class="card-title">ESTRADIOL (E2)</div></div>';
  // Model not loaded or nothing to model yet.
  if (!_tcE2Model) {
    return hdr + '<div style="font-size:13px;color:var(--muted2);line-height:1.5">Loading the estradiol model…</div></div></div>';
  }
  if (!log || !log.length) {
    return hdr + '<div style="font-size:13px;color:var(--muted2);line-height:1.5">Log or plan a testosterone protocol to predict your estradiol.</div></div></div>';
  }
  var sorted = log.slice().sort(function(a,b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  var S = _tcFreeTSeries(sorted);
  var e2 = S && S.e2;
  if (!e2) {
    return hdr + '<div style="font-size:13px;color:var(--muted2);line-height:1.5">Loading the estradiol model…</div></div></div>';
  }
  // Steady-state window: second half of the dosing period (to the last injection),
  // the SAME window the free-T steady-state read uses — never the washout tail.
  var _ssEnd = (S.logDays > 0) ? Math.min(S.logDays, S.totalDays) : S.totalDays;
  var _ssFrom = Math.floor(_ssEnd / 2);
  function _ssAvg(arr) {
    if (!arr) return null;
    var sum = 0, k = 0;
    for (var i = _ssFrom; i <= _ssEnd; i++) { var v = arr[i]; if (v != null && isFinite(v)) { sum += v; k++; } }
    return k ? sum / k : null;
  }
  var mid = _ssAvg(e2.mid), lo = _ssAvg(e2.lo), hi = _ssAvg(e2.hi);
  var mRange = (_tcE2Model.conversion && _tcE2Model.conversion) ? null : null;
  var html = hdr;

  if (!e2.calibrated) {
    // No paired draw → no number, a prompt. Honest about why.
    html += '<div style="font-size:13px;color:var(--muted2);line-height:1.55;margin-bottom:10px">'
      + 'Your estradiol can be predicted from this protocol once you have a blood test carrying '
      + '<b>both total testosterone and estradiol on the same draw</b>. That one pair sets the scale; '
      + 'the shape is the published saturable conversion (aromatase K<sub>m</sub> 1.83 nM, Lakshman 2010).'
      + '</div>'
      + '<div style="display:flex;justify-content:flex-end">'
      + '<button onclick="switchTab(\'labs\',document.getElementById(\'tab-btn-labs\'))" style="background:var(--accent);color:#000;border:none;border-radius:8px;padding:8px 18px;font-size:13px;font-weight:700;cursor:pointer">Add a blood test</button>'
      + '</div>';
    return html + '</div></div>';
  }

  // Headline value or band.
  var unit = ' pmol/L';
  if (e2.aiBand || mid == null) {
    var bl = (lo != null) ? Math.round(lo) : 0, bh = (hi != null) ? Math.round(hi) : 0;
    html += '<div style="display:flex;align-items:baseline;gap:8px;margin-bottom:2px">'
      + '<span style="font-size:26px;font-weight:800;color:#e879c9">' + bl + '–' + bh + '</span>'
      + '<span style="font-size:14px;color:var(--muted)">' + unit.trim() + ' (band)</span></div>';
  } else {
    html += '<div style="display:flex;align-items:baseline;gap:8px;margin-bottom:2px">'
      + '<span style="font-size:26px;font-weight:800;color:#e879c9">' + Math.round(mid) + '</span>'
      + '<span style="font-size:14px;color:var(--muted)">' + unit.trim() + ' predicted at steady state</span></div>';
    if (lo != null && hi != null) {
      html += '<div style="font-size:12px;color:var(--muted2);margin-bottom:6px">Range ' + Math.round(lo) + '–' + Math.round(hi) + unit + '</div>';
    }
  }
  // Male reference context, only if the markers catalogue is loaded (no hardcoded band).
  var ref = (typeof _tcE2RefBand === 'function') ? _tcE2RefBand() : null;
  if (ref) {
    html += '<div style="font-size:12px;color:var(--muted2);margin-bottom:8px">Untreated male range ' + ref.low + '–' + ref.high + ' pmol/L — a supraphysiological testosterone dose is expected to sit above it.</div>';
  }
  // AI line.
  if (e2.aiMgPerDay > 0) {
    html += '<div style="font-size:12px;color:var(--muted2);margin-bottom:8px">Aromatase inhibitor logged: ~' + (Math.round(e2.aiMgPerDay*100)/100) + ' mg/day.</div>';
  }
  html += '<div style="font-size:12px;color:var(--muted2);line-height:1.55;border-top:1px solid var(--border);padding-top:8px">' + _esc(e2.note) + '</div>';
  return html + '</div></div>';
}

// Male estradiol reference band from the loaded lab-markers catalogue (Labs tab),
// so the E2 card reads the same range the Labs tab shows and nothing is hardcoded.
// Returns null until the catalogue has loaded.
function _tcE2RefBand() {
  try {
    var m = (typeof _labMarkers !== 'undefined' && _labMarkers) ? _labMarkers : null;
    var list = m && (m.markers || m);
    if (!Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].key === 'estradiol' && list[i].ranges && list[i].ranges.male) {
        return { low: list[i].ranges.male.low, high: list[i].ranges.male.high };
      }
    }
  } catch (_e) {}
  return null;
}

// Pure free-T model extracted from _tcDrawManualChart so BOTH the T-Calc chart
// and the Blood Levels tab compute free T from the SAME code (no divergence).
// sorted: injection log sorted ascending by date. hooks: optional {calFT,shbg,start}
// test hooks (same payloads the draw path used to fire on the canvas).
// Returns the day-indexed accumulation + calibration so callers can render free T
// as total[t] * (calFT_arr ? calFT_arr[t] : scale).
function _tcFreeTSeries(sorted, hooks) {
  hooks = hooks || {};
  // Every date-only string in this function is parsed at LOCAL NOON. Mixing conventions
  // is a real off-by-one: a bare new Date('2026-06-01') is UTC midnight, while the
  // bloodwork/suppressor dates below are parsed as '<date>T12:00:00' (local noon) to stay
  // DST-proof. Differencing the two gives a half-day remainder that Math.round promotes to
  // a whole day, so the draw landed on index 20 of a series starting 2026-06-01 instead of
  // 19 — and the curve was anchored one day off the measurement it was calibrated against.
  var firstDate = new Date(sorted[0].date + 'T12:00:00');
  var lastDate  = new Date(sorted[sorted.length - 1].date + 'T12:00:00');

  var maxHL = 1;
  sorted.forEach(function(e) {
    var _ci = _tcCompInfo(e.compId);
    // Size the washout window off the slowest plausible half-life, or a wide band's
    // tail gets clipped before it has decayed.
    var hl = (_ci.halfLifeDaysHigh || _ci.halfLifeDays) || 1;
    if (hl > maxHL) maxHL = hl;
  });
  var washoutDays = Math.ceil(4.3 * maxHL);

  var totalDays = Math.ceil((lastDate - firstDate) / 86400000) + washoutDays + 1;
  var total = new Float64Array(totalDays + 1);
  // PK uncertainty band. Depot esters are flip-flop kinetic — the apparent half-life is
  // the oil depot releasing, not testosterone clearing — and the published range is wide
  // enough that steady-state level differs >2x across it. Where the backend declares a
  // range we project the low and high series alongside the central estimate so callers
  // can show a band rather than a line implying precision the data does not support.
  var totalLo = new Float64Array(totalDays + 1);
  var totalHi = new Float64Array(totalDays + 1);
  var hasPkBand = false;
  // PER-COMPOUND APPEARANCE RATE, same mg/day units as total[], one array per compound.
  // Summed with endog[] below it reconstructs total[] exactly — this is a decomposition of
  // the curve that is already drawn, never a second model. See _tcAttrSeries for how the
  // shares become pmol/L.
  var byComp = {};
  function _bcArr(id) {
    return byComp[id] || (byComp[id] = new Float64Array(totalDays + 1));
  }

  sorted.forEach(function(e) {
    var cd    = _tcCompInfo(e.compId);
    var hl    = cd.halfLifeDays || 1;
    var hlLo  = cd.halfLifeDaysLow  || hl;
    var hlHi  = cd.halfLifeDaysHigh || hl;
    if (hlLo !== hl || hlHi !== hl) hasPkBand = true;
    var bioav = cd.bioavailability || 1;
    var injectDay = Math.round((new Date(e.date + 'T12:00:00') - firstDate) / 86400000);
    // A dose is prescribed as ESTER mass, but only the testosterone part is the drug:
    // 100 mg of enanthate is 72.0 mg of testosterone, undecanoate 63.2 mg. For a
    // single-ester user this is a constant the calibration absorbs, so it never showed;
    // it is a real error the moment two esters are compared or one is switched for
    // another (enanthate vs undecanoate is 14%).
    var absorbed  = parseDec(e.doseMg) * bioav * (cd.testosteroneFraction || 1);
    // The third slot is the compound's own accumulator, filled from the CENTRAL series
    // only: the PK band is an envelope of the half-life range, not a component of the
    // total, so splitting it per compound would not add up to anything.
    var series = [[hl, total, _bcArr(e.compId)], [hlLo, totalLo, null], [hlHi, totalHi, null]];
    for (var si = 0; si < series.length; si++) {
      var _hl = series[si][0], arr = series[si][1], cArr = series[si][2];
      var ke  = Math.LN2 / _hl;
      var ka  = _tcKa(_hl, cd.tmaxDays);
      for (var t = injectDay; t <= totalDays; t++) {
        // ABSOLUTE APPEARANCE RATE, mg testosterone/day — not an arbitrary PK scale.
        // _tcPkConc integrates to dose/ke, so ke*_tcPkConc integrates to exactly the
        // injected testosterone mass: every mg eventually appears, nothing invented.
        // This is what lets the whole curve be computed from physiology instead of
        // being scaled to fit one lab value. See the model note above _tcFreeTSeries.
        var _inc = ke * _tcPkConc(absorbed, ka, ke, t - injectDay);
        arr[t] += _inc;
        if (cArr) cArr[t] += _inc;
      }
    }
  });

  // PK band: order the two half-life series element-wise, do not assume the shorter
  // half-life is the lower curve. In APPEARANCE-RATE units a faster-releasing ester gives
  // a HIGHER rate early and a lower one later, so hlLo/hlHi cross the central curve
  // instead of bracketing it. (Under the old amount-like units longer half-life simply
  // meant more accumulation, so lo/hi held by construction.) Taking min/max per day keeps
  // the band an honest envelope of the declared half-life range at every timepoint.
  if (hasPkBand) {
    for (var _bd = 0; _bd <= totalDays; _bd++) {
      var _bl = totalLo[_bd], _bh = totalHi[_bd];
      totalLo[_bd] = Math.min(_bl, _bh);
      totalHi[_bd] = Math.max(_bl, _bh);
    }
  }

  // Calibrated pmol/L scale using settled peak/trough over the log window (not washout tail)
  var _mftNum  = parseDec(_tcp.measuredFT)      || _tcDefaultFT(parseInt(_tcp.birthYear) || 0);
  // True when the free-T level is an age-based population default rather than the
  // user's own measured value — drives the confidence tier / warning band below.
  var _ftIsDefault = !(parseDec(_tcp.measuredFT) > 0);
  var _curDose = parseDec(_tcp.currentDoseMgWk) || 0;
  var _logDays = totalDays - washoutDays - 1;
  var _midLog  = Math.max(0, Math.floor(_logDays / 2));
  var _logPeak = 0, _logTrough = Infinity;
  for (var _ls = _midLog; _ls <= _logDays; _ls++) {
    if (total[_ls] > _logPeak)   _logPeak   = total[_ls];
    if (total[_ls] < _logTrough) _logTrough = total[_ls];
  }
  if (_logPeak === 0) { for (var _ls2 = 0; _ls2 <= totalDays; _ls2++) if (total[_ls2] > _logPeak) _logPeak = total[_ls2]; }
  if (_logTrough === Infinity) _logTrough = _logPeak;
  var _logMean = (_logPeak + _logTrough) / 2 || _logPeak;
  // Always compute absorbed totals — needed for both calFT and warm-start
  var _totalAbsMg = 0;
  sorted.forEach(function(e) { var _ci2 = _tcCompInfo(e.compId);
    _totalAbsMg += parseDec(e.doseMg) * (_ci2.bioavailability || 1) * (_ci2.testosteroneFraction || 1); });
  var _effMgWk = _logDays > 0 ? _totalAbsMg / _logDays * 7 : 0;

  // NOTE: calFT is deliberately NOT fitted here. It used to be set to _mftNum/_logMean
  // (or a dose-scaled variant) and then re-anchored, which is precisely the scale-fitting
  // this model removed — it let any modelling error be absorbed into a constant. It is now
  // assigned below purely as a "curve is in pmol/L" flag once the baseline has been solved.
  var calFT = null;

  // Unified calibration anchor: the reference time at which _mftNum (the measured or
  // estimated free T) is taken to hold.  With an explicit bloodwork entry it is the draw
  // date; with none it is "today" — the measured level describes the user now, and any
  // injections planned after today must not rescale the historical curve.  Clamped into
  // the plotted range so an all-future plan anchors at the start and an all-past log at
  // the end.  This is what makes calFT immune to appended future injections in BOTH the
  // bloodwork and no-bloodwork cases (previously only the bloodwork case was anchored,
  // so a no-bloodwork schedule re-scaled — and its peak dropped — as injections grew).
  // Anchor on the entry that actually carries a dated measurement (see _bwCal below) —
  // the newest entry may be a partial one with no usable value.
  //
  // ⚠️ A DRAW DATED IN THE FUTURE CANNOT ANCHOR. TT_base is solved as
  // TT_at_draw * P / total[anchorDay], so every injection scheduled BEFORE the anchor
  // raises the divisor and scales the whole curve — today included — down. The comment
  // below claims appended injections cannot move TT_base; that holds only for injections
  // AFTER the anchor, and a future-dated draw puts newly planned doses before it. At a
  // 1 Sep draw, extending a schedule from 13 Aug to 30 Sep dropped today's free T by
  // 95 pmol/L purely by planning. A level cannot have been measured on a day that has
  // not happened, so such an entry is not a measurement yet and is skipped here.
  var _bwTodayKey = (function(){ var _n = new Date(); return _n.getFullYear() + '-' +
    String(_n.getMonth() + 1).padStart(2, '0') + '-' + String(_n.getDate()).padStart(2, '0'); })();
  var _bwUsable = (_tcBwEntries || []).filter(function(e){ return e && e.date && e.date <= _bwTodayKey; });
  var _bwAnchorDate = null;
  if (_bwUsable.length) {
    for (var _ba = 0; _ba < _bwUsable.length; _ba++) {
      var _bae = _bwUsable[_ba];
      if (parseDec(_bae.free_t) > 0 || parseDec(_bae.total_t) > 0) { _bwAnchorDate = _bae.date; break; }
    }
    if (!_bwAnchorDate) _bwAnchorDate = _bwUsable[0].date || null;
  }
  // RESOLVE THE FREE-T SOURCE BEFORE CHOOSING THE ANCHOR DAY — the branch below keys on
  // _ftIsDefault, and the population fallback that sets it used to run ~130 lines later.
  // An undated reading therefore took the "no bloodwork at all" branch, whose anchor day
  // depends on _logDays (the LAST injection), so appending future doses flipped the anchor
  // between day 0 and today and swung the displayed level by ~800 pmol/L. The fallback is
  // decided here, so the population case reaches the day-0 branch it is documented to take.
  var _bwCal = null;
  for (var _bi0 = 0; _bi0 < _bwUsable.length; _bi0++) {
    var _c0 = _bwUsable[_bi0];
    if (parseDec(_c0.free_t) > 0 || parseDec(_c0.total_t) > 0) { _bwCal = _c0; break; }
  }
  var _bwFT   = _bwCal ? (parseDec(_bwCal.free_t)  || 0) : 0;
  var _bwTT   = _bwCal ? (parseDec(_bwCal.total_t) || 0) : 0;
  var _bwSHBG = _bwCal ? (parseDec(_bwCal.shbg)    || 0) : 0;
  if (_bwFT > 0) { _mftNum = _bwFT; _ftIsDefault = false; }
  var _mftUndated = !_ftIsDefault && !_bwCal;   // user's own number, no date anywhere
  // NO DATED LAB -> POPULATION AVERAGE FOR THE USER'S AGE, clearly labelled an estimate.
  // The curve is always drawn and always in pmol/L. What changes without a lab is the
  // CONFIDENCE, not the unit and not whether a curve appears at all.
  // A user's own free T typed in with no date still cannot anchor the curve — the anchor
  // DAY sets the whole scale, and guessing it is what made a pre-cycle baseline get read
  // as an accumulated mid-cycle level. So we fall back to the age-based population value,
  // which is unambiguously an UNTREATED baseline and therefore anchors at day 0.
  if ((_mftUndated || _ftIsDefault) && !(_bwFT > 0) && !(_bwTT > 0)) {
    var _popFT = _tcDefaultFT(parseInt(_tcp.birthYear, 10) || 0);
    if (_popFT > 0) { _mftNum = _popFT; _ftIsDefault = true; }
  }
  var _anchorDay, _anchorCutoffDate;
  var _bwAnchorDay = _bwAnchorDate
    ? Math.round((new Date(_bwAnchorDate + 'T12:00:00') - firstDate) / 86400000)
    : null;
  if (_bwAnchorDay !== null) {
    // Bloodwork exists — anchor at the draw day, clamped into the plotted range.
    //  • Draw dated BEFORE the first injection (a pre-cycle baseline — the normal case)
    //    clamps to day 0, so the curve STARTS at the measured baseline free T and rises as
    //    injections accumulate.  (Pinning it at "today" instead made the curve begin well
    //    below baseline and only cross it days later — the reported "not plotted from 217".)
    //  • Draw dated during/after the cycle anchors at its actual day.
    // total[anchorDay] is immune to injections added after it (PkConc(dt<0)=0), so calFT
    // stays fixed and the peak can only rise as injections are added.
    _anchorDay = Math.max(0, Math.min(totalDays, _bwAnchorDay));
    if (_anchorDay === _bwAnchorDay) {
      _anchorCutoffDate = _bwAnchorDate;
    } else {
      var _adB = new Date(firstDate.getTime() + _anchorDay * 86400000);
      _anchorCutoffDate = _adB.getFullYear() + '-' + String(_adB.getMonth() + 1).padStart(2, '0') + '-' + String(_adB.getDate()).padStart(2, '0');
    }
  } else if (_ftIsDefault) {
    // Population average for the user's age. That describes an UNTREATED man, so it is a
    // pre-cycle baseline by definition and anchors at day 0 — the curve starts there and
    // the drug accumulates on top. Anchoring a population baseline at "today" would claim
    // the user is at the untreated average despite whatever they have already injected.
    _anchorDay = 0;
    var _adP = new Date(firstDate.getTime());
    _anchorCutoffDate = _adP.getFullYear() + '-' + String(_adP.getMonth() + 1).padStart(2, '0') + '-' + String(_adP.getDate()).padStart(2, '0');
  } else {
    // No bloodwork at all — anchor at "today" when it falls within the injection span
    // (the measured/estimated level describes the user now), otherwise day 0 (an all-future
    // plan) or, for a fully washed-out all-past log, day 0 as well.  total[0] is immune to
    // every later injection, so calFT cannot move and the peak can only rise.
    var _nowDayA = Math.round((Date.now() - firstDate.getTime()) / 86400000);
    _anchorDay = (_nowDayA >= 0 && _nowDayA <= _logDays) ? _nowDayA : 0;
    var _adD = new Date(firstDate.getTime() + _anchorDay * 86400000);
    _anchorCutoffDate = _adD.getFullYear() + '-' + String(_adD.getMonth() + 1).padStart(2, '0') + '-' + String(_adD.getDate()).padStart(2, '0');
  }
  // Prior-protocol residual: if the user was already dosing before this log begins,
  // that drug is still appearing. Modelled as a steady-state train of past injections,
  // in the same absolute mg/day units. Only injections up to the anchor are used, so
  // appending later ones cannot change the mix and shift the anchor.
  if (_curDose > 0) {
    var _wsFilterDate = _anchorCutoffDate;
    var _wsSorted = _wsFilterDate ? sorted.filter(function(e){ return e.date <= _wsFilterDate; }) : sorted;
    if (_wsSorted.length === 0) _wsSorted = sorted;
    var _wsGroups = {}, _wsTotalAbsMg = 0;
    _wsSorted.forEach(function(e) {
      var _wsCd  = _tcCompInfo(e.compId);
      var _wsAbs = parseDec(e.doseMg) * (_wsCd.bioavailability || 1) * (_wsCd.testosteroneFraction || 1);
      _wsTotalAbsMg += _wsAbs;
      _wsGroups[e.compId] = (_wsGroups[e.compId] || 0) + _wsAbs;
    });
    if (_wsTotalAbsMg > 0) {
      Object.keys(_wsGroups).forEach(function(wsId) {
        var wsCd    = _tcCompInfo(wsId);
        var wsHl    = wsCd.halfLifeDays || 1;
        var wsKe    = Math.LN2 / wsHl;
        var wsKa    = _tcKa(wsHl, wsCd.tmaxDays);
        var wsIv    = wsHl >= 20 ? 84 : wsHl >= 9 ? 14 : wsHl >= 3 ? 3.5 : 1;
        var wsCompWk     = _curDose * (_wsGroups[wsId] / _wsTotalAbsMg);
        var wsDosePerInj = wsCompWk * wsIv / 7 * (wsCd.bioavailability || 1) * (wsCd.testosteroneFraction || 1);
        var wsLookback   = Math.ceil(wsHl * 10 / wsIv);
        for (var _wsk = 1; _wsk <= wsLookback; _wsk++) {
          var _wsDt = _wsk * wsIv;
          var _wsArr = _bcArr(wsId);
          for (var _wst = 0; _wst <= totalDays; _wst++) {
            // The residual is THIS compound still appearing from before the log began,
            // so it is attributed to it rather than left as an unexplained remainder.
            var _wsInc = wsKe * _tcPkConc(wsDosePerInj, wsKa, wsKe, _wst + _wsDt);
            total[_wst] += _wsInc;
            _wsArr[_wst] += _wsInc;
          }
        }
      });
    }
  }

  // ENDOGENOUS PRODUCTION — a real, constant appearance rate, in the same mg/day units.
  // This replaces the old "_p2Baseline" slab, which was carved out of the drug curve
  // itself (its peak/trough mean, or total[today]) and therefore had no physical meaning
  // while setting the entire multiplier. total[] is now drug + own production throughout.
  var _endogP = TCALC_ENDOG_T_MGD > 0 ? TCALC_ENDOG_T_MGD : 0;
  var endog = new Float64Array(totalDays + 1);
  if (_endogP > 0) {
    for (var _ep = 0; _ep <= totalDays; _ep++) {
      // Kept, not just added: without it the per-compound lines would not sum to the
      // total and the chart would contradict itself.
      endog[_ep] = _tcEndogAt(total[_ep], _endogP);
      total[_ep] += endog[_ep];
      if (hasPkBand) {
        totalLo[_ep] += _tcEndogAt(totalLo[_ep], _endogP);
        totalHi[_ep] += _tcEndogAt(totalHi[_ep], _endogP);
      }
    }
  }

  // ── SOLVE for the user's own baseline. Nothing is scaled to fit a lab value. ──
  // At the draw the model already knows the appearance rate total[anchorDay] (drug +
  // endogenous). The lab tells us the level THERE. Since TT scales with appearance rate,
  //     TT_base = TT_at_draw * P / total[anchorDay]
  // recovers the user's unmedicated total T — solving out whatever drug was on board.
  // A pre-cycle draw (total[anchor] == P) returns the measurement unchanged; a mid-cycle
  // draw is corrected for the drug present. Injections after the anchor contribute 0
  // there (PkConc(dt<0)=0), so appending them cannot move TT_base — the calFT-anchor
  // invariant now holds structurally instead of by construction.
  var _anchRate = (_anchorDay >= 0 && _anchorDay <= totalDays) ? total[_anchorDay] : _endogP;
  if (!(_anchRate > 0)) _anchRate = _endogP || 1;
  var _shbgMeas0 = parseDec(_tcp.shbg) || 0;
  var _ttMeas0   = parseDec(_tcp.totalT) || 0;
  // Total T at the draw: measured if we have it, else inferred from the measured free T
  // and the SHBG that applied at the draw (Vermeulen inverse).
  //
  // PRECEDENCE: a MEASURED free T wins over the measured total T. Free T is the quantity
  // this chart plots, and a direct free-T assay and a Vermeulen value calculated from
  // total T + SHBG routinely disagree — for one real user, lab free T 217 pmol/L against
  // Vermeulen(17 nmol/L, SHBG 45) = 332, a 1.5x gap. Anchoring on total T would draw a
  // curve that visibly misses the user's own free-T result and looks broken. So we invert
  // the measured free T through Vermeulen to get the total T consistent WITH IT, and use
  // the measured total T only when no free T was recorded. The discrepancy is reported
  // rather than hidden (see _bfAnnot / tier), never silently averaged away.
  // ── CALIBRATION NEEDS A DATE. Do not guess when a reading was taken. ──
  // TT_base is solved as TT_at_draw * P/total[anchorDay], so the anchor DAY is load
  // bearing: the same number means very different things on day 0 and on day 200. An
  // undated value used to default to "today", so a PRE-CYCLE baseline typed in by someone
  // already weeks into a protocol was treated as their accumulated level and the whole
  // projection was scaled down to fit it.
  // A value typed into the T-Calc profile carries no date and therefore cannot calibrate;
  // only a bloodwork entry (which does) can. The age-based population default is exempt:
  // it is not a measurement of this user at an unknown time, it is an explicit estimate
  // for "now", already surfaced as the 'estimate' tier with a wide band.
  // _bwCal / _bwFT / _bwTT / _bwSHBG and the population fallback are resolved UP BY THE
  // ANCHOR BLOCK — the anchor branch keys on _ftIsDefault, so deciding it here left the
  // undated case anchoring off _logDays and re-scaling as future doses were appended.
  // READ THE CALIBRATING ENTRY ITSELF — not the _tcp mirrors.
  // _ftIsDefault is derived from _tcp.measuredFT alone, and _tcFetchBwEntries only mirrors
  // free_t/total_t/shbg when the NEWEST entry happens to carry them. So a dated draw with a
  // total T but no free T (a perfectly normal TRT panel) left _ftIsDefault true, and the
  // fallback then REPLACED the user's measured value with the age population average.
  // The result: bloodwork entered, bloodwork ignored, and a chart captioned
  // "ESTIMATE - NO BLOODWORK" over it. The values come from _bwCal, the entry already
  // selected as the one carrying a dated measurement.
  if (_bwSHBG > 0) _shbgMeas0 = _bwSHBG;
  var _shbgForInv = _shbgMeas0 > 0 ? _shbgMeas0 : _tcShbgBaselineForAge(
    (parseInt(_tcp.birthYear, 10) > 0) ? (new Date().getFullYear() - parseInt(_tcp.birthYear, 10)) : 0);
  // Inverting free T needs SOME SHBG. With no measurement and no population table (no age
  // on file, or the backend reference not loaded) fall back to a mid adult-male value, so
  // the curve is still computed in pmol/L rather than silently degrading to raw mg/day —
  // which is what callers plotted when this returned 0. The tier still reports the
  // uncertainty; it must not change the UNITS of the answer.
  if (!(_shbgForInv > 0)) _shbgForInv = 35;
  var _ttAtDraw = null;
  // A measured total T from the dated draw is used directly. Inverting a free T the user
  // did not provide - worst of all a POPULATION free T - to guess a total they actually
  // measured is strictly worse than reading the number they gave us.
  if (_bwTT > 0 && !(_bwFT > 0)) _ttAtDraw = _bwTT;
  if (!(_ttAtDraw > 0) && _mftNum > 0 && _shbgForInv > 0) _ttAtDraw = _tcInvVermeulenTT(_mftNum, _shbgForInv);
  if (!(_ttAtDraw > 0) && _ttMeas0 > 0) _ttAtDraw = _ttMeas0;
  // THE SLOPE IS THE SCIENCE; THE OFFSET IS THE PERSON. See TCALC_TT_PER_MGD above for
  // why the slope is no longer taken from the user's own baseline.
  var _ttSlope  = _tcTtPerMgd();
  var _ttOffset = (_ttAtDraw > 0) ? (_ttAtDraw - _ttSlope * _anchRate) : 0;
  // Total T at any time. The single place the conversion lives. Monotonic in appearance
  // rate by construction, and floored at 0 so a large negative offset cannot go through.
  var _ttAt = function(t) { return Math.max(0, _ttSlope * total[t] + _ttOffset); };

  // calFT is retained ONLY as "is the curve expressed in pmol/L" for existing callers and
  // for the unit label. It is no longer a fitted scale factor and nothing multiplies by it.
  // Keyed on HAVING a dated measurement: the curve is computable in pmol/L whenever the
  // anchor exists, whatever level it solves to.
  calFT = (_ttAtDraw > 0) ? 1 : null;
  var _calFTPkLo = calFT, _calFTPkHi = calFT;
  if (hooks.calFT) hooks.calFT(calFT);
  var scale     = calFT || 1;
  // ALWAYS pmol/L. There is no other unit and there must never be one — see the
  // "NEVER SWITCH UNITS" rule in CLAUDE.md. A curve that silently became mg/day when it
  // could not calibrate was never a requested feature; it rendered a y-axis of 0-35 where
  // the user expected 217+ and read as a broken chart.
  var unitLabel = 'pmol/L';

  // Time-varying SHBG → free-T model.  Two drivers, both anchored at the bloodwork draw so the
  // curve passes exactly through the measured free T / SHBG (no double-counting):
  //   1. SHBG-suppressing compounds & supplements (GH peptides, Boron): dose-scaled ramp
  //      SHBG ×= ∏_i (1 − asym_i × (1 − e^(−t/halfTime_i))), asym_i = effMaxSupp(dailyDose_i)
  //      so lowering a dose relaxes SHBG back up over halfTime (no all-or-nothing switch).
  //   2. Testosterone's OWN dose-dependent SHBG suppression: SHBG scales as a power law of the
  //      modelled (lagged) T level relative to the draw — SHBG(t)/SHBG_draw = (T_lag(t)/T_lag_draw)^(−β).
  //      This is the dominant driver on a TRT/enhanced schedule and the main source of drift
  //      between blood tests. A β-uncertainty band (0.15–0.40 around 0.25) is drawn: it pinches
  //      to zero width at the draw (calibrated there) and widens away from it.
  var calFT_arr = null, _calFTlo = null, _calFThi = null;
  var _ghAnnot  = '';
  var _betaAnnot = '';
  var _bfAnnot = '';
  var _shbgMeas = parseDec(_tcp.shbg)   || 0;
  var _ttMeas   = parseDec(_tcp.totalT) || 0;
  var _tcAge    = (parseInt(_tcp.birthYear, 10) > 0) ? (new Date().getFullYear() - parseInt(_tcp.birthYear, 10)) : 0;
  // Confidence tier from DATA availability (not from whether the model ran):
  //   measured : total-T + SHBG bloodwork    → full model incl. T-driven β, β-band
  //   partial  : only a measured free T        → GH/Boron suppression on a population SHBG base
  //   estimate : no bloodwork (age-default FT) → same, wide band
  // 'estimate' means NO DATED BLOODWORK AT ALL. It must be decided by whether a calibrating
  // entry exists (_bwCal), never by whether that entry happened to include a free T -
  // claiming "NO BLOODWORK" to a user who just entered some is the bug this fixes.
  var _tier = (_shbgMeas > 0 && _ttMeas > 0) ? 'measured'
            : (_bwCal ? 'partial' : (_ftIsDefault ? 'estimate' : 'partial'));
  // Baseline SHBG: measured when present, else a population value for the user's age. The
  // SHBG suppression model runs whenever we have one — so GH/Boron move the curve even with
  // no bloodwork (population averages) or only a partial / mid-cycle test.
  var _popShbg = (_shbgMeas > 0) ? 0 : _tcShbgBaselineForAge(_tcAge);
  // Personalise the population SHBG baseline by the user's own body-fat % (adiposity
  // lowers SHBG). Only when there's no measured SHBG — a real lab always wins.
  if (_popShbg > 0) {
    var _bfPct = (typeof _latestBodyFat === 'function') ? _latestBodyFat() : null;
    if (_bfPct != null && _bfPct > 0) {
      var _bfSex = (typeof localStorage !== 'undefined' && localStorage.getItem('user_sex')) || 'male';
      var _bfFac = _tcShbgBodyFatFactor(_bfPct, _bfSex);
      if (_bfFac && _bfFac !== 1) {
        _popShbg = _popShbg * _bfFac;
        _bfAnnot = 'SHBG est · ' + Math.round(_bfPct) + '% BF';
      }
    }
  }
  if (calFT && (_shbgMeas > 0 || _popShbg > 0)) {
      // SHBG anchor day: the bloodwork draw if entered, else the free-T calibration anchor.
      // Uses the SAME today-or-earlier filter as the free-T anchor (_bwUsable). Reading
      // _tcBwEntries[0] raw meant a future-dated draw still pinned SHBG at a day whose
      // modelled T level grows as you plan doses before it — the residual rescaling that
      // survived the free-T anchor fix (21 pmol/L on the reproduction case).
      var _bwEntry = _bwUsable.length ? _bwUsable[0] : null;
      var _bwDate = _bwEntry ? _bwEntry.date : null;
      var _shbgRefDay = _bwDate
        ? Math.round((new Date(_bwDate + 'T12:00:00') - firstDate) / 86400000)
        : _anchorDay;
      _shbgRefDay = Math.max(0, Math.min(totalDays, _shbgRefDay || 0));
      // Doses that were ACTIVE AT THE DRAW, snapshotted when the bloodwork was saved.
      // Keyed by compound id → dailyDose (in its doseResponse unit). Present only for
      // draws recorded after this feature shipped; absent → we fall back to today's dose.
      var _snapMap = null;
      if (_bwEntry && Array.isArray(_bwEntry.suppressors) && _bwEntry.suppressors.length) {
        _snapMap = {};
        _bwEntry.suppressors.forEach(function(s){ if (s && s.id != null) _snapMap[s.id] = s.dailyDose; });
      }

      // Each suppressor carries TWO asymptotes: asymSnap (dose active at the draw) and
      // asymCur (today's dose). Suppression follows a two-segment first-order relaxation —
      // it ramps toward asymSnap up to the draw, then relaxes toward asymCur afterwards.
      // This keeps SHBG(draw) fixed (so the inferred baseline no longer moves when the
      // user changes a dose today) while the forward curve still tracks the new dose.
      var _ghParams = [];
      _tcGhStack.forEach(function(gh) {
        var _ghStart = gh.startDateStr ? new Date(gh.startDateStr + 'T12:00:00') : null;
        if (!_ghStart) return;
        var _dr      = gh.interactions.shbg.doseResponse;
        var _fixed   = gh.interactions.shbg.maxSuppression;
        var _asymCur = _tcEffMaxSupp(_dr, gh.dailyDose);
        if (_asymCur == null) _asymCur = _fixed;
        // asymSnap null → single-segment current-dose ramp (legacy behaviour) unless the
        // compound is explicitly recorded in the draw snapshot.
        var _asymSnap = null;
        if (_snapMap && Object.prototype.hasOwnProperty.call(_snapMap, gh.pepId)) {
          _asymSnap = _tcEffMaxSupp(_dr, _snapMap[gh.pepId]);
          if (_asymSnap == null) _asymSnap = _fixed;
        }
        _ghParams.push({
          ghDay0:   Math.round((_ghStart - firstDate) / 86400000),
          drawDay:  _shbgRefDay,
          asymCur:  _asymCur,
          asymSnap: _asymSnap,
          halfTime: gh.interactions.shbg.halfTimeDays
        });
      });
      var _suppAt = function(gp, day) {
        if (day <= gp.ghDay0) return 0;
        // No draw snapshot, or compound started at/after the draw → single current-dose ramp.
        if (gp.asymSnap == null || gp.ghDay0 >= gp.drawDay) {
          return gp.asymCur * (1 - Math.exp(-(day - gp.ghDay0) / gp.halfTime));
        }
        // Snapshot segment: dose active at the draw, from start → draw.
        if (day <= gp.drawDay) {
          return gp.asymSnap * (1 - Math.exp(-(day - gp.ghDay0) / gp.halfTime));
        }
        // Post-draw: relax from the level reached at the draw toward today's asymptote.
        // For supplements like Boron (pepId starts with 'supp_'), if the current dose is
        // within 10% of what was active at the draw, stabilize SHBG at the draw-level —
        // don't let it keep tracking toward asymCur and re-apply suppression beyond what the
        // blood test actually measured. Compounds (GH peptides etc.) keep their normal
        // dose-tracking behavior so different doses produce different curves.
        var _stablePostDraw = false;
        if (gp.asymSnap != null &&
            String(gp.pepId || '').indexOf('supp_') === 0 &&
            Math.abs(gp.asymCur - gp.asymSnap) / Math.max(gp.asymCur, gp.asymSnap, 0.01) < 0.10) {
          _stablePostDraw = true;
        }
        var suppDraw = gp.asymSnap * (1 - Math.exp(-(gp.drawDay - gp.ghDay0) / gp.halfTime));
        if (_stablePostDraw) {
          return suppDraw;  // stay at the draw level — boron's effect is stable, don't re-apply
        }
        return gp.asymCur + (suppDraw - gp.asymCur) * Math.exp(-(day - gp.drawDay) / gp.halfTime);
      };
      var _ghProd = function(day) {
        var p = 1;
        _ghParams.forEach(function(gp) { p *= (1 - _suppAt(gp, day)); });
        return p;
      };
      var _prodRef = _ghProd(_shbgRefDay);
      // Unsuppressed baseline SHBG + the SHBG value at the anchor.
      //  • measured : back it out of the measured draw (fixed by the snapshot).
      //  • population: the age baseline IS the unsuppressed value; suppress it to get the anchor.
      var _shbgBase, _shbgBw;
      if (_shbgMeas > 0) {
        _shbgBw = _shbgMeas;
        _shbgBase = (_prodRef > 0.05) ? _shbgBw / _prodRef : _shbgBw;
      } else {
        _shbgBase = _popShbg;
        _shbgBw = _shbgBase * _prodRef;
      }
      // Total T: measured, else inferred from the free-T anchor + baseline SHBG (Vermeulen inverse).
      var _ttNum = _ttMeas > 0 ? _ttMeas : _tcInvVermeulenTT(_mftNum, _shbgBw);
      var _vermBw = (_ttNum > 0 && _shbgBw > 0) ? _tcVermeulenFT(_ttNum, _shbgBw) : null;
      if (_vermBw) {
      // Lagged testosterone level: EMA of the modelled accumulation (SHBG responds over weeks).
      var _tlag = new Float64Array(totalDays + 1);
      var _alpha = 1 - Math.exp(-1 / TCALC_TSHBG_LAG_DAYS);
      _tlag[0] = total[0];
      for (var _li = 1; _li <= totalDays; _li++) _tlag[_li] = _tlag[_li - 1] + (total[_li] - _tlag[_li - 1]) * _alpha;
      var _tlagRef = _tlag[_shbgRefDay] || _tlag[0] || 1;   // appearance rate at the draw
      var _tFactor = function(day, beta) {
        var r = (_tlag[day] || _tlagRef) / _tlagRef;
        if (r <= 0) return 1;
        var f = Math.pow(r, -beta);
        return Math.max(0.35, Math.min(1.30, f));  // physiological clamp: ≤65% drop, ≤30% rise
      };
      // Testosterone's OWN dose-dependent SHBG suppression (the β power-law) is only trustworthy
      // with a MEASURED total T. In the population tiers we apply the GH/Boron (dose-driven)
      // suppression alone — so with no suppressors the curve stays flat at the anchor, and with
      // GH/Boron it shows their effect, without inventing a T-driven swing we can't support.
      var _useBeta = (_tier === 'measured');
      // Total T at the calibration anchor corresponds to total[_shbgRefDay] of modelled
      // drug. Everywhere else the modelled amount says how far above or below that the
      // user is, so total T must MOVE with it — pinning it at the anchor and only varying
      // SHBG made free T strictly proportional to dose, which (with the linearised
      // binding equation, fixed the same day) is what made a cycle projection read low.
      // FREE T, COMPUTED — not scaled. TT(t) = TT_base * total[t]/P, then Vermeulen.
      // Callers render total[t]*arr[t], so arr[t] = FT(t)/total[t]: the conversion from
      // appearance rate to free T at time t. There is no fitted constant anywhere here.
      var _mkArr = function(beta) {
        var arr = new Float64Array(totalDays + 1);
        for (var t = 0; t <= totalDays; t++) {
          var _tf = _useBeta ? _tFactor(t, beta) : 1;
          var _shbgT = Math.max(1, _shbgBase * _ghProd(t) * _tf);
          var _ttT = _ttAt(t);
          var _vermT = _tcVermeulenFT(_ttT, _shbgT);
          arr[t] = (total[t] > 0 && _vermT > 0) ? _vermT / total[t] : 0;
        }
        return arr;
      };
      // Personalise β from the user's own blood tests; fall back to the population default.
      var _betaFit = _tcFitBeta(_tcBwEntries);
      var _betaC  = _betaFit ? _betaFit.beta : TCALC_TSHBG_BETA;
      var _betaLo = _betaFit ? _betaFit.lo   : TCALC_TSHBG_BETA_LO;
      var _betaHi = _betaFit ? _betaFit.hi   : TCALC_TSHBG_BETA_HI;
      // β is testosterone's own SHBG-suppression exponent. Fitting it needs ≥2 (total-T,
      // SHBG) labs at different T levels, so with one draw we show the population value and
      // tell the user what unlocks a personal fit — it does NOT mean their bloodwork is unused.
      _betaAnnot = _betaFit ? ('β ' + _betaC.toFixed(2) + ' · ' + _betaFit.n + ' labs')
                            : ('β ' + TCALC_TSHBG_BETA.toFixed(2) + ' · population · add a 2nd lab');

      calFT_arr = _mkArr(_betaC);
      if (_tier === 'measured') {
        _calFTlo = _mkArr(_betaLo);
        _calFThi = _mkArr(_betaHi);
      } else {
        // Population tiers: a wide symmetric band reflecting the estimate's uncertainty,
        // drawn around the (suppression-aware) central curve.
        var _frac = (_tier === 'estimate') ? 0.35 : 0.20;
        _calFTlo = new Float64Array(totalDays + 1);
        _calFThi = new Float64Array(totalDays + 1);
        for (var _bi = 0; _bi <= totalDays; _bi++) {
          _calFTlo[_bi] = calFT_arr[_bi] * (1 - _frac);
          _calFThi[_bi] = calFT_arr[_bi] * (1 + _frac);
        }
      }
      if (hooks.shbg) hooks.shbg({ calFT: calFT, arr: calFT_arr, lo: _calFTlo, hi: _calFThi, refDay: _shbgRefDay, total: total, beta: _betaC, personalized: !!_betaFit, tier: _tier });

      // Modelled SHBG change at "now" vs the anchor, for the chart annotation.
      var _nowDay = Math.max(0, Math.min(totalDays, Math.round((Date.now() - firstDate.getTime()) / 86400000)));
      var _shbgNow = _shbgBase * _ghProd(_nowDay) * (_useBeta ? _tFactor(_nowDay, _betaC) : 1);
      var _shbgAnchor = _shbgBase * _ghProd(_shbgRefDay);
      var _shbgDelta = _shbgAnchor > 0 ? (_shbgNow / _shbgAnchor - 1) : 0;
      if (Math.abs(_shbgDelta) > 0.01) _ghAnnot = 'SHBG ' + (_shbgDelta < 0 ? '−' : '+') + Math.round(Math.abs(_shbgDelta) * 100) + '%';
      }
  }

  // If the SHBG model could not run (no measured SHBG and no population baseline — e.g. no
  // age on file), still render the estimate with a synthetic wide band so it's never blank.
  // Fallback when the SHBG model could not run (no measured SHBG and no population
  // baseline). Free T is still COMPUTED — Vermeulen at a fixed SHBG — never left as the
  // raw appearance rate. Before this, callers that read total[t]*calFT_arr[t] fell back to
  // scale=1 and plotted mg/day as if it were pmol/L (the Blood-Levels free-T line read 6.5).
  if (!calFT_arr && _ttAtDraw > 0 && _endogP > 0) {
    var _fbShbg = _shbgMeas0 > 0 ? _shbgMeas0 : _tcShbgBaselineForAge(
      (parseInt(_tcp.birthYear, 10) > 0) ? (new Date().getFullYear() - parseInt(_tcp.birthYear, 10)) : 0);
    if (!(_fbShbg > 0)) _fbShbg = 35;
    var _estFrac = (_tier === 'estimate') ? 0.35 : 0.20;
    calFT_arr = new Float64Array(totalDays + 1);
    _calFTlo  = new Float64Array(totalDays + 1);
    _calFThi  = new Float64Array(totalDays + 1);
    for (var _et = 0; _et <= totalDays; _et++) {
      var _fbT = _tcVermeulenFT(_ttAt(_et), _fbShbg);
      var _fbA = (total[_et] > 0 && _fbT > 0) ? _fbT / total[_et] : 0;
      calFT_arr[_et] = _fbA;
      _calFTlo[_et]  = _fbA * (1 - _estFrac);
      _calFThi[_et]  = _fbA * (1 + _estFrac);
    }
  }

  // NO ANCHOR NORMALISATION. The curve already passes through the measurement because
  // TT_base was solved from it — re-scaling here would reintroduce exactly the fitted
  // constant this rewrite removed, and would silently absorb any modelling error into it.
  // If the curve misses the lab, the MODEL is wrong and must be fixed, not rescaled.

  // Test hook: the displayed free-T value at the first plotted day (day 0).  With a
  // pre-cycle baseline anchor this must equal the measured baseline, i.e. the curve
  // starts at the baseline and rises — not below it.
  if (hooks.start) hooks.start(total[0] * (calFT_arr ? calFT_arr[0] : scale));
  // Estradiol prediction off the SAME modelled total-T curve (_ttAt). One pharmacology,
  // never a second model. Null until /systemic-interactions → estradiolModel has loaded.
  var _e2 = (typeof _tcE2Series === 'function')
    ? _tcE2Series(_ttAt, totalDays, _tcBwEntries, _tcAiMgPerDay(sorted, 14))
    : null;
  return { firstDate: firstDate, totalDays: totalDays, logDays: _logDays, total: total, calFT: calFT, scale: scale,
           e2: _e2,
           totalLo: totalLo, totalHi: totalHi, hasPkBand: hasPkBand,
           calFTPkLo: _calFTPkLo, calFTPkHi: _calFTPkHi,
           calFT_arr: calFT_arr, calFTlo: _calFTlo, calFThi: _calFThi, unitLabel: unitLabel,
           byComp: byComp, endog: endog,
           measuredFT: _mftNum, ghAnnot: _ghAnnot, betaAnnot: _betaAnnot, bfAnnot: _bfAnnot, tier: _tier, sorted: sorted };
}

// ── ESTER TRANSITION SOLVER ──────────────────────────────────────────────────
// Given the tail of an outgoing ester and a target free-T level, work out the
// cadence and the per-injection dose of the incoming ester — as a week-by-week
// ramp — that holds free T at the target while the tail decays.
//
// ⚠️ THIS INVERTS THE MODEL, IT DOES NOT INVENT ONE. Every candidate schedule is
// scored by _tcFreeTSeries — the same function that draws the curve, calibrated
// from the user's own bloodwork. There is no separate pharmacology here and there
// must never be: a solver that disagreed with the plotted curve would be telling
// the user two different things about the same protocol.
//
// It solves for the SCHEDULE, never for the TARGET. The user chooses the level;
// above the healthy-young-male ceiling the app says that is unmeasured territory
// (FREE_T_REFERENCE.above_ceiling_note) and still computes what was asked.
//
// Doses are quantised to whole syringe steps (default 0.1 ml) because that is what
// can actually be drawn. Quantising CHANGES the result, so every phase is re-scored
// after snapping and the returned levels are the snapped ones — never the
// continuous solution the bisection found.

// What a 1 ml syringe can actually be drawn to. 0.05 ml is five units on a 100-unit
// barrel — comfortably readable — and it matters far more than it looks: at 250 mg/ml
// the difference between 0.1 and 0.05 ml steps is the difference between a dose that
// sits flat for six weeks while the outgoing tail decays under it, and one that
// tracks the decay. Measured on the same solve: 0.1 ml holds 1367-1557 with four
// consecutive falling weeks, 0.05 ml holds 1398-1553, and 0.01 ml holds 1487-1553
// with no meaningful sag at all. The vial concentration never changed.
// ⚠️ 0.1 ml, BECAUSE THAT IS WHAT A SYRINGE CAN ACTUALLY BE DRAWN TO.
// Henrik, 2026-09-16: "A normal 1ml (smallest) syringe is hard to draw with precision
// smaller than 0,1 ml steps."
//
// This was 0.05, and the panel offered 0.025, on a measurement that is real and was
// beside the point: finer steps genuinely do reduce drift in the model — 0.1 → 0.05 →
// 0.01 ml took one solve from 13% to 10% to 4% — which is why a comment here called the
// step "the lever that matters". It is not a lever if the hand holding the syringe
// cannot move it. Solving to a precision the user cannot draw does not produce a better
// schedule, it produces a worse one described more confidently: the plan says 0.125 ml,
// the barrel gets 0.1 or 0.15, and the model is now wrong about a dose it chose itself.
//
// The honest lever is the CONCENTRATION. A thinner vial puts the same milligrams in more
// millilitres, which is a real gain in resolution rather than a claimed one, and the
// note in _tcSolveSchedule already points at it.
var _TC_SOLVE_STEP_ML   = 0.1;
var _TC_SOLVE_MAX_ITER  = 40;    // bisection depth; ~1e-6 mg on a 0–2000 bracket
var _TC_SOLVE_HI_MG     = 2000;  // upper bracket per injection
var _TC_SOLVE_DAMPING   = 0.5;   // see the note in the iteration loop  // upper bracket per injection

// Candidate cadences, in the shape _genInjBatches actually schedules.
// days[] for weekday-based dosing, freqVal/freqUnit for interval-based.
//
// ⚠️ DAILY IS SUPPORTED FOR EVERY ESTER — Henrik, 2026-09-09: "Daily injections
// must be supported for all esters." It is the shortest interval a user can
// actually choose, and for a fast ester it is the only one that holds a level:
// propionate at every-2-days ripples 82% on this model, and daily is what fixes
// that. Excluding it made the Dose Finder unable to answer the question at all
// for short esters.
//
// ONE LIST, BOTH SURFACES. The Dose Finder's dropdown and tcSolveTransition's
// candidate set are the same array on purpose — a second copy is how two screens
// start offering different schedules for the same drug.
//
// That does mean the transition solver now scores daily too, and for a long
// depot it should never WIN: the ranking's third key is fewer injections
// precisely so a flat-ripple ester cannot be handed 56 jabs to achieve what 4
// achieve (see the note there). Supporting a cadence the user picks and
// recommending it unprompted are different things, and only the first changes
// here.
var _TC_CADENCES = [
  {key:'daily', label:'Daily',                  freqVal:1, freqUnit:'days', perWeek:7},
  {key:'e2d',  label:'Every 2 days',            freqVal:2, freqUnit:'days', perWeek:3.5},
  {key:'e3d',  label:'Every 3 days',            freqVal:3, freqUnit:'days', perWeek:7/3},
  {key:'2xwk', label:'Twice weekly (Mon/Thu)',  days:[1,4],                 perWeek:2},
  {key:'1xwk', label:'Once weekly (Mon)',       days:[1],                   perWeek:1}
];

// ⚠️ A WEEKLY CADENCE STARTS WHEN THE PLAN STARTS, NOT ON A MONDAY.
// Henrik, 2026-09-17: "Why would first testosterone injection happen next week if
// protocol starts today?"
//
// Because the weekday cadences above named their days literally — Mon, and Mon/Thu —
// and _tcSolveDates walks forward from the start date taking the first match. A plan
// beginning on a Wednesday therefore did nothing for five days. The interval cadences
// never had this: they step from the start date, which is why it only ever bit the
// weekly options.
//
// The model was at least honest about it — it simulated the first dose on that later
// day too, so the curve was right — but the days are still lost, and they are the worst
// days to lose: the LOADING DOSE rides on the first injection. A front-load exists to
// close the gap in days rather than weeks, and it was sitting in the vial for most of a
// half-life before the plan opened.
//
// So the weekday set is rotated onto the start day: once weekly injects on the start
// day and every seventh day after, twice weekly on the start day and ~3.5 days later.
// Same cadence, same spacing, same solve — it just no longer waits for a Monday. The
// label follows, because "Once weekly (Mon)" on a Wednesday plan is the kind of caption
// that sends someone hunting for a bug that is not there.
var _TC_DAY_NAMES=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
function _tcAnchorCadence(cad, startDate){
  if(!cad||!cad.days||!cad.days.length||!startDate) return cad;
  var d=new Date(startDate+'T12:00:00');
  if(isNaN(d.getTime())) return cad;
  // Rotate by the gap between the cadence's own first day and the start weekday, so the
  // SPACING between days is preserved exactly — Mon/Thu is 3 then 4 days apart, and it
  // stays 3 then 4 wherever it lands.
  var shift=((d.getDay()-cad.days[0])%7+7)%7;
  if(!shift) return cad;
  var days=cad.days.map(function(x){ return (x+shift)%7; }).sort(function(a,b){return a-b;});
  var named=days.map(function(x){ return _TC_DAY_NAMES[x]; }).join('/');
  return Object.assign({}, cad, {days:days,
    label:cad.label.replace(/\([^)]*\)/, '('+named+')')});
}

function _tcSolveDayKey(d){
  return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
}
// Injection dates for one cadence over [start, start+weeks), as Date objects.
// ── A CAP ON INJECTIONS COUNTS THE ONES ALREADY TAKEN ───────────────────────
// Henrik, 2026-09-16: "Still setting injections to max 3 per week adds 3 more this week
// even though I already done 2."
//
// The cap chose which CADENCE could win and nothing else. A three-a-week cadence run
// from the plan's own start date lays three into the opening week regardless of what is
// already in the record for those same days, so a plan applied mid-week stacked its
// first week on top of two doses that had already gone in. The steady state was right
// all along; only the opening double-counted.
//
// ⚠️ NO CALENDAR WEEK. "Three a week" is enforced as "no 7-day window holds more than
// three". That needs no Monday and no agreement about where a week starts — and it is
// the stronger reading anyway: three on Friday, Saturday, Sunday and three again on
// Monday, Tuesday, Wednesday satisfies any calendar rule and is six injections in six
// days.
//
// ⚠️ ONE FUNCTION, BOTH SIDES. The solver calls this to score the schedule it proposes
// and the generator calls it to write the rows, so the curve and the record cannot
// disagree about which days carry a dose. Trimming in the generator alone would have
// been the quick fix and would have broken the rule at the top of CLAUDE.md: the plan
// would have been scored on days it never wrote.
//
// `takenMs` is the already-administered doses of THIS compound — the cap is per
// compound (Henrik, 2026-09-16: "3 testosterone"), not a budget of needles across
// everything scheduled that day.
function _injCapTrim(dates, takenMs, cap){
  if(!(cap>0)) return (dates||[]).slice();
  var win=(takenMs||[]).slice().sort(function(a,b){ return a-b; });
  var out=[];
  (dates||[]).forEach(function(d){
    var t=(d&&typeof d.getTime==='function')?d.getTime()
         :new Date(String(d)+'T12:00:00').getTime();
    if(!isFinite(t)) return;
    var lo=t-6*86400000;                       // the 7 days ENDING on this one
    var n=0;
    for(var i=0;i<win.length;i++) if(win[i]>=lo&&win[i]<=t) n++;
    if(n>=cap) return;                          // no room left in the window; skip it
    win.push(t);
    out.push(d);
  });
  return out;
}
// The already-taken doses of one compound, as epoch ms at local noon, from the logged
// record. Only the days around the plan's opening matter — the trim cannot bite once
// the schedule is running at its own cadence — so the curve log is plenty.
function _injTakenMs(compId, log){
  var cid=(typeof _tcCanonCompId==='function')?_tcCanonCompId(compId):compId;
  return (log||[]).filter(function(e){
    if(!e||!e.date) return false;
    var eid=(typeof _tcCanonCompId==='function')?_tcCanonCompId(e.compId||e.compound_id):(e.compId||e.compound_id);
    return eid===cid;
  }).map(function(e){ return new Date(e.date+'T12:00:00').getTime(); })
    .filter(function(t){ return isFinite(t); });
}

function _tcSolveDates(cad, startDate, weeks, opts){
  var out=[], start=new Date(startDate+'T12:00:00');
  var end=new Date(start.getTime()+weeks*7*86400000);
  if(cad.days&&cad.days.length){
    for(var d=new Date(start); d<end; d.setDate(d.getDate()+1))
      if(cad.days.indexOf(d.getDay())>=0) out.push(new Date(d));
  }else{
    var step=cad.freqUnit==='weeks'?cad.freqVal*7:cad.freqVal;
    for(var t=new Date(start); t<end; t.setDate(t.getDate()+step)) out.push(new Date(t));
  }
  // The cap counts what is already in the record, not just what this schedule adds.
  if(opts&&opts.cap>0) out=_injCapTrim(out, opts.takenMs, opts.cap);
  return out;
}
// Free-T series (pmol/L per day) for a set of injection events.
function _tcSolveSeries(events){
  var sorted=events.slice().sort(function(a,b){return a.date<b.date?-1:a.date>b.date?1:0;});
  if(!sorted.length) return null;
  var r=_tcFreeTSeries(sorted,{});
  if(!r) return null;
  var out=new Float64Array(r.totalDays+1);
  for(var t=0;t<=r.totalDays;t++) out[t]=r.total[t]*(r.calFT_arr?r.calFT_arr[t]:r.scale);
  return {ft:out, firstMs:r.firstDate.getTime(), totalDays:r.totalDays, tier:r.tier};
}
function _tcSolveDayIndex(ser,dateMs){
  return Math.max(0, Math.min(ser.totalDays, Math.round((dateMs-ser.firstMs)/86400000)));
}
// Mean / peak / trough of the free-T curve over a window.
function _tcSolveWindowStats(ser,fromMs,toMs){
  var a=_tcSolveDayIndex(ser,fromMs), b=_tcSolveDayIndex(ser,toMs);
  if(b<=a)b=a+1;
  var sum=0,n=0,pk=0,tr=Infinity;
  for(var t=a;t<=b&&t<=ser.totalDays;t++){
    var v=ser.ft[t]; sum+=v; n++;
    if(v>pk)pk=v; if(v<tr)tr=v;
  }
  return {mean:n?sum/n:0, peak:pk, trough:isFinite(tr)?tr:0};
}

// ⚠️ THE FLOOR APPLIES TO EVERY DOSE IN THE PLAN, NOT JUST THE ONE IT SETTLES AT.
// Henrik, 2026-09-16: "0,2ml is non negotiable."
//
// The candidate filter measured the floor on the SETTLED dose, on the reasoning that
// "a ramp's opening weeks are legitimately small while the outgoing ester is still
// carrying the level". That was true of a tapering ramp and false the moment a loading
// dose existed: a front-load is followed by a compensation week where the plan needs
// almost nothing, and on his own numbers that came out as 25 mg — 0.1 ml at 250 mg/ml,
// half his floor, scheduled as a real injection to tick off in Today.
//
// A dose below the floor is not a dose. It is met the way the panel copy has always
// promised — by injecting LESS OFTEN, never by rounding up — so a sub-floor week
// becomes a skipped injection and the schedule keeps the milligrams it was solved for
// in the weeks it can actually draw. Rounding up would be an overdose applied to
// satisfy a convenience rule, which is the one thing the floor must never cause.
//
// Applied after snapping in all three solvers and before the final evaluation, so the
// reported levels are the levels of the schedule the user will actually inject.
// ⚠️ A SKIPPED DOSE IS DEFERRED, NOT DISCARDED. Zeroing a sub-floor dose outright
// throws its milligrams away, and the level goes with them: on one measured solve two
// consecutive light weeks became a fourteen-day hole and the mean fell to 1207 against
// a 1400 target. The drug was never the problem — the NEEDLE was. So a dose under the
// floor is not given, and what it was owed rolls forward to the next injection that can
// afford it. A 25 mg-a-day plan under a 50 mg floor becomes 50 mg every other day: same
// weekly milligrams, half the needles, every one of them drawable.
//
// Both inputs are already whole syringe steps, so a carried dose stays on the grid — the
// carry can never produce a volume the snap would have rejected.
function _tcApplyFloor(doses, minMg){
  if(!(minMg>0)) return doses;
  var out=[], carry=0;
  for(var i=0;i<doses.length;i++){
    var d=(doses[i]||0)+carry;
    if(d>0 && d<minMg-1e-9){ out.push(0); carry=d; }   // owed, not lost
    else { out.push(d); carry=0; }
  }
  return out;
}

// Snap a dose to whole syringe steps — what can actually be drawn up.
function _tcSolveSnap(mg, stepMg){
  if(!(stepMg>0)) return Math.round(mg*10)/10;
  return Math.round(mg/stepMg)*stepMg;
}
// ── HOW THE SOLVE WORKS, AND WHY IT IS NOT A BISECTION ─────────────────────
// Bisecting each week against the model costs ~40 model rebuilds per week per
// cadence — 2,500+ rebuilds at ~85 ms each, which is four minutes on a phone. It
// also throws away the one thing that makes this tractable.
//
// total[] is EXACTLY linear in the candidate doses: each injection contributes
// ke*PkConc(dose*bioav*frac, ...), proportional to dose. Free T is then a smooth
// monotone function of total[]. So two probe runs give a per-week sensitivity
// (pmol/L per mg per injection) that is accurate enough to drive a fixed-point
// iteration, and 4-5 further rebuilds converge it. ~7 model calls per cadence
// instead of 640, and every value still comes from _tcFreeTSeries — the same
// function that draws the curve.
//
// ⚠️ THE CALIBRATION MUST BE PINNED BY HISTORY THAT PRE-DATES THE ANCHOR.
// TT_base is solved as TT_at_draw * P / total[anchorDay]. If a candidate injection
// lands on or before the anchor day it moves total[anchorDay], TT_base moves
// inversely, and the two cancel — the curve comes back pinned to the measurement no
// matter what dose was proposed, and the solver silently converges on nonsense.
// Candidates must start strictly AFTER the anchor. _tcSolveAnchorGuard checks it.

// ── WHY THE DOSE SEQUENCE IS CONSTRAINED, NOT JUST FITTED ───────────────────
// Hitting the target in every week independently is an UNDERSPECIFIED objective. A
// dose in week 0 is still largely on board in week 1, so "280 mg then 0 mg" hits the
// target in both weeks and is a perfectly good solution to the arithmetic — and a
// nonsensical instruction to give a person. The first working version produced
// exactly that.
//
// The physics says more: the outgoing ester's tail rises to a peak and then decays
// monotonically, so the top-up needed to hold a fixed level FALLS until that peak and
// RISES from then on. Imposing that shape is not smoothing for looks — it is the
// missing half of the problem statement.
//
// Pool-adjacent-violators gives the least-squares projection onto that shape, so the
// constraint costs the smallest change to the fitted doses that makes them monotone.
function _tcPava(v){
  var val=[], wt=[];
  for(var i=0;i<v.length;i++){
    var cv=v[i], cw=1;
    while(val.length&&val[val.length-1]>cv){
      var pv=val.pop(), pw=wt.pop();
      cv=(cv*cw+pv*pw)/(cw+pw); cw+=pw;
    }
    val.push(cv); wt.push(cw);
  }
  var out=[], k=0;
  for(var j=0;j<val.length;j++) for(var m=0;m<wt[j];m++) out[k++]=val[j];
  return out;
}
// Project onto "non-increasing up to the tail peak, non-decreasing after it".
function _tcMonotoneShape(doses, peakWeek){
  var W=doses.length;
  var p=Math.max(0,Math.min(W-1,peakWeek|0));
  var head=doses.slice(0,p+1).reverse();          // reversed => non-decreasing
  head=_tcPava(head).reverse();
  var tail=_tcPava(doses.slice(p));
  var out=head.slice(0,p).concat(tail);
  return out.map(function(d){return d>0?d:0;});
}

// Everything already on board or already committed, before this candidate ramp adds
// anything: the logged past plus whatever the protocol still has scheduled for the
// OTHER testosterone compounds. Every evaluator starts from this, so all three model
// the same world.
function _tcSolveBaseEvents(ctx){
  return (ctx.scheduled && ctx.scheduled.length)
    ? ctx.history.concat(ctx.scheduled)
    : ctx.history;
}

// Per-week mean free T for a candidate ramp. `doses[w]` is mg per injection in week w.
function _tcSolveEvaluate(ctx, cad, dates, doses){
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var evts=_tcSolveBaseEvents(ctx).slice();
  dates.forEach(function(d){
    var w=Math.floor((d.getTime()-startMs)/(7*86400000));
    var mg=doses[w]||0;
    if(mg>0) evts.push({compId:ctx.incomingId, doseMg:String(mg), date:_tcSolveDayKey(d)});
  });
  var ser=_tcSolveSeries(evts);
  if(!ser) return null;
  var weekly=[];
  for(var w2=0; w2<ctx.weeks; w2++){
    var f=startMs+w2*7*86400000;
    weekly.push(_tcSolveWindowStats(ser, f, f+7*86400000));
  }
  return {weekly:weekly, events:evts, series:ser};
}

// ── CHOOSING THE INTERVAL, PER PHASE ────────────────────────────────────────
// The interval is the other half of the dosing decision, and it does not have to be
// constant across a transition. Weekly load = dose ÷ interval, so for a given weekly
// requirement:
//
//   too LONG  and the per-injection dose is large -> a high peak, and peaks are what
//             drive side effects
//   too SHORT and the per-injection dose falls below one syringe step, so it cannot be
//             drawn at all, or lands on a step so coarse the weekly load is wrong
//
// Both bite hardest at the two ends of an ester transition: the first weeks need a
// tiny top-up (the outgoing tail is still high) and the last weeks need a full
// replacement dose. A single interval cannot serve both, which is why the level sagged
// between dose steps.
//
// The rule: take the SHORTEST interval that still puts the per-injection dose at or
// above the resolution floor. Shortest keeps the peak lowest, which is the stated
// priority; the floor is what stops it asking for an undrawable dose. Ties go to the
// interval whose quantised dose lands closest to the weekly requirement.
// WHAT ONE INJECTION A WEEK COSTS, in the same units as `ripple` (a fraction of the
// weekly mean). 0.01 = one percentage point of within-week swing per weekly injection.
//
// Calibrated to be a price, not a veto. On a 4.5-day ester daily (7/wk, ~7% ripple)
// against every-2-days (3.5/wk, ~14%) is a 7-point gap for 3.5 extra injections: at
// 0.01 the daily plan still wins, but by 3.5 points instead of 7, and any ester where
// the gap is narrower — cypionate at 8 d, undecanoate at 56 d, where every interval
// from daily to fortnightly ripples within a few points — now goes the other way. That
// is the intent: shorter intervals keep winning where the pharmacology actually pays
// for them, and stop winning where it does not.
//
// ⚠️ THIS IS A PREFERENCE, NOT A MEASUREMENT. Unlike every other constant in this
// solver it is not derived from anything — there is no study on what a wasted 0.08 ml
// of hub oil is worth against a percentage point of free-T swing. Change it on request,
// and do not let it grow large enough to pick a schedule that misses target: it is
// compared only AFTER worstSettled has decided, never against it.
var _TC_INJ_COST = 0.01;
// HOW FAR OFF TARGET A PLAN MAY SIT AND STILL BE CHOSEN FOR CONVENIENCE. Above this a
// candidate is inadmissible: it can still be offered as an alternative and still win
// when nothing does better, but no amount of saved injections promotes it over a plan
// that actually holds the level. 6% of target, matching the band the suite asserts a
// winner must hold.
var _TC_HOLD_TOL = 0.06;
// ⚠️ HOW FAR THE LEVEL MAY TRAVEL BETWEEN INJECTIONS AND STILL COUNT AS HOLDING.
// _TC_HOLD_TOL above is about where the level SITS — a band on the weekly means. This is
// the other half of the same claim: how far it may swing around them. Measured as
// worstSettled, the furthest the level ever gets from target once settled, peaks and
// troughs included.
//
// 0.30 is a floor under the word "holding", not a precision target. On his record at
// 1600 the candidates run 19% (daily-dithered), 24% (every 2 days), 26% (every 3 days),
// 40% (twice weekly) and 74% (once weekly) — so it admits every cadence that keeps him
// inside roughly 1100-2100 and refuses the two that do not. A tighter number would start
// excluding reasonable schedules on long esters; a looser one would let the 861-2785
// sawtooth back in on the strength of its average.
var _TC_HOLD_SWING = 0.30;
// THE SMALLEST DRAW WORTH SCHEDULING, in ml. Henrik, 2026-09-16: "Also set min injection
// to 0,1ml."
//
// Below this the syringe stops being the instrument the plan assumes. Detachable-needle
// dead space is ~0.07-0.10 ml, so a 0.05 ml dose leaves more oil in the hub than it
// delivers, and the graduations on a 1 ml barrel cannot be read to a fraction of it
// either. The model would go on treating it as an exact number.
//
// It constrains the CADENCE, never the dose. A schedule whose per-injection draw falls
// under the floor is excluded, so the solver reaches for a longer interval and a bigger
// draw — it does not round the dose up, which would silently overdose to satisfy a
// convenience rule. Same shape as maxInjPerWeek, and for the same reason.
// ⚠️ 0.2 ml. Henrik, 2026-09-16, giving it per concentration: "With 250mg/mil 50mg is a
// reasonable minimum lowest dose for a single injection. For a 200mg/mil 40mg and
// 100mg/ml 20mg." All three are the same draw — 50/250, 40/200 and 20/100 are each
// 0.2 ml — so the floor is volumetric and the milligrams are what it looks like at the
// vial in hand. Stored in ml for that reason; the panel shows the mg.
//
// Was 0.1, which was half of what he meant: "set min injection to 0,1ml" was the size he
// could no longer measure, not the smallest he would inject.
var _TC_MIN_ML = 0.2;
var _TC_IV_CANDIDATES = [1, 2, 3, 4, 5, 7, 10, 14];
// A dose below this many syringe steps cannot be set accurately enough to be worth
// scheduling — two steps means a ±½-step rounding error is ≤25% of the dose.
var _TC_IV_MIN_STEPS = 2;

// TWO PRESSURES PULL THE INTERVAL IN OPPOSITE DIRECTIONS, and neither wins outright:
//
//   shorter -> lower peak (peaks drive sides), but COARSER weekly resolution, because
//              one syringe step is spread over more injections. At 12.5 mg steps, daily
//              dosing moves the weekly load 87.5 mg at a time.
//   longer  -> finer weekly resolution and a drawable dose when the requirement is
//              small, but a higher peak.
//
// The first attempt at this picked, per week, whichever interval hit the weekly load
// most accurately. That let accuracy outrank everything and the interval chattered
// — 5,5,5,5,5,5,3,3,3,1,4,3,3,2,2,3 — which is both unusable and worse on the metric
// (31% worst against 11% for a plain fixed E2D).
//
// So the interval is not chosen by a formula. A few coherent STRATEGIES are generated,
// each keeping the per-injection dose inside a band of syringe steps with hysteresis so
// it changes only when it has to, and each is scored by the same model as everything
// else. Whichever actually holds the target best wins. That is the same principle the
// rest of this solver runs on: propose, measure, rank — never assert.
function _tcIvForLoad(weeklyMg, stepMg, maxIv, curIv, loSteps, hiSteps){
  if(!(weeklyMg>0)||!(stepMg>0)) return curIv||maxIv;
  var stepsAt=function(iv){ return Math.round((weeklyMg*iv/7)/stepMg); };
  // Keep the current interval while it still lands inside the band — that is the
  // hysteresis, and it is what stops one-week wobbles rewriting the schedule.
  if(curIv){
    var st=stepsAt(curIv);
    if(st>=loSteps&&st<=hiSteps&&curIv<=maxIv) return curIv;
  }
  // Otherwise take the SHORTEST interval that reaches the floor — shortest keeps the
  // peak down, which is the stated priority — and only lengthen when nothing else does.
  for(var i=0;i<_TC_IV_CANDIDATES.length;i++){
    var iv=_TC_IV_CANDIDATES[i];
    if(maxIv&&iv>maxIv) continue;
    var st2=stepsAt(iv);
    if(st2>=loSteps&&st2<=hiSteps) return iv;
  }
  for(var j=0;j<_TC_IV_CANDIDATES.length;j++){
    var iv2=_TC_IV_CANDIDATES[j];
    if(maxIv&&iv2>maxIv) continue;
    if(stepsAt(iv2)>=loSteps) return iv2;
  }
  return maxIv||_TC_IV_CANDIDATES[_TC_IV_CANDIDATES.length-1];
}
// Build a whole interval schedule for one band, walking forward so hysteresis applies.
function _tcIvSchedule(loadWk, stepMg, maxIv, loSteps, hiSteps){
  var out=[], cur=null;
  for(var w=0;w<loadWk.length;w++){
    cur=_tcIvForLoad(loadWk[w], stepMg, maxIv, cur, loSteps, hiSteps);
    out.push(cur);
  }
  return out;
}
// The bands tried. Narrow-and-low favours short intervals and low peaks; wide-and-high
// favours fewer, larger injections and finer weekly control.
var _TC_IV_BANDS = [[2,4],[2,6],[3,8],[4,12],[6,20]];

// ── VARIABLE-CADENCE SOLVE ──────────────────────────────────────────────────
// Solves the weekly LOAD first, then expresses each week as (interval, dose). The
// fixed-interval path solves per-injection mg directly, which silently fixes the
// weekly load to a multiple of stepMg×7/interval — the granularity that made the level
// sag between steps. Working in weekly mg removes that: the interval is free to change
// so the load can land where it needs to.
//
// Scored by the same _tcSolveEvaluate as everything else, on a schedule built from the
// per-week intervals, so the number reported is the number the model produces.
function _tcSolveDatesPhased(startDate, weeks, ivByWeek){
  var out=[], start=new Date(startDate+'T12:00:00');
  var w=0;
  while(w<weeks){
    var iv=ivByWeek[w]||1;
    // Run this interval until the week it changes, counting from THIS phase's start —
    // the same origin the generator uses, or the preview would not match the schedule.
    var wEnd=w; while(wEnd<weeks && (ivByWeek[wEnd]||1)===iv) wEnd++;
    var segStart=new Date(start.getTime()+w*7*86400000);
    var segEnd=new Date(start.getTime()+wEnd*7*86400000);
    for(var t=new Date(segStart); t<segEnd; t.setDate(t.getDate()+iv)) out.push({d:new Date(t), w:w, iv:iv});
    w=wEnd;
  }
  return out;
}
function _tcSolveEvaluatePhased(ctx, sched, mgByWeek){
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var evts=_tcSolveBaseEvents(ctx).slice();
  sched.forEach(function(s){
    var wk=Math.floor((s.d.getTime()-startMs)/(7*86400000));
    var mg=mgByWeek[wk]||0;
    if(mg>0) evts.push({compId:ctx.incomingId, doseMg:String(mg), date:_tcSolveDayKey(s.d)});
  });
  var ser=_tcSolveSeries(evts);
  if(!ser) return null;
  var weekly=[];
  for(var w2=0; w2<ctx.weeks; w2++){
    var f=startMs+w2*7*86400000;
    weekly.push(_tcSolveWindowStats(ser, f, f+7*86400000));
  }
  return {weekly:weekly, events:evts};
}
function _tcSolveVariable(ctx, opts){
  opts=opts||{};
  var stepMg=ctx.concMgPerMl*(ctx.stepMl||_TC_SOLVE_STEP_ML);
  var W=ctx.weeks;
  var cd=_tcCompInfo(ctx.incomingId);
  // Cap the interval at roughly the ester's half-life. Beyond that the peak-to-trough
  // swing climbs fast, and the user's priority is explicitly to hold peaks down.
  var maxIv=Math.max(1, Math.round((cd.halfLifeDays||3)));

  // Reference pass at a fixed short interval, purely to learn the weekly LOAD needed.
  var refIv=Math.max(1,Math.min(2,maxIv));
  var refSched=_tcSolveDatesPhased(ctx.startDate,W,new Array(W).fill(refIv));
  var base=_tcSolveEvaluatePhased(ctx, refSched, new Array(W).fill(0));
  var probeMg=Math.max(stepMg,50);
  var probe=_tcSolveEvaluatePhased(ctx, refSched, new Array(W).fill(probeMg));
  if(!base||!probe) return null;
  var sens=[], neg=0;
  for(var w=0;w<W;w++){
    var dz=(probe.weekly[w].mean-base.weekly[w].mean)/probeMg;
    if(dz<-1e-9)neg++;
    sens.push(dz>1e-9?dz:0);
  }
  if(neg>0) return {degenerate:true, negWeeks:neg};
  var firstSens=sens.find(function(v){return v>0;})||0;

  // Weekly mg per reference injection -> weekly load.
  var perWkRef=7/refIv;
  // ⚠️ NEVER INVERT AGAINST A LOADING-PHASE SENSITIVITY.
  // sens[w] is probed with a UNIFORM dose, so early weeks report only the fraction of
  // the plateau that has accumulated BY THEN. Dividing a week's whole gap by that
  // deflated number demands a dose big enough to close the gap INSIDE that week — it
  // treats a week-0 dose as a week-0 instrument, when the dose goes on working for
  // weeks. That is the week-0 loading spike and the overshoot behind it.
  // "Why would week 0 have a fixed target???" — it should not. The target is the level
  // the schedule SETTLES at; the loading weeks are how it gets there, and with a long
  // ester it cannot get there at any dose that is safe afterwards. Confined to the
  // loading weeks: past them the low reading is real, and clamping there ran the whole
  // schedule under target.
  var _vl=_tcCompInfo(ctx.incomingId);
  var _loadWv=Math.min(W-1,Math.max(1,Math.ceil(4*(_vl.halfLifeDays||3)/7)));
  var sensRefV=0,_srv=0;
  for(var _sv2=_loadWv;_sv2<W;_sv2++){ if(sens[_sv2]>0){sensRefV+=sens[_sv2];_srv++;} }
  sensRefV=_srv?sensRefV/_srv:0;
  var loadWk=[];
  for(var s0=0;s0<W;s0++){
    var k=sens[s0]>0?sens[s0]:firstSens;
    if(s0<_loadWv&&sensRefV>k)k=sensRefV;
    var perInj=k>0?Math.max(0,(ctx.targetPmol-base.weekly[s0].mean)/k):0;
    loadWk.push(perInj*perWkRef);
  }
  // Same shape constraint and damping as the fixed path — the tail decays monotonically
  // once past its peak, so the required LOAD does too.
  var peakWeek=0,peakVal=-Infinity;
  for(var pw=0;pw<W;pw++){ if(base.weekly[pw].mean>peakVal){peakVal=base.weekly[pw].mean;peakWeek=pw;} }
  loadWk=_tcMonotoneShape(loadWk,peakWeek);

  var ivWk=[], mgWk=[], evalRes=null;
  for(var it=0; it<(opts.iters||6); it++){
    // Try every band on the current load profile and keep the one the MODEL says
    // holds the target best, rather than trusting any single heuristic.
    var bestBand=null;
    for(var bi=0; bi<_TC_IV_BANDS.length; bi++){
      var iv2=_tcIvSchedule(loadWk, stepMg, maxIv, _TC_IV_BANDS[bi][0], _TC_IV_BANDS[bi][1]);
      var mg2=[];
      for(var q2=0;q2<W;q2++){
        var per=loadWk[q2]*iv2[q2]/7;
        mg2.push(loadWk[q2]>0?Math.max(0,Math.round(per/stepMg)*stepMg):0);
      }
      var sc=_tcSolveEvaluatePhased(ctx,_tcSolveDatesPhased(ctx.startDate,W,iv2),mg2);
      if(!sc) continue;
      var wst=0;
      for(var z2=(W>1?1:0);z2<sc.weekly.length;z2++){
        var a1=Math.abs(sc.weekly[z2].peak-ctx.targetPmol), a2=Math.abs(sc.weekly[z2].trough-ctx.targetPmol);
        if((a1>a2?a1:a2)>wst)wst=(a1>a2?a1:a2);
      }
      if(!bestBand||wst<bestBand.wst) bestBand={iv:iv2, mg:mg2, sc:sc, wst:wst};
    }
    if(!bestBand) return null;
    ivWk=bestBand.iv; mgWk=bestBand.mg; evalRes=bestBand.sc;
    var moved=0;
    for(var w2=0;w2<W;w2++){
      var k2=sens[w2]>0?sens[w2]:firstSens;
      if(w2<_loadWv&&sensRefV>k2)k2=sensRefV;
      if(!(k2>0)) continue;
      var deltaPerInj=_TC_SOLVE_DAMPING*(ctx.targetPmol-evalRes.weekly[w2].mean)/k2;
      var next=Math.max(0, loadWk[w2]+deltaPerInj*perWkRef);
      moved=Math.max(moved,Math.abs(next-loadWk[w2]));
      loadWk[w2]=next;
    }
    loadWk=_tcMonotoneShape(loadWk,peakWeek);
    if(moved<stepMg*0.1) break;
  }
  var finalSched=_tcSolveDatesPhased(ctx.startDate,W,ivWk);
  var _settledDrawV=0;
  for(var sdv=mgWk.length-1; sdv>=0; sdv--){ if(mgWk[sdv]>0){ _settledDrawV=mgWk[sdv]; break; } }
  mgWk=_tcApplyFloor(mgWk, ctx.minMl>0?ctx.concMgPerMl*ctx.minMl:0);
  var fin=_tcSolveEvaluatePhased(ctx, finalSched, mgWk);
  if(!fin) return null;

  // Phases: a new one wherever the interval OR the dose changes.
  var phases=[], prevIv=null, prevMg=null;
  for(var pz=0;pz<W;pz++){
    if(prevIv===null||ivWk[pz]!==prevIv||Math.abs(mgWk[pz]-prevMg)>=stepMg*0.5){
      phases.push({w:pz, mg:mgWk[pz], iv:ivWk[pz],
                   ml:Math.round((mgWk[pz]/ctx.concMgPerMl)*100)/100,
                   perWeek:Math.round(mgWk[pz]*7/ivWk[pz])});
      prevIv=ivWk[pz]; prevMg=mgWk[pz];
    }
  }
  var weekly=fin.weekly.map(function(x,i){return {week:i,mean:x.mean,peak:x.peak,trough:x.trough,
                                                 mg:mgWk[i], iv:ivWk[i]};});
  // ⚠️ ALL THREE SOLVERS MUST SCORE ON THE SAME WINDOW.
  // This skipped week 0 only, while the fixed and daily paths skip a settling window
  // derived from the incoming ester (three weeks for enanthate). `worst` was therefore
  // measured over a different span for each solver — and the three are ranked directly
  // against each other on it, so the variable path was carrying two extra of the
  // hardest weeks and losing for it. The window is a property of the ester, not of
  // which solver happened to produce the plan.
  var _vi=_tcCompInfo(ctx.incomingId);
  var settleWeeks=Math.min(W-1, Math.max(1, Math.ceil(4*(_vi.halfLifeDays||3)/7)));
  var from=(W>1)?settleWeeks:0, rp=0,rn=0,err=0,en=0,wLo=Infinity,wHi=0,worst=0;
  for(var z=from;z<weekly.length;z++){
    if(weekly[z].mean>0){ rp+=(weekly[z].peak-weekly[z].trough)/weekly[z].mean; rn++; }
    err+=Math.abs(weekly[z].mean-ctx.targetPmol); en++;
    if(weekly[z].mean<wLo)wLo=weekly[z].mean;
    if(weekly[z].mean>wHi)wHi=weekly[z].mean;
    var dh=weekly[z].peak-ctx.targetPmol, dl=ctx.targetPmol-weekly[z].trough;
    var dv=(dh>dl?dh:dl);
    if(dv>worst)worst=dv;
  }
  // …and, as in the other two, an overshoot inside the settling window is scored even
  // though the undershoot there is not.
  for(var zv=0;zv<from&&zv<weekly.length;zv++){
    var ov=weekly[zv].peak-ctx.targetPmol;
    if(ov>worst)worst=ov;
  }
  var worstSettledV=0;
  for(var wsv=from; wsv<weekly.length; wsv++){
    var vHi=weekly[wsv].peak-ctx.targetPmol, vLo=ctx.targetPmol-weekly[wsv].trough;
    var vd=(vHi>vLo?vHi:vLo);
    if(vd>worstSettledV)worstSettledV=vd;
  }
  worstSettledV=ctx.targetPmol>0?worstSettledV/ctx.targetPmol:Infinity;
  return {worstSettled:worstSettledV,
          cadence:{key:'variable', label:'Variable interval', variable:true}, settleWeeks:settleWeeks,
          phases:phases, weekly:weekly, doses:mgWk, intervals:ivWk, settledDraw:_settledDrawV,
          ripple:rn?rp/rn:Infinity,
          drift:(isFinite(wLo)&&ctx.targetPmol>0)?((wHi-wLo)/ctx.targetPmol):Infinity,
          worst:ctx.targetPmol>0?worst/ctx.targetPmol:Infinity,
          meanErr:en?err/en:Infinity,
          lowPmol:isFinite(wLo)?wLo:0, highPmol:wHi,
          settledDrift:0, settledErr:0, stepPmol:0, stepMg:stepMg,
          events:fin.events, baseWeekly:base.weekly};
}

// Daily evaluator. Module-level, like the other two, so tests can stub every path the
// solver can take — a closure here meant the degenerate-calibration guard could be
// stubbed for the fixed and phased paths but not this one, and the daily path then saw
// the real model and won, making the guard look broken.
function _tcSolveEvaluateDaily(ctx, days, mgByDay){
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var evts=_tcSolveBaseEvents(ctx).slice();
  for(var k=0;k<days.length;k++){
    if(mgByDay[k]>0) evts.push({compId:ctx.incomingId, doseMg:String(mgByDay[k]), date:_tcSolveDayKey(days[k])});
  }
  var ser=_tcSolveSeries(evts);
  if(!ser) return null;
  var weekly=[];
  for(var w=0;w<ctx.weeks;w++){ var f=startMs+w*7*86400000;
    weekly.push(_tcSolveWindowStats(ser,f,f+7*86400000)); }
  return {weekly:weekly, events:evts};
}

// ── DAILY, WITH THE DOSE VARYING BETWEEN DAYS ───────────────────────────────
// The best schedule for coming off a long ester, and the one that dissolves the
// interval trade-off entirely. Daily injections give the lowest possible peak; letting
// the dose differ between days gives the finest possible control of the weekly load,
// because alternating two adjacent syringe steps puts the weekly average anywhere
// between them. A fixed interval with a uniform dose can have one or the other.
//
// The dose sequence is error diffusion: each day take the step nearest the running
// requirement and carry the rounding error into the next day. Over a week that lands
// the average on the requirement while only ever using two adjacent, drawable doses —
// e.g. 50 50 62.5 50 50 50 62.5.
//
// Measured against a Nebido tail at 250 mg/ml and 0.05 ml steps, target 1400: holds
// 1-3% off target from week 4 onward with 8% within-week ripple, where a fixed
// every-2-days wanders up to 8% off and is still drifting down at week 15 at 14%.
function _tcSolveDailyDither(ctx, opts){
  opts=opts||{};
  var stepMg=ctx.concMgPerMl*(ctx.stepMl||_TC_SOLVE_STEP_ML);
  var W=ctx.weeks, D=W*7;
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var days=[]; for(var i=0;i<D;i++) days.push(new Date(startMs+i*86400000));

  var evalDaily=function(mgByDay){ return _tcSolveEvaluateDaily(ctx,days,mgByDay); };
  var zero=evalDaily(new Array(D).fill(0));
  var probeMg=Math.max(stepMg*2,25);
  var probe=evalDaily(new Array(D).fill(probeMg));
  if(!zero||!probe) return null;
  var sens=[], neg=0;
  for(var w2=0;w2<W;w2++){
    var dz=(probe.weekly[w2].mean-zero.weekly[w2].mean)/probeMg;
    if(dz<-1e-9)neg++;
    sens.push(dz>1e-9?dz:0);
  }
  if(neg>0) return {degenerate:true, negWeeks:neg};
  var firstS=sens.find(function(v){return v>0;})||0;

  // ⚠️ NEVER INVERT AGAINST A LOADING-PHASE SENSITIVITY.
  // sens[w] is probed with a UNIFORM dose, so early weeks report only the fraction of
  // the plateau that has accumulated BY THEN. Dividing a week's whole gap by that
  // deflated number demands a dose big enough to close the gap INSIDE that week — it
  // treats a week-0 dose as a week-0 instrument, when the dose goes on working for
  // weeks. That is the week-0 loading spike and the overshoot behind it.
  // "Why would week 0 have a fixed target???" — it should not. The target is the level
  // the schedule SETTLES at; the loading weeks are how it gets there, and with a long
  // ester it cannot get there at any dose that is safe afterwards. Confined to the
  // loading weeks: past them the low reading is real, and clamping there ran the whole
  // schedule under target.
  var _dl=_tcCompInfo(ctx.incomingId);
  var _loadW=Math.min(W-1,Math.max(1,Math.ceil(4*(_dl.halfLifeDays||3)/7)));
  var sensRef=0,_srn=0;
  for(var _sr=_loadW;_sr<W;_sr++){ if(sens[_sr]>0){sensRef+=sens[_sr];_srn++;} }
  sensRef=_srn?sensRef/_srn:0;
  var needW=[];
  for(var s0=0;s0<W;s0++){
    var k0=sens[s0]>0?sens[s0]:firstS;
    if(s0<_loadW&&sensRef>k0)k0=sensRef;
    needW.push(k0>0?Math.max(0,(ctx.targetPmol-zero.weekly[s0].mean)/k0):0);
  }
  var peakWeek=0,pv=-Infinity;
  for(var pw=0;pw<W;pw++){ if(zero.weekly[pw].mean>pv){pv=zero.weekly[pw].mean;peakWeek=pw;} }
  needW=_tcMonotoneShape(needW,peakWeek);

  // ONE CANONICAL PATTERN PER WEEKLY LOAD. Running the error diffusion continuously
  // across week boundaries let the carry rotate the pattern from week to week without
  // changing the weekly total — weeks 4 and 5 both came out at 238 mg/wk but as
  // "25 37.5 37.5 37.5 25 37.5 37.5" and "37.5 25 37.5 37.5 25 37.5 37.5". Those are
  // the same instruction written two ways, and they split into two phases the user has
  // to read as if something changed.
  //
  // Instead the week's total is quantised to whole steps and those steps are spread as
  // evenly as possible across the seven days. The same weekly load always yields the
  // same pattern, so consecutive equal weeks collapse into one phase.
  // The pattern still spreads the week across all seven days — that is the whole reason
  // this mode resolves finer than a fixed daily dose. The draw floor is applied to the
  // finished daily array instead, where it can defer a sub-floor dose to the next day
  // that can afford it; enforcing it here would have to decide the spacing blind, a week
  // at a time, and would strand whatever the week could not spend.
  function weekPattern(perDayMg){
    var totalSteps=Math.max(0,Math.round(perDayMg*7/stepMg));
    var base=Math.floor(totalSteps/7), extra=totalSteps%7;
    var pat=[];
    for(var i2=0;i2<7;i2++) pat.push(base*stepMg);
    // Spread the leftover steps evenly rather than clumping them at the start, so the
    // within-week peaks stay as flat as the dose resolution allows.
    for(var e2=0;e2<extra;e2++) pat[Math.round(e2*7/extra)%7]+=stepMg;
    return pat;
  }
  function dither(nw){
    var out=[];
    for(var w4=0;w4<W;w4++){
      var pat=weekPattern(nw[w4]);
      for(var d4=0;d4<7;d4++) out.push(pat[d4]);
    }
    return out;
  }
  var mg=dither(needW), res=null;
  for(var it=0; it<(opts.iters||10); it++){
    res=evalDaily(mg);
    if(!res) return null;
    var moved=0;
    for(var w3=0;w3<W;w3++){
      var k3=sens[w3]>0?sens[w3]:firstS;
      if(w3<_loadW&&sensRef>k3)k3=sensRef;   // the correction repeats the seed's inversion
      if(!(k3>0)) continue;
      var nx=Math.max(0, needW[w3]+_TC_SOLVE_DAMPING*(ctx.targetPmol-res.weekly[w3].mean)/k3);
      moved=Math.max(moved,Math.abs(nx-needW[w3]));
      needW[w3]=nx;
    }
    needW=_tcMonotoneShape(needW,peakWeek);
    mg=dither(needW);
    if(moved<stepMg*0.05) break;
  }
  // Daily array: one entry per injection, so the floor lands on each needle rather than
  // on a weekly average. This is the mode the floor bites hardest in — 25 mg a day at
  // 250 mg/ml is 0.1 ml — and it is supposed to: the answer is fewer, bigger draws.
  mg=_tcApplyFloor(mg, ctx.minMl>0?ctx.concMgPerMl*ctx.minMl:0);
  // ⚠️ FOR A DITHERED PLAN THE FLOOR IS A QUESTION ABOUT THE WEEK, NOT THE DAY.
  // The carry gives the week as many needles as it can afford and defers the rest, so
  // the per-day figure is an outcome of the floor rather than a test of it. What can
  // still fail is a settled week whose whole total is under one floor dose — there the
  // carry never clears and the steady state is injections drifting further apart
  // forever, which is a longer interval badly expressed. So the filter is handed the
  // settled week's TOTAL when that total cannot afford a single dose, and the dose the
  // plan actually schedules when it can. Zero means "wants nothing", which is legitimate
  // under a heavy outgoing tail.
  var _floorMgD=ctx.minMl>0?ctx.concMgPerMl*ctx.minMl:0;
  var _lastWkTotal=(needW[W-1]||0)*7;
  var _settledDrawD=0;
  if(_lastWkTotal>0){
    if(_floorMgD>0&&_lastWkTotal<_floorMgD-1e-9){
      _settledDrawD=_lastWkTotal;              // cannot afford one dose: excluded
    }else{
      for(var sdd=mg.length-1; sdd>=Math.max(0,mg.length-7); sdd--){
        if(mg[sdd]>0){ _settledDrawD=mg[sdd]; break; }
      }
    }
  }
  var fin=evalDaily(mg);
  if(!fin) return null;

  // A phase per WEEKLY-LOAD change.
  // ⚠️ KEYED ON THE WEEK'S TOTAL, NOT ON THE EXACT PATTERN. This keyed on the seven
  // doses, which was the same thing back when a given weekly load always dithered to
  // the same pattern. The draw floor's carry broke that: it defers a sub-floor dose to
  // the next day that can afford it, so the pattern now depends on what came before and
  // two weeks with an identical load can arrange it differently — 30/20/20/0/30/20/20
  // and 20/20/20/20/20/20/20 are both 140 mg. Emitting a phase for that prints two rows
  // reading "20 mg" back to back, which is exactly the wall of identical rows the step
  // function exists to avoid. The weekly load is what the user reads and acts on; a
  // reshuffle inside the week at the same total is not a new instruction.
  var phases=[], prevKey=null;
  for(var pz=0;pz<W;pz++){
    var pat=mg.slice(pz*7,pz*7+7);
    var pkey=String(Math.round(pat.reduce(function(a,b){return a+b;},0)*10)/10);
    if(pkey!==prevKey){
      var avg=pat.reduce(function(a,b){return a+b;},0);
      phases.push({w:pz, iv:1, pattern:pat.map(function(x){return Math.round(x*10)/10;}),
                   mg:avg/7, ml:Math.round((avg/7/ctx.concMgPerMl)*100)/100,
                   perWeek:Math.round(avg)});
      prevKey=pkey;
    }
  }
  var _di=_tcCompInfo(ctx.incomingId);
  var settleWeeks=Math.min(W-1,Math.max(1,Math.ceil(4*(_di.halfLifeDays||3)/7)));
  // What the SMALLEST possible schedule change is worth. Dithering makes that one extra
  // step on ONE day of the week, so the effective weekly resolution is seven times finer
  // than a fixed daily dose — which is the whole reason this mode exists, and why the
  // coarse-step warning usually should not fire for it.
  // ⚠️ DECLARED BEFORE IT IS READ. `from` was declared on the line AFTER this loop,
  // so var-hoisting made it undefined here: `sq=undefined; sq<W` is false, the loop
  // never ran, sensAvg stayed 0 and stepPmol was always 0 — the coarse-step warning
  // could never fire in dithered mode, which is the one mode where the step size is
  // the whole argument.
  var from=(W>1)?settleWeeks:0;
  var sensAvg=0,sn=0;
  for(var sq=from;sq<W;sq++){ if(sens[sq]>0){sensAvg+=sens[sq];sn++;} }
  sensAvg=sn?sensAvg/sn:0;
  var stepPmolDaily=sensAvg*stepMg/7;
  var rp=0,rn=0,err=0,en=0,wLo=Infinity,wHi=0,worst=0;
  for(var z=from;z<fin.weekly.length;z++){
    var x=fin.weekly[z];
    if(x.mean>0){ rp+=(x.peak-x.trough)/x.mean; rn++; }
    err+=Math.abs(x.mean-ctx.targetPmol); en++;
    if(x.mean<wLo)wLo=x.mean; if(x.mean>wHi)wHi=x.mean;
    var dh=x.peak-ctx.targetPmol, dl=ctx.targetPmol-x.trough;
    var dd=(dh>dl?dh:dl);
    if(dd>worst)worst=dd;
  }
  // Same rule as the fixed scorer: an overshoot inside the settling window is a real
  // defect of the schedule, so it is scored even though the weeks below target are not.
  for(var zo=0;zo<from&&zo<fin.weekly.length;zo++){
    var over=fin.weekly[zo].peak-ctx.targetPmol;
    if(over>worst)worst=over;
  }
  var worstSettledD=0;
  for(var wsd=from; wsd<fin.weekly.length; wsd++){
    var dHi2=fin.weekly[wsd].peak-ctx.targetPmol, dLo2=ctx.targetPmol-fin.weekly[wsd].trough;
    var dd2=(dHi2>dLo2?dHi2:dLo2);
    if(dd2>worstSettledD)worstSettledD=dd2;
  }
  worstSettledD=ctx.targetPmol>0?worstSettledD/ctx.targetPmol:Infinity;
  return {worstSettled:worstSettledD,
          cadence:{key:'daily-dither', label:'Daily, dose varies by day', dithered:true, days:null, freqVal:1, freqUnit:'days'},
          phases:phases, weekly:fin.weekly.map(function(x,i){return {week:i,mean:x.mean,peak:x.peak,trough:x.trough,mg:mg[i*7]};}),
          doses:mg, settledDraw:_settledDrawD, ripple:rn?rp/rn:Infinity,
          drift:(isFinite(wLo)&&ctx.targetPmol>0)?((wHi-wLo)/ctx.targetPmol):Infinity,
          worst:ctx.targetPmol>0?worst/ctx.targetPmol:Infinity,
          meanErr:en?err/en:Infinity, lowPmol:isFinite(wLo)?wLo:0, highPmol:wHi,
          settleWeeks:settleWeeks, settledDrift:0, settledErr:0, stepPmol:stepPmolDaily, stepMg:stepMg,
          events:fin.events, baseWeekly:zero.weekly};
}

// Solve a whole transition for ONE cadence.
function _tcSolveForCadence(ctx, cad, opts){
  opts=opts||{};
  var stepMg=ctx.concMgPerMl*(ctx.stepMl||_TC_SOLVE_STEP_ML);
  var dates=_tcSolveDates(cad, ctx.startDate, ctx.weeks,
    {cap:ctx.maxInjPerWeek, takenMs:_injTakenMs(ctx.incomingId, ctx.history)});
  if(!dates.length) return null;
  var W=ctx.weeks;

  // 1. The tail alone — no new ester at all.
  var zero=new Array(W).fill(0);
  var base=_tcSolveEvaluate(ctx, cad, dates, zero);
  if(!base) return null;

  // 2. One probe at a reference dose, to measure how much a mg is worth each week.
  var probeMg=Math.max(stepMg, 100);
  var probe=_tcSolveEvaluate(ctx, cad, dates, new Array(W).fill(probeMg));
  if(!probe) return null;

  var sens=[], negSens=0;
  for(var w=0; w<W; w++){
    var dz=(probe.weekly[w].mean-base.weekly[w].mean)/probeMg;
    if(dz<-1e-9)negSens++;
    sens.push(dz>1e-9?dz:0);       // 0 = this week is unreachable by dosing
  }
  // ⚠️ NON-PHYSICAL SENSITIVITY MEANS THE CALIBRATION IS DEGENERATE, NOT THAT THE
  // SCHEDULE IS HARD. Adding testosterone cannot lower testosterone. When it appears
  // to, the anchor the curve is calibrated against is sitting somewhere useless — the
  // known case is _tcFreeTSeries falling back to day 0 (the FIRST logged injection,
  // possibly months back) because "today" is past _logDays, which happens as soon as
  // the last logged injection is older than the plotted log window.
  //
  // Left unchecked the iteration chases an impossible target and saturates: a real run
  // produced 800 mg WEEKLY landing at 3638-4268 pmol/L against a 1400 target, and
  // presented it as an answer. Refusing is the only honest response — a schedule
  // derived from a curve that does not respond to dose is not a schedule.
  if(negSens>0) return {degenerate:true, cadence:cad, negWeeks:negSens};
  // A week before the first injection has no sensitivity of its own; borrow the first
  // week that does, so the seed is a number rather than a divide-by-zero.
  var firstSens=sens.find(function(v){return v>0;})||0;

  // 3. Seed, then iterate. Diagonally dominant — this week's dose dominates this
  //    week's level — so a handful of passes converges.
  // ⚠️ NEVER INVERT AGAINST A LOADING-PHASE SENSITIVITY.
  // sens[w] is probed with a UNIFORM dose, so early weeks report only the fraction of
  // the plateau that has accumulated BY THEN. Dividing a week's whole gap by that
  // deflated number demands a dose big enough to close the gap INSIDE that week — it
  // treats a week-0 dose as a week-0 instrument, when the dose goes on working for
  // weeks. That is the week-0 loading spike and the overshoot behind it.
  // "Why would week 0 have a fixed target???" — it should not. The target is the level
  // the schedule SETTLES at; the loading weeks are how it gets there, and with a long
  // ester it cannot get there at any dose that is safe afterwards. Confined to the
  // loading weeks: past them the low reading is real, and clamping there ran the whole
  // schedule under target.
  var _fl=_tcCompInfo(ctx.incomingId);
  var _loadWf=Math.min(W-1,Math.max(1,Math.ceil(4*(_fl.halfLifeDays||3)/7)));
  var sensRefF=0,_srf=0;
  for(var _sf=_loadWf;_sf<W;_sf++){ if(sens[_sf]>0){sensRefF+=sens[_sf];_srf++;} }
  sensRefF=_srf?sensRefF/_srf:0;
  var doses=[];
  for(var s0=0; s0<W; s0++){
    var need=ctx.targetPmol-base.weekly[s0].mean;
    var k=sens[s0]>0?sens[s0]:firstSens;
    if(s0<_loadWf&&sensRefF>k)k=sensRefF;
    doses.push(k>0?Math.max(0,need/k):0);
  }
  // Where the outgoing ester's own contribution peaks — the pivot of the shape above.
  var peakWeek=0, peakVal=-Infinity;
  for(var pw=0; pw<W; pw++){ if(base.weekly[pw].mean>peakVal){peakVal=base.weekly[pw].mean; peakWeek=pw;} }
  doses=_tcMonotoneShape(doses, peakWeek);

  var evalRes=null;
  for(var it=0; it<(opts.iters||6); it++){
    evalRes=_tcSolveEvaluate(ctx, cad, dates, doses);
    if(!evalRes) return null;
    var moved=0;
    for(var w2=0; w2<W; w2++){
      var k2=sens[w2]>0?sens[w2]:firstSens;
      if(w2<_loadWf&&sensRefF>k2)k2=sensRefF;
      if(!(k2>0)) continue;
      // DAMPED. The per-week sensitivity treats each week as independent, but with a
      // 4.5-day ester roughly a third of a dose is still on board the following week.
      // Correcting each week by the full error therefore overshoots, the next pass
      // overshoots back, and the ramp oscillates instead of converging — the first
      // run of this produced 280 / 0 / 200 / 120 mg in consecutive weeks. Applying
      // half the correction per pass converges smoothly on the same answer.
      var delta=_TC_SOLVE_DAMPING*(ctx.targetPmol-evalRes.weekly[w2].mean)/k2;
      var next=Math.max(0, doses[w2]+delta);
      if(next>_TC_SOLVE_HI_MG) next=_TC_SOLVE_HI_MG;
      moved=Math.max(moved, Math.abs(next-doses[w2]));
      doses[w2]=next;
    }
    // Project back onto the physically admissible shape after every pass, so the
    // iteration searches inside the constraint set instead of wandering out of it
    // and being snapped back only at the end.
    doses=_tcMonotoneShape(doses, peakWeek);
    if(moved<stepMg*0.25) break;   // finer than a syringe step — stop
  }

  // 4. SNAP, then re-score. Quantising changes the answer, so the numbers reported
  //    are the snapped schedule's, never the continuous solution's.
  var snapped=doses.map(function(d){ return Math.max(0,_tcSolveSnap(d, stepMg)); });
  // DE-CHATTER. Snapping to syringe steps makes the solution wobble by one step where
  // the continuous answer sits near a boundary — 0.4 / 0.3 / 0.4 ml in consecutive
  // weeks. That is quantisation noise, not a dose instruction, and asking someone to
  // step a dose down and back up for no reason is how a plan stops being followed.
  // A dip or spike of one step between two EQUAL neighbours is flattened; genuine
  // shape (two consecutive different values) is left alone.
  for(var pass=0; pass<2; pass++){
    for(var ci=1; ci<snapped.length-1; ci++){
      if(snapped[ci-1]===snapped[ci+1]&&snapped[ci]!==snapped[ci-1]) snapped[ci]=snapped[ci-1];
    }
  }
  // ⚠️ WHAT THIS CADENCE WANTS AT STEADY STATE, CAPTURED BEFORE THE FLOOR TOUCHES IT.
  // The floor zeroes a sub-floor dose rather than scheduling it, which is right for a
  // ramp week and WRONG as the whole answer: if the dose this cadence settles at is
  // itself under the floor, the cure is a longer interval, not a schedule with holes in
  // its steady state. After flooring that is invisible — every surviving dose clears the
  // floor by construction — so the ranking filter would see a compliant plan that in
  // fact skips settled weeks. Recorded here, read by the filter, and the reason a
  // too-small cadence is excluded instead of quietly thinned.
  var _settledDraw=0;
  for(var sd=snapped.length-1; sd>=0; sd--){ if(snapped[sd]>0){ _settledDraw=snapped[sd]; break; } }
  snapped=_tcApplyFloor(snapped, ctx.minMl>0?ctx.concMgPerMl*ctx.minMl:0);
  var fin=_tcSolveEvaluate(ctx, cad, dates, snapped);
  if(!fin) return null;

  // 5. Phases: only where the dose CHANGES. dose_phases is a step function, and
  //    emitting an identical phase every week would bury the two or three real steps.
  var phases=[], prev=null;
  for(var p=0;p<W;p++){
    if(prev===null||Math.abs(snapped[p]-prev)>=stepMg*0.5){
      phases.push({w:p, mg:snapped[p],
                   ml:Math.round((snapped[p]/ctx.concMgPerMl)*100)/100,
                   // ⚠️ EVERY SOLVER MUST EMIT THE SAME PHASE SHAPE.
                   // This one omitted perWeek while the phased and dithered solvers both
                   // set it, so anything reading phase.perWeek — the debug dump renders
                   // "w0=undefined mg/wk" — broke whenever this candidate happened to
                   // win. It stayed hidden because it rarely won; recalibrating the HPTA
                   // model on 2026-09-12 shifted the scoring enough to make it win a case
                   // the suite covers, which is the only reason it was ever seen.
                   // cad is a _TC_CADENCES entry, whose perWeek is INJECTIONS per week —
                   // so weekly mg is the per-injection dose times that, never mg*7/days.
                   perWeek:Math.round(snapped[p]*((cad&&cad.perWeek)||1)),
                   overshoot:(snapped[p]===0&&base.weekly[p].mean>=ctx.targetPmol),
                   unreachable:(sens[p]===0&&snapped[p]===0&&base.weekly[p].mean<ctx.targetPmol)});
      prev=snapped[p];
    }
  }
  var weekly=fin.weekly.map(function(s,i){return {week:i, mean:s.mean, peak:s.peak, trough:s.trough, mg:snapped[i]};});

  // Score on the SETTLED tail — the ramp weeks are supposed to move, so scoring
  // those would punish the ramp for doing its job.
  // ── SCORE THE WHOLE PLAN, NOT JUST ITS TAIL ────────────────────────────────
  // This scored only the last four weeks, on the reasoning that "the ramp weeks are
  // supposed to move, so scoring those would punish the ramp for doing its job".
  // That reasoning was wrong, and it hid a real defect: it is the DOSE that moves
  // during a ramp. The LEVEL is the thing being held, and it is supposed to sit on
  // target throughout. Scoring only the tail meant a plan that sagged 16% below
  // target in the middle scored identically to one that never moved — the ranking
  // could not see it, and the headline the user reads reported the tail's 5% while
  // the plan actually spanned 26% of target.
  //
  // ── EXCLUDE THE SETTLING PERIOD, NOT JUST WEEK 0 ──────────────────────────
  // Two things move fast at the start and neither is the schedule's doing: the
  // incoming ester has not accumulated yet (it needs ~4 half-lives), and the outgoing
  // ester's tail is in its steepest decay. Measured on a real transition, the first
  // three weeks swing from a 876 trough to an 1812 peak while every week from the
  // fourth onward sits within 3% of target.
  //
  // Scoring across that transient let it dominate: a schedule holding 1-3% for twelve
  // weeks scored 29% "worst" on the strength of weeks it could not have changed, and
  // was ranked below one that wandered 8% throughout. The settling window is derived
  // from the incoming ester rather than fixed, because it IS the incoming ester's
  // loading time.
  var _si=_tcCompInfo(ctx.incomingId);
  var settleWeeks=Math.min(W-1, Math.max(1, Math.ceil(4*(_si.halfLifeDays||3)/7)));
  var from=(W>1)?settleWeeks:0, rp=0,rn=0,err=0,en=0, wLo=Infinity, wHi=0;
  for(var q=from;q<weekly.length;q++){
    if(weekly[q].mean>0){ rp+=(weekly[q].peak-weekly[q].trough)/weekly[q].mean; rn++; }
    err+=Math.abs(weekly[q].mean-ctx.targetPmol); en++;
    if(weekly[q].mean<wLo) wLo=weekly[q].mean;
    if(weekly[q].mean>wHi) wHi=weekly[q].mean;
  }
  //   ripple — peak-to-trough WITHIN a week. A property of the ester's half-life at
  //            this interval; shorter intervals flatten it.
  //   drift  — how far the weekly MEANS wander across the plan. Mostly quantisation:
  //            when one syringe step is a large fraction of the weekly requirement,
  //            the dose can only straddle the target and the level sags and overshoots.
  var drift=(isFinite(wLo)&&ctx.targetPmol>0)?((wHi-wLo)/ctx.targetPmol):Infinity;
  // THE QUESTION IS "does it hold the target", and neither ripple nor drift answers it
  // alone: ripple is within-week, drift is between-week, and a plan can look fine on
  // both while sitting steadily off-target. worst is the furthest the level EVER gets
  // from target, peaks and troughs included, as a fraction of target. Ranking on it
  // stops the sum of two partial metrics from picking a cadence that is smooth in each
  // half and wrong overall.
  // ⚠️ THE SETTLING WINDOW FORGIVES UNDERSHOOT ONLY.
  // Excluding the settling weeks outright also excluded every OVERSHOOT in them, and
  // those are not the same kind of event. An undershoot at the start is unavoidable —
  // the incoming ester has not accumulated yet, and no schedule can conjure a level it
  // has not built. An overshoot never is: dosing less is always available. Forgiving
  // both is what let the ramp sit ~11%% above a 1400 target for its first three weeks
  // and still score as a good fit, which is the "overshoots target badly" report.
  // Above target during the settling window therefore counts in full; below it does not.
  var worst=0;
  for(var wq=0; wq<weekly.length; wq++){
    var dHi=weekly[wq].peak-ctx.targetPmol;      // >0 when above target
    var dLo=ctx.targetPmol-weekly[wq].trough;    // >0 when below target
    var d=(wq<from)?dHi:(dHi>dLo?dHi:dLo);
    if(d>worst)worst=d;
  }
  worst=ctx.targetPmol>0?(worst/ctx.targetPmol):Infinity;
  // ⚠️ RANK ON THE SETTLED PERIOD; REPORT THE LOADING PEAK SEPARATELY.
  // The loading overshoot is a property of the ESTER, not of the schedule — every
  // candidate here lands within 1494-1550 on the same transition. Folding it into the
  // ranking key adds a near-constant to all of them, which compresses the real
  // differences until noise decides. It picked a plan sitting 3-6% high for six weeks
  // over one holding 1387-1447, because the loser's loading peak was 40 pmol/L higher.
  // Scoring it stays honest (that is what #1081 fixed); it just must not be the thing
  // that chooses between schedules.
  var worstSettled=0;
  for(var ws=from; ws<weekly.length; ws++){
    var sHi=weekly[ws].peak-ctx.targetPmol, sLo=ctx.targetPmol-weekly[ws].trough;
    var sd=(sHi>sLo?sHi:sLo);
    if(sd>worstSettled)worstSettled=sd;
  }
  worstSettled=ctx.targetPmol>0?(worstSettled/ctx.targetPmol):Infinity;
  // Reported separately so the settled figure is still available, but never as the
  // headline on its own.
  var sFrom=Math.max(from,W-4), sLo=Infinity, sHi=0, sErr=0, sN=0;
  for(var sq2=sFrom;sq2<weekly.length;sq2++){
    if(weekly[sq2].mean<sLo)sLo=weekly[sq2].mean;
    if(weekly[sq2].mean>sHi)sHi=weekly[sq2].mean;
    sErr+=Math.abs(weekly[sq2].mean-ctx.targetPmol); sN++;
  }
  // What one syringe step is worth in pmol/L, at the settled end of the plan.
  var sensTail=0, stn=0;
  for(var sq=Math.max(0,W-4); sq<W; sq++){ if(sens[sq]>0){ sensTail+=sens[sq]; stn++; } }
  sensTail=stn?sensTail/stn:0;
  return {cadence:cad, phases:phases, weekly:weekly, doses:snapped, settledDraw:_settledDraw,
          ripple:rn?rp/rn:Infinity, drift:drift, worst:worst, worstSettled:worstSettled,
          meanErr:en?err/en:Infinity,
          settledDrift:(isFinite(sLo)&&ctx.targetPmol>0)?((sHi-sLo)/ctx.targetPmol):Infinity,
          settledErr:sN?sErr/sN:Infinity,
          lowPmol:isFinite(wLo)?wLo:0, highPmol:wHi, settleWeeks:settleWeeks,
          stepPmol:sensTail*stepMg,
          events:fin.events, stepMg:stepMg, baseWeekly:base.weekly};
}

// ── THE LOADING DOSE ────────────────────────────────────────────────────────
// Henrik, 2026-09-16: "I am currently at 1100pmol/l and raising to 2200. Why is the
// initial raise done with daily micro injections? Wouldn't a single bigger just bring
// me to the new level in days instead of weeks?"
//
// Yes, and the reason the app was not doing it is a clamp rather than a calculation.
//
// WHAT A LOADING DOSE IS. For a depot ester the serum level tracks the appearance rate,
// and the appearance rate tracks how much drug is still sitting in the depot. Steady
// state is just "the depot has filled to the point where what leaks out each day equals
// what you put in". Waiting three weeks on a 4.5-day ester is waiting for the depot to
// fill at the maintenance rate. Put its steady-state contents in on day one and the
// wait is over: a depot of exactly the right size releases at exactly the maintenance
// rate from the first day, so the ideal front-load is a STEP, not a spike. The size is
// (mg/day) ÷ k, which is why the search below is bounded by physiology rather than open
// ended. Nebido's own label does this — a second 1000 mg at week 6 instead of the
// maintenance 10-14 — so it is standard practice, not a trick.
//
// WHY THE SOLVER REFUSED. Both iterative solvers carry a note reading "NEVER INVERT
// AGAINST A LOADING-PHASE SENSITIVITY … that is the week-0 loading spike and the
// overshoot behind it". That note is correct about its own bug: the old code divided
// week 0's whole gap by week 0's sensitivity, demanding a dose big enough to close the
// gap INSIDE week 0, which is far larger than a loading dose and overshoots badly. The
// fix clamped loading off entirely. A loading dose and that broken inversion are not
// the same calculation, and nothing downstream could tell them apart.
//
// ⚠️ SO THIS IS MEASURED, NEVER INVERTED. No sensitivity, no division, no formula
// trusted to be right: every candidate front-load is simulated through the same model
// as the schedule it rides on, and the one that lands closest is kept. The analytic
// depot size is used ONLY to bound the search. A front-load that pushes any week's peak
// past _TC_LOAD_TOL over target is rejected outright — which is the guard the 2026-08
// version never had.
var _TC_LOAD_TOL = 0.05;        // once settled, a front-load may never put a week's peak this far over target
var _TC_LOAD_MIN_GAIN = 0.15;   // …and must close this much of the gap to be worth proposing
var _TC_LOAD_GRID = 12;         // simulations spent looking for it
// ⚠️ WHAT THE RAISE MAY COST, AND WHY IT IS A MULTIPLE RATHER THAN AN ALLOWANCE.
// While filling the depot, a week's peak may run this many times the peak the SETTLED
// plan produces — not this far over target. The distinction is the whole point. Ripple
// is an ester property at a given interval: once-weekly enanthate peaks ~53% over
// target every week, daily enanthate ~6%. A flat "+25 points over target" allowance
// would be almost the entire ripple budget for the daily plan and a rounding error for
// the weekly one, so it would mean two completely different things depending on a
// cadence the user did not choose for this reason. A multiple of the plan's own peak
// means the same thing in both: a third higher than what this schedule already does to
// you every week, once, on the way in.
//
// 1.5 is set by the WORST CADENCE, not by a typical one, because the multiple has to
// hold for every schedule the solver can return. A daily-dithered plan has a settled
// peak near 5% and its arriving front-load needs a ratio of about 1.07; anything above
// 1.1 would look generous there. A ONCE-WEEKLY plan ripples ~59% over target every week
// on its own, and the front-load that lands on target in week one peaks 135% over —
// 2.35/1.59, a ratio of 1.49. Long-interval schedules are ordinary (an injection limit,
// a long ester, or simply a user who does not want daily needles), so a multiple tuned
// on the smooth case would ship as a fix and go on refusing the very plans that take
// longest to arrive and need the front-load most.
//
// What makes it safe is not the number, it is the other gate: in every candidate this
// admits, the settled peak is unchanged or LOWER than the plan without a loading dose
// (55% against 59% in the weekly case). The transient is the entire price. Measured
// across seven transitions — three targets on one real record, four synthetic esters —
// a front-load never once widened the plan's weekly span. It narrowed it every time,
// 54% to 6% in one case, because the alternative to arriving fast is not a flat line,
// it is a ramp climbing through the whole band.
var _TC_RAISE_MULT = 1.5;

// Weekly stats for an arbitrary event list — the tail of _tcSolveEvaluate, reusable.
function _tcSolveWeeklyOf(ctx, evts){
  var ser=_tcSolveSeries(evts);
  if(!ser) return null;
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var out=[];
  for(var w=0;w<ctx.weeks;w++){
    var f=startMs+w*7*86400000;
    out.push(_tcSolveWindowStats(ser, f, f+7*86400000));
  }
  return out;
}

function _tcSolveLoadingDose(ctx, best){
  if(!best||best.degenerate||!best.events||!best.events.length) return null;
  if(!(ctx.targetPmol>0)) return null;
  var stepMg=best.stepMg||ctx.concMgPerMl*(ctx.stepMl||_TC_SOLVE_STEP_ML);
  if(!(stepMg>0)) return null;

  // ⚠️ A LOADING DOSE IS NOT AN EXTRA INJECTION — IT IS THE FIRST ONE MADE BIGGER.
  // Answering "my daily 25 mg jabs waste oil and syringes" with one more needle would
  // be answering the wrong question.
  var firstDate=null;
  best.events.forEach(function(e){
    if(!e||e.compId!==ctx.incomingId||!e.date||e.date<ctx.startDate) return;
    if(firstDate===null||e.date<firstDate) firstDate=e.date;
  });
  if(!firstDate) return null;

  // ⚠️ THE RAMP IS RE-SOLVED AROUND THE FRONT-LOAD, NOT LEFT TO SIT ON TOP OF IT.
  // The first cut bolted a front-load onto the finished schedule and then refused
  // almost every one it computed, for a reason worth keeping: the ramp ALREADY
  // front-loads, crudely, by climbing too hard early to close the week-0 gap. A 2200
  // target solved to weekly means of 1630, 2183, 2330, 2336 — overshooting 6% in week 2
  // before any loading dose existed. Adding a depot fill on top of that pushes an
  // already-high week higher, so every candidate breached the ceiling and the answer
  // was always "no loading dose" — while the plan went on overshooting anyway.
  //
  // The overshoot and the slow start are the same problem: a schedule closing a gap
  // with the only instrument it has. Give it the right instrument and it does not need
  // to climb. So each candidate front-load is put into the base events and the cadence
  // is SOLVED AGAIN around it, and what is compared is two complete plans — not a plan
  // against itself-plus-a-dose. The ramp comes back gentler, which is the whole point.
  var solveWith=function(extraMg){
    var c2=Object.assign({}, ctx, {
      scheduled: (ctx.scheduled||[]).concat(
        extraMg>0 ? [{compId:ctx.incomingId, doseMg:String(extraMg), date:firstDate}] : [])
    });
    var r;
    if(best.cadence&&best.cadence.dithered)      r=_tcSolveDailyDither(c2,{iters:6});
    else if(best.cadence&&best.cadence.variable) r=_tcSolveVariable(c2,{iters:6});
    else                                         r=_tcSolveForCadence(c2,best.cadence,{iters:6});
    return (r&&!r.degenerate&&r.weekly&&r.weekly.length)?r:null;
  };
  // ONE OBJECTIVE, OVER THE WHOLE PLAN: how far the level sits from target, averaged
  // across every week. Arriving sooner and holding steadier both reduce it, which is
  // exactly the trade a loading dose is making — scoring only the settling weeks would
  // buy a fast start with a worse tail.
  var missOf=function(r){
    var wk=r.weekly||[], m=0;
    for(var w=0;w<wk.length;w++) m+=Math.abs(wk[w].mean-ctx.targetPmol);
    return wk.length?m/wk.length:Infinity;
  };
  // ⚠️ THE RAISE AND THE STEADY STATE ARE TWO DIFFERENT QUESTIONS, SO TWO DIFFERENT
  // CEILINGS. Henrik, 2026-09-16: "the raise from todays free T to the new target is
  // still stupid slow, a single 250mg injection would almost close the gap in a few
  // days, but still it uses the slow ramp. The ripple when raising free T could be
  // allowed to be bigger than ripple at the steady state?"
  //
  // He is right, and this was one ceiling doing both jobs. `overOf` took the highest
  // weekly peak anywhere in the plan and compared it against a bar set by the plan's
  // own STEADY-STATE ripple — so the raise was allowed exactly as much headroom as the
  // steady state and not one point more. Measured on his own record (Nebido 100 mg
  // E2-3D to 13 Sep, free T 634 at the 15 Sep draw, enanthate at 250 mg/ml), the
  // candidate that arrives is rejected at every target he might be on:
  //
  //   target 1400   chosen 75 mg   -> on target week 2, opens at 1083
  //                 rejected 125 mg -> on target week 1, opens at 1361, mean miss 47 vs 55
  //   target 2200   chosen 250 mg  -> on target week 1, mean miss 57
  //                 rejected 325 mg -> on target week 1, mean miss 39
  //
  // and in EVERY rejected candidate the settled peak is unchanged or lower. The front-
  // load costs nothing at steady state; it is paid entirely during the raise, which is
  // the one window the old ceiling refused to price separately.
  //
  // So the peak is measured in two windows and gated twice. The settled window keeps
  // the 2026-08 guard exactly as it was — a front-load may never leave the plan sitting
  // higher than the plan without one. The raise window gets its own, wider bar.
  var _peakIn=function(r, from, to){
    var wk=r.weekly||[], o=-Infinity;
    for(var w=Math.max(0,from); w<Math.min(to,wk.length); w++){
      var d=(wk[w].peak-ctx.targetPmol)/ctx.targetPmol;
      if(d>o) o=d;
    }
    return isFinite(o)?o:-Infinity;
  };
  // The boundary is `settleWeeks` — the incoming ester's own loading time, and already
  // the file's definition of "not settled yet" in all three scorers. A second, cleverer
  // definition of "the raise" here would be one number with two sources.
  var _swOf=function(r){ return Math.max(0, Math.min((r.weekly||[]).length, r.settleWeeks||0)); };
  var settledOver=function(r){ var o=_peakIn(r,_swOf(r),(r.weekly||[]).length); return isFinite(o)?o:0; };
  var raiseOver=function(r){ var o=_peakIn(r,0,_swOf(r)); return isFinite(o)?o:-Infinity; };
  var reach=function(r){
    var wk=r.weekly||[];
    for(var w=0;w<wk.length;w++){ if(wk[w].mean>=ctx.targetPmol*0.95) return w+1; }
    return 0;                                   // never gets there inside the plan
  };

  var zero=solveWith(0);
  if(!zero) return null;
  var zeroMiss=missOf(zero);
  if(zeroMiss<=ctx.targetPmol*0.02) return null;        // already arrives on target

  // Bounded by physiology, not by search: filling a depot to its steady-state contents
  // is (mg/day)/k, so 1.5x that is already past any useful answer.
  var info=(typeof _tcCompInfo==='function')?_tcCompInfo(ctx.incomingId):null;
  var hl=(info&&info.halfLifeDays)||4.5;
  var startMs=new Date(ctx.startDate+'T12:00:00').getTime();
  var endMs=startMs+ctx.weeks*7*86400000, winMs=endMs-28*86400000, tot=0;
  best.events.forEach(function(e){
    if(!e||e.compId!==ctx.incomingId||!e.date) return;
    var t=new Date(e.date+'T12:00:00').getTime();
    if(t>=winMs&&t<endMs) tot+=parseDec(e.doseMg)||0;
  });
  var mgPerDay=tot/28;
  if(!(mgPerDay>0)) return null;
  var cap=Math.max(stepMg, (mgPerDay*hl/Math.LN2)*1.5);

  // ⚠️ THE CEILING, AND WHY IT IS NOT "STRICTLY BETTER THAN BASELINE".
  // A plan that overshoots is worse than one that arrives late: with a long ester the
  // level coming back down is not something a schedule can do quickly. So no candidate
  // may peak above _TC_LOAD_TOL over target — unless the plan WITHOUT a loading dose
  // already does, in which case that is the bar instead, because the ramp climbing to
  // close the opening gap is itself an overshoot and it is not this feature's to fix.
  //
  // The slack is load-bearing, not sloppiness. The first cut demanded the loaded plan
  // peak strictly BELOW the unloaded one and rejected every candidate on a transition
  // that wanted a 125 mg front-load: the unloaded plan peaked 8.03% over, the loaded
  // one 8.04%, and a hundredth of a point of iterative-solver noise threw away a
  // schedule that cut the mean miss from 71 to 39 pmol/L. Each candidate is a fresh
  // re-solve, and re-solves wobble; a guard that cannot tell noise from a real increase
  // is not measuring what it claims to.
  var settledCeil=Math.max(_TC_LOAD_TOL, settledOver(zero))+0.005;
  // ⚠️ AND THE RAISE CEILING IS A WIDENING ONLY — IT CAN NEVER REFUSE WHAT THE OLD ONE
  // ALLOWED. Expressed against the plan's own settled PEAK rather than against target,
  // because that is the exposure the user has already accepted: a schedule that peaks
  // 53% over target every week for a year is not made reckless by one transient 33%
  // above that peak on the way in. Against target the same allowance reads as 104% and
  // looks wild; against the weekly peak it is a third, once. `Math.max` with the settled
  // ceiling is what guarantees the one-way property — for a flat ester whose settled
  // peak is already low the multiplier could otherwise land BELOW the old bar, and
  // answering "the raise may run hotter" by tightening it would be a lie.
  var raiseCeil=Math.max(settledCeil, (1+settledCeil)*_TC_RAISE_MULT-1);
  var bestL=0, bestPlan=zero, bestMiss=zeroMiss, seen={};
  for(var g=1; g<=_TC_LOAD_GRID; g++){
    var L=_tcSolveSnap(cap*g/_TC_LOAD_GRID, stepMg);
    if(!(L>0)||seen[L]) continue;
    seen[L]=true;
    var r=solveWith(L);
    if(!r) continue;
    // NOT `break`. Overshoot would rise monotonically with the front-load if the
    // schedule were fixed, but it is re-solved for every candidate — measured on one
    // transition the series ran 8.0, 8.0, 8.0, 9.5, 8.0, 10.6, so stopping at the first
    // breach would have skipped the answer.
    if(settledOver(r)>settledCeil) continue;
    if(raiseOver(r)>raiseCeil) continue;
    // ⚠️ AND WHEN TWO FRONT-LOADS FIT THE PLAN EQUALLY WELL, THE ONE THAT ARRIVES WINS.
    // Widening the ceiling was only half of "the raise is stupid slow". The other half
    // is here: missOf is a mean over every week of the plan, so arriving a week sooner
    // moves it by about a twelfth of one week's gap — and on his record at a 2200
    // target that made 104 vs 106 pmol/L decide between reaching target in week 1 and
    // in week 2. Two pmol/L of iterative-solver noise is not a reason to spend an extra
    // week below target. Inside a 1%-of-target band the two fits are the same claim, so
    // the tie goes to the plan that gets there — which is the question being asked.
    //
    // A BAND, NOT A SECOND OBJECTIVE. Outside it, fit still decides outright: this may
    // never buy a fast start with a plan that holds the target worse.
    // ⚠️ FIT DECIDES; INSIDE A TIE, ARRIVING DECIDES; INSIDE THAT, THE SMALLER NEEDLE.
    // Widening the ceiling was only half of "the raise is stupid slow". The other half
    // is here. missOf is a mean over every week of the plan, so arriving a week sooner
    // moves it by about a twelfth of one week's gap — and on his record under his own
    // 3-injections-a-week cap that made 106 vs 107 pmol/L decide between reaching target
    // in week 1 and in week 2. One pmol/L of iterative-solver noise is not a reason to
    // spend an extra week below target.
    //
    // And the third key is not decoration either: at a 2200 target the candidates from
    // 250 mg to 500 mg all land within 2 pmol/L of each other and all arrive in week 1,
    // so a bare `m<bestMiss` picked the 450 mg — a 700 mg first injection, 2.8 ml, for
    // a fit difference the model cannot resolve. Where the outcome is the same, the
    // smallest dose that achieves it is the answer; the grid ascends, so keeping the
    // incumbent on a tie is what "smallest" means here.
    //
    // A BAND, NOT A NEW OBJECTIVE. Outside 1% of target, fit still decides outright:
    // this may never buy a fast start with a plan that holds the target worse.
    var m=missOf(r), _tie=ctx.targetPmol*0.01;
    // `reach` is 1-based and 0 means "never gets there inside the plan", so arriving
    // beats not arriving, and arriving late beats never.
    var _rNew=reach(r)||Infinity, _rOld=reach(bestPlan)||Infinity;
    var take = (m < bestMiss-_tie)                                   // a better fit outright
            || (Math.abs(m-bestMiss)<=_tie && _rNew<_rOld);          // same fit, arrives sooner
    if(take){ bestMiss=m; bestPlan=r; bestL=L; }
  }
  if(!(bestL>0)) return null;
  // Worth a bigger needle? A front-load that shaves a few percent off the climb is not.
  //
  // ⚠️ BUT ARRIVING SOONER IS WORTH IT ON ITS OWN. This tested the mean miss alone, and
  // missOf averages over every week of the plan — so a front-load that takes the opening
  // week from 1011 to 1357 against a 1400 target, and brings arrival forward from week 2
  // to week 1, scores a 7% improvement and was thrown out for not clearing 15%. Ten
  // settled weeks that were always going to be fine drown the one week the front-load
  // exists to fix. It is the same dilution that made the tie-break above prefer a plan
  // arriving a week later, measured on the same number.
  //
  // So either test may carry it: a materially better fit across the plan, OR getting
  // there sooner without holding the target worse. The second clause is what stops that
  // becoming a licence — a front-load may buy arrival, never a worse plan.
  var _arrivesSooner = reach(bestPlan)>0
    && (reach(zero)===0 || reach(bestPlan)<reach(zero))
    && bestMiss<=zeroMiss;
  if((zeroMiss-bestMiss) < zeroMiss*_TC_LOAD_MIN_GAIN && !_arrivesSooner) return null;

  return {loading:{mg:Math.round(bestL*10)/10,
                   ml:Math.round((bestL/ctx.concMgPerMl)*100)/100,
                   date:firstDate,
                   maintenanceMg:Math.round((bestPlan.doses&&bestPlan.doses[0]!=null
                                             ?bestPlan.doses[0]:0)*10)/10,
                   firstDoseMg:Math.round(((bestPlan.doses&&bestPlan.doses[0]!=null
                                            ?bestPlan.doses[0]:0)+bestL)*10)/10,
                   weeksWithout:reach(zero), weeksWith:reach(bestPlan),
                   // ⚠️ peakOver IS THE SETTLED PEAK, AND SAYING SO MATTERS.
                   // It used to be the highest peak anywhere in the plan, back when one
                   // ceiling governed the whole thing. Now that the raise is allowed to
                   // run hotter, a whole-plan maximum would be dominated by the
                   // front-load week and the note built on it — "the ramp is gentler for
                   // it" — would report the opposite of what happened. This pair is the
                   // steady state, compared like with like, and it is still the number
                   // the 2026-08 guard is about: a front-load may never leave the plan
                   // SITTING higher than the plan without one.
                   peakOver:Math.round(settledOver(bestPlan)*1000)/10,
                   peakOverWithout:Math.round(settledOver(zero)*1000)/10,
                   // …and the transient is reported beside it rather than folded in,
                   // because arriving in days instead of weeks is bought with exactly
                   // this and the price should be legible. -Infinity means the plan has
                   // no raise window at all (settleWeeks 0), not a peak of zero.
                   raisePeakOver:isFinite(raiseOver(bestPlan))
                                 ?Math.round(raiseOver(bestPlan)*1000)/10:null,
                   raisePeakOverWithout:isFinite(raiseOver(zero))
                                 ?Math.round(raiseOver(zero)*1000)/10:null,
                   raiseWeeks:_swOf(bestPlan),
                   missWithout:Math.round(zeroMiss), missWith:Math.round(bestMiss)},
          // ⚠️ THE PLAN SHOWN MUST BE THE ONE THAT ASSUMES THE LOADING DOSE.
          // Displaying the ramp solved WITHOUT it and then telling the user to add a
          // front-load is how you get the overshoot this feature exists to avoid.
          plan:bestPlan};
}

// The candidate schedule must start after the calibration anchor, or the solve is
// self-cancelling (see the note above). Returns a warning string, or ''.
function _tcSolveAnchorGuard(ctx){
  var hist=ctx.history||[];
  if(!hist.length) return 'No injection history was supplied, so there is nothing to calibrate the curve against or to model the outgoing ester\'s tail from.';
  var lastHist=hist.map(function(e){return e.date;}).sort().pop();
  if(ctx.startDate<=lastHist)
    return 'The new ester starts on or before the last logged injection ('+lastHist+'). '
      +'The curve is calibrated at your most recent measurement, and doses at or before that '
      +'point move the calibration instead of the curve — start the new ester after it.';
  return '';
}

// The entry point. Tries every cadence and returns the best, with the rest kept so
// the user can see WHY it won rather than being handed a number to trust.
//
// opts = {history:[{compId,doseMg,date}], incomingId, startDate:'YYYY-MM-DD',
//         targetPmol, concMgPerMl, stepMl, weeks, cadenceKey?}
function tcSolveTransition(opts){
  opts=opts||{};
  var ctx={
    history:     (opts.history||[]).slice(),
    // ── WHAT IS STILL SCHEDULED OF THE OUTGOING ESTER IS PART OF THE PROBLEM ──
    // `history` is the LOGGED past, and it is right that a plan cannot masquerade as a
    // record there. But the solve is about the FUTURE, and for the future a scheduled
    // dose is the only information there is. Modelling the outgoing ester as a tail
    // that decays to nothing, while the protocol goes on injecting it, solves against a
    // fiction: the ramp is sized for a gap that never opens.
    //
    // Measured on the reported case — Nebido 100 mg E2D still scheduled, Test E ramped
    // to a 1400 pmol/L target — the plotted curve ran 1662-2315 against a solve that
    // predicted 1400, peaking at 2326, then fell away when the scheduled Nebido ran
    // out. That is exactly the "overshoots badly and then still drops" shape.
    //
    // Kept SEPARATE from history rather than merged into it, because _tcSolveAnchorGuard
    // reads the last history date to check the new ester starts after the calibration
    // anchor. Merging future rows in would move that date into the future and refuse
    // every solve.
    scheduled:   (opts.scheduled||[]).slice(),
    incomingId:  opts.incomingId,
    startDate:   opts.startDate,
    targetPmol:  parseDec(opts.targetPmol)||0,
    concMgPerMl: parseDec(opts.concMgPerMl)||250,
    stepMl:      parseDec(opts.stepMl)||_TC_SOLVE_STEP_ML,
    weeks:       parseInt(opts.weeks,10)||12,
    // ── AN INJECTION IS NOT FREE ────────────────────────────────────────────
    // Henrik, 2026-09-16: "single small injections like 50mg (or like today a 25mg)
    // does cause some issues … I do loose oil since the syringe and needle head still
    // contains some oil that gets wasted. Also cost of syringes and needles becomes
    // wasteful."
    //
    // He was right, and the ranking could not see it. It scored how well a schedule
    // holds target, then how much it ripples, and only used injection count to break a
    // tie in BOTH — which for a 4.5-day ester never happens: daily enanthate ripples
    // ~7% against ~14% every-2-days, a gap far outside the 0.03 tie band, so daily won
    // on ripple and the count key never fired. Seven injections a week were bought with
    // seven points of ripple and no price was ever asked.
    //
    // The price is real and it is not only inconvenience. Detachable-needle dead space
    // is ~0.07-0.10 ml; at 250 mg/ml a 25 mg dose is 0.10 ml, so nearly half of every
    // draw stays in the hub. A daily plan over 13 weeks throws away more oil than a
    // whole vial.
    //
    // So injections now cost ripple. maxInjPerWeek is the hard override for a user who
    // simply will not do daily; injCost is the standing price everything pays.
    maxInjPerWeek: parseDec(opts.maxInjPerWeek)||0,       // 0 = no cap
    injCost:     (opts.injCost==null)?_TC_INJ_COST:(parseDec(opts.injCost)||0),
    minMl:       (opts.minMl==null)?_TC_MIN_ML:(parseDec(opts.minMl)||0)
  };
  if(!ctx.incomingId||!ctx.startDate||!(ctx.targetPmol>0)) return null;

  var cands=_TC_CADENCES.filter(function(c){ return !opts.cadenceKey||c.key===opts.cadenceKey; })
                        .map(function(c){ return _tcAnchorCadence(c, ctx.startDate); });
  // Two passes: a cheap one to rank the cadences, then a proper solve for the winner
  // only. Refining all four to convergence costs four times as long for three answers
  // that get thrown away.
  var results=[];
  cands.forEach(function(c){
    try{ var r=_tcSolveForCadence(ctx,c,{iters:4}); if(r) results.push(r); }
    catch(e){ if(typeof _logErr==='function')_logErr('tcSolveTransition',e); }
  });
  if(!results.length) return null;

  // RANK ON RIPPLE, NOT ON RESIDUAL ERROR.
  // Peak-to-trough variation at a given interval is a property of the ESTER and the
  // cadence — it is the thing the user is choosing between, and it is what "steady
  // state" actually means. Residual error is mostly a solver artifact: every cadence
  // can be driven to the target mean, and the cheap ranking pass gives each one only
  // two iterations, so a slower-converging cadence would be punished for the solver's
  // budget rather than for anything the user would feel.
  //
  // Quantisation is the one way a cadence genuinely cannot hit the target — a weekly
  // dose needing 12 mg when the syringe step is 25 mg — so the refined residual is
  // still checked below, and the next-smoothest cadence is tried if it is too far off.
  // The variable-interval solve competes on the same footing as the fixed ones. It
  // usually wins on `worst` because it can move the weekly load without being limited
  // to multiples of one syringe step at a fixed interval — but not always, and a fixed
  // interval is simpler to follow, so it is ranked rather than preferred.
  if(!opts.cadenceKey){
    // Same refinement budget as the fixed path gets, or the comparison is decided by
    // iteration count rather than by which schedule is actually better.
    try{ var vr=_tcSolveVariable(ctx,{iters:12}); if(vr) results.push(vr); }
    catch(e){ if(typeof _logErr==='function')_logErr('tcSolveVariable',e); }
    try{ var dd=_tcSolveDailyDither(ctx,{iters:10}); if(dd) results.push(dd); }
    catch(e2){ if(typeof _logErr==='function')_logErr('tcSolveDailyDither',e2); }
  }
  var degenerate=results.filter(function(r){return r.degenerate;});
  results=results.filter(function(r){return !r.degenerate;});
  if(!results.length){
    return {best:null, alternatives:[], target:ctx.targetPmol, degenerate:true,
            notes:['The free-T curve does not respond to dose for this history, so no '
              +'schedule can be solved from it. That points at the calibration rather than '
              +'the plan: the curve is anchored to a point where essentially no drug was on '
              +'board. Adding a recent bloodwork draw, or logging a more recent injection, '
              +'gives the model something to calibrate against.']};
  }
  // RANK ON HOW WELL IT HOLDS THE TARGET, THEN ON HOW MUCH IT FLUCTUATES.
  // `worst` alone cannot separate a slow drift from a fast oscillation that reaches the
  // same extreme, and those are not equivalent: "minimise unnecessary fluctuations in
  // free T (since high peaks drives sides)". A daily schedule holding 12% worst with 4%
  // within-week swing is plainly better than a two-day one holding 11% with 15% swing,
  // and ranking on `worst` alone put the second first by a single point.
  //
  // So: closeness decides when the gap is real, and below that the steadier schedule
  // wins. The tolerance is deliberately small — this breaks near-ties, it does not let
  // a smooth schedule win at the wrong level.
  var _TIE=0.03;
  // ⚠️ AND SMOOTHNESS IS BOUGHT, NOT GIVEN. THE CURRENCY IS INJECTIONS.
  // Ripple is governed by interval ÷ half-life, which is an ester property: measured on
  // this model, every-2-days gives 82% ripple on propionate (t½ 0.8 d), 14% on enanthate
  // (4.5 d), 8% on cypionate (8 d) and 4% on undecanoate (56 d). For a long ester the
  // ripple is flat at EVERY interval from daily to fortnightly — so ranking on ripple
  // alone would happily recommend daily Nebido injections, which is 56 jabs to achieve
  // what 4 achieve.
  //
  // Injection count used to be the THIRD key, applied only when ripple tied inside
  // 0.03. That is a tie-break, not a cost, and for a mid-length ester it never fired:
  // daily enanthate beats every-2-days by ~7 points of ripple, so it won outright and
  // the count was never consulted. Seven injections a week cost nothing to propose.
  //
  // Now they cost `injCost` of ripple each. Same comparison, same tie band — the score
  // being compared is simply ripple PLUS what the injections to achieve it are worth.
  // A schedule that is smoother because it jabs twice as often has to be smoother by
  // enough to pay for it. Still strictly after worstSettled: a plan may never buy
  // smoothness by missing the target.
  var perWeekOf=function(r){
    var c=r.cadence||{};
    if(c.dithered) return 7;
    if(c.perWeek) return c.perWeek;
    if(c.days&&c.days.length) return c.days.length;
    if(c.freqVal>0) return 7/(c.freqUnit==='weeks'?c.freqVal*7:c.freqVal);
    if(r.intervals&&r.intervals.length) return 7/(r.intervals.reduce(function(a,b){return a+b;},0)/r.intervals.length);
    return 3.5;
  };
  // Ripple plus the price of the injections that buy it.
  var _rippleCost=function(r){
    var rip=(r.ripple==null)?Infinity:r.ripple;
    if(!isFinite(rip)) return rip;
    return rip + (ctx.injCost>0 ? ctx.injCost*perWeekOf(r) : 0);
  };
  // ⚠️ A CAP IS A CAP — IT REMOVES CANDIDATES, IT DOES NOT DISCOUNT THEM.
  // A user who says "at most 3 a week" has not said "prefer 3, take 7 if it scores
  // better"; folding the cap into the score would do exactly that. Applied before the
  // sort, and only while something survives it: a cap that excludes every candidate is
  // a cap that cannot be honoured, and answering with nothing helps no one. In that
  // case the cap is dropped and said so, rather than silently obeyed or silently
  // ignored.
  var _capped=null;
  if(ctx.maxInjPerWeek>0){
    var _fits=results.filter(function(r){ return perWeekOf(r)<=ctx.maxInjPerWeek+1e-9; });
    if(_fits.length){ _capped=results.length-_fits.length; results=_fits; }
    else _capped=-1;
  }
  // ⚠️ THE FLOOR IS ON THE DRAW, AND IT EXCLUDES CADENCES RATHER THAN ROUNDING DOSES UP.
  // Rounding a 0.06 ml dose to 0.1 would be a 67% overdose applied to satisfy a
  // convenience rule — the constraint has to be met by injecting LESS OFTEN and more at
  // a time, which is the only direction that keeps the weekly milligrams where the solve
  // put them.
  //
  // ⚠️ MEASURED ON EVERY DOSE, NOT ON THE SETTLED ONE. This read the LAST non-zero dose,
  // on the reasoning that "a ramp's opening weeks are legitimately small while the
  // outgoing ester is still carrying the level". A loading dose broke that: the week
  // after a front-load needs almost nothing, so it came out at 25 mg — 0.1 ml at
  // 250 mg/ml, half the floor — and the settled dose said the plan was fine. Henrik,
  // 2026-09-16: "0,2ml is non negotiable."
  //
  // The solvers now zero any sub-floor dose rather than scheduling it, so this filter
  // sees a plan whose every injection already clears the floor. What is left for it to
  // do is the job it always had: exclude a CADENCE that cannot meet the floor at all —
  // one whose settled dose is under it, where zeroing would empty the schedule instead
  // of thinning it. Both halves are checked, because a filter that trusts an invariant
  // it does not verify is how the invariant gets lost.
  var _minMg=ctx.minMl>0?ctx.concMgPerMl*ctx.minMl:0;
  var _tooSmall=null;
  var _drawOf=function(r){
    // What the cadence WANTS at steady state, before the floor zeroed anything. Falls
    // back to the last scheduled dose for any result predating the field.
    if(r.settledDraw!=null) return r.settledDraw>0?r.settledDraw:Infinity;
    var d=(r.doses||[]).filter(function(x){ return x>0; });
    if(!d.length) return Infinity;              // nothing scheduled: not a small draw
    return d[d.length-1];
  };
  if(_minMg>0){
    var _bigEnough=results.filter(function(r){ return _drawOf(r)>=_minMg-1e-9; });
    if(_bigEnough.length){ _tooSmall=results.length-_bigEnough.length; results=_bigEnough; }
    else _tooSmall=-1;
  }
  // ⚠️ HOLDING THE TARGET IS NOT FOR SALE, AND _TIE IS TOO WIDE TO PROTECT IT ALONE.
  // The keys below are ordered so that target-holding decides first and everything else
  // only breaks its ties — but a 0.03 tie band is 42 pmol/L at a 1400 target, and a
  // candidate sitting 0.029 worse could always be promoted by the second key. While
  // that key was ripple, an intrinsic property that happened to track fit, nothing came
  // of it. Charging for injections broke the coincidence: adding the price flipped an
  // every-3-days plan holding 1267-1361 over a daily one holding 1400, and it won on
  // being cheaper to administer while missing the target by 9.5%.
  //
  // So admissibility is a gate, not a key. A plan that cannot hold the target within
  // _TC_HOLD_TOL never wins on convenience, at any price, however few the injections.
  // Below the gate the ordering is exactly what it was. If NOTHING is admissible the
  // gate stops discriminating and the old ranking decides the least-bad option, which
  // is the honest answer to "no schedule holds this target" — the notes say so
  // separately, and refusing to rank would just hide it.
  //
  // ⚠️ MEASURED ON THE WEEKLY MEANS, NOT ON worstSettled. The first cut of this gate
  // used worstSettled, which folds RIPPLE into the number — and ripple is the very
  // thing the injections are being bought to reduce. At a 6% band that made every
  // interval longer than daily inadmissible by construction (every-2-days enanthate
  // ripples ~14%, so ±7% before it is even off target), which does not gate the price,
  // it abolishes it. Holding the target is a statement about where the level SITS; the
  // swing around it is the separate thing the next key already ranks.
  //
  // ⚠️ AND A MEAN IS NOT A HOLD. Henrik, 2026-09-17: "instead of more frequent smaller
  // doses it keeps bigger infrequent ones creating a curve oscillating between 2200 and
  // 1300."
  //
  // The note above is right that RIPPLE must not be folded into the closeness measure —
  // that is what made every interval longer than daily inadmissible by construction. It
  // was wrong to conclude that ripple should play no part in the gate at all. Measured
  // on his own record at a 1600 target, once-weekly enanthate scored a mean error of 20
  // pmol/L and was the ONLY admissible candidate, so it won outright — while swinging
  // 861 to 2785 inside each week. Daily-dithered sat at 1406-1898 with a mean error of
  // 88 and was ranked second, behind a plan that is off target by more than a third of
  // its own value most of the time.
  //
  // When a gate admits exactly one candidate, that gate IS the ranking: worstSettled,
  // ripple and the injection price below it never get consulted. So the gate has to mean
  // what it says. Holding a target is two claims, not one — the level SITS there (the
  // weekly means) and it STAYS there (the excursion around them) — and a weekly mean of
  // 1600 delivered by a 861-2785 sawtooth is not holding 1600 by any reading.
  //
  // The swing band is deliberately far wider than the mean band: it is not a second
  // attempt at precision, it is a floor under what "holding" can be stretched to cover.
  // Ripple is still ranked, not priced, below — this only stops a plan that abandons the
  // target between injections from being promoted for having a tidy average.
  //
  // And it stays safe for esters where ripple is unavoidable: if NOTHING clears both
  // halves the gate stops discriminating, exactly as it always has, and the old ranking
  // picks the least-bad option.
  var _admits=function(r){
    var wk=r.weekly||[], lo=Infinity, hi=0;
    for(var i=(r.settleWeeks||0); i<wk.length; i++){
      if(wk[i].mean<lo) lo=wk[i].mean;
      if(wk[i].mean>hi) hi=wk[i].mean;
    }
    if(!isFinite(lo)||!(ctx.targetPmol>0)) return false;
    if(!(lo>=ctx.targetPmol*(1-_TC_HOLD_TOL) && hi<=ctx.targetPmol*(1+_TC_HOLD_TOL))) return false;
    var sw=(r.worstSettled==null)?r.worst:r.worstSettled;
    return !(sw>_TC_HOLD_SWING);
  };
  results.sort(function(a,b){
    var aOK=_admits(a), bOK=_admits(b);
    if(aOK!==bOK) return aOK?-1:1;
    // worstSettled, not worst — see the note in the scorer. The loading peak is an
    // ester property common to every candidate; ranking on it lets a near-constant
    // decide. Falls back to worst for any result that predates the field.
    var aw=(a.worstSettled==null)?a.worst:a.worstSettled;
    var bw=(b.worstSettled==null)?b.worst:b.worstSettled;
    var d=aw-bw;
    if(Math.abs(d)>_TIE) return d;
    var rp=_rippleCost(a)-_rippleCost(b);
    if(Math.abs(rp)>_TIE) return rp;
    return perWeekOf(a)-perWeekOf(b);
  });
  var tol=ctx.targetPmol*0.10;
  // ⚠️ THE FALLBACK MUST NOT CONTRADICT THE RANKING IT FALLS BACK FROM.
  // This tracked the lowest meanErr and used it whenever nothing was admissible — and
  // meanErr is an AVERAGE of the distance from target, so it forgives a sawtooth that
  // spends equal time above and below. On his record at a 1600 target, once-weekly
  // enanthate averaged 20 pmol/L out while swinging 861 to 2785, and won the fallback
  // over a daily-dithered plan holding 1406-1898 that averaged 88 out. The sort directly
  // above had already ranked them the other way round, on worstSettled — which is the
  // same question meanErr asks, answered without letting the peaks cancel the troughs.
  //
  // So the least-bad option is the best-ranked one, not the one with the tidiest
  // average. results is already sorted; the first candidate to survive refinement is it.
  var best=null, fallback=null;
  for(var ri=0; ri<results.length; ri++){
    var refined;
    if(results[ri].cadence&&(results[ri].cadence.variable||results[ri].cadence.dithered)){ 
      // Already solved at full iteration count; the fixed-cadence refiner cannot
      // express it and would silently collapse it back to one interval.
      if(!fallback) fallback=results[ri];
      if(results[ri].meanErr<=tol&&_admits(results[ri])){ best=results[ri]; break; }
      continue;
    }
    try{ refined=_tcSolveForCadence(ctx,results[ri].cadence,{iters:12}); }
    catch(e){ if(typeof _logErr==='function')_logErr('tcSolveRefine',e); continue; }
    // A refine pass can come back degenerate even when the cheap pass did not — keep
    // the cheap result rather than promoting an unusable one into the rankings.
    if(!refined||refined.degenerate) continue;
    results[ri]=refined;
    if(!fallback) fallback=refined;
    // ⚠️ RE-CHECK ADMISSIBILITY HERE — THE SORT RANKED THE CHEAP SOLVE.
    // The ranking above runs on the 4-iteration pass; this loop re-solves the leaders
    // at 12 and REPLACES them. A candidate can therefore arrive at the front of the
    // queue admissible and be accepted after refining into something that is not, which
    // is how an every-3-days plan holding 1267-1361 against a 1400 target was chosen
    // on price. meanErr alone does not catch it: its 10% tolerance is wider than the
    // 6% band, so a plan can miss the target and still pass.
    if(refined.meanErr<=tol&&_admits(refined)){ best=refined; break; }
  }
  if(!best) best=fallback||results[0];
  if(!best||best.degenerate) return {best:null, alternatives:[], target:ctx.targetPmol,
    degenerate:true, notes:['No cadence produced a usable schedule for this history.']};
  // Report the others as they were ranked, with the winner removed.
  results=results.filter(function(r){ return r!==best; });

  var notes=[];
  var guard=_tcSolveAnchorGuard(ctx);
  if(guard) notes.push(guard);
  // ── SAY WHAT THE INJECTIONS COST, AND WHAT SKIPPING SOME WOULD ────────────
  // The ranking now prices injections, so the reader is entitled to see the bill.
  // Without this the frequency is just a number at the top of a card and the trade
  // behind it — which is the whole of Henrik's 2026-09-16 question — is invisible.
  (function(){
    if(_capped===-1){
      notes.push('No schedule fits a limit of '+ctx.maxInjPerWeek+' injection'
        +(ctx.maxInjPerWeek===1?'':'s')+' a week at this target and syringe step, so the '
        +'limit was not applied. The options below are the unrestricted ones.');
    }else if(_capped>0){
      notes.push(_capped+' schedule'+(_capped===1?' was':'s were')+' excluded for needing '
        +'more than '+ctx.maxInjPerWeek+' injection'+(ctx.maxInjPerWeek===1?'':'s')+' a week.');
    }
    if(_tooSmall===-1){
      notes.push('No schedule keeps every draw at or above '+ctx.minMl+' ml at this target '
        +'and concentration, so that floor was not applied. A thinner vial would fix it: '
        +'the same milligrams in more millilitres is a bigger, more accurate draw.');
    }else if(_tooSmall>0){
      notes.push(_tooSmall+' schedule'+(_tooSmall===1?' was':'s were')+' excluded for asking '
        +'for a draw under '+ctx.minMl+' ml ('+Math.round(_minMg*10)/10+' mg at '
        +ctx.concMgPerMl+' mg/ml). Below that, syringe dead space is a bigger share of the '
        +'dose than the dose, and the barrel cannot be read that finely.');
    }
    if(!best) return;
    var bw=perWeekOf(best);
    // ALWAYS SAY THE FREQUENCY. It is the thing the user actually has to do, and until
    // now it was implicit in a cadence label. The comparison below rides on this line
    // when there is one to make; the line itself is not conditional on there being one.
    var line='This plan asks for about '+(Math.round(bw*10)/10)+' injection'
      +(Math.abs(bw-1)<0.05?'':'s')+' a week.';
    // The cheapest alternative that is meaningfully rarer, and what it would cost.
    var leaner=null;
    results.forEach(function(r){
      if(perWeekOf(r)>=bw-0.4) return;                       // not actually fewer
      if(!_admits(r)) return;                                // never trade target for convenience
      if(!leaner||perWeekOf(r)<perWeekOf(leaner)) leaner=r;
    });
    if(leaner){
      var dRip=Math.round((leaner.ripple-best.ripple)*100);
      var saved=Math.round((bw-perWeekOf(leaner))*10)/10;
      line+=' '+(leaner.cadence&&leaner.cadence.label||'A longer interval')
        +' also holds the target, with '+saved+' fewer a week, at '
        +(dRip>0?('about '+dRip+' more points of within-week swing'):'no more swing')
        +' — it is listed below and can be applied instead.';
    }
    // Why fewer, larger injections is not merely a preference.
    line+=' Syringe dead space is a fixed ~0.08 ml every time, whatever the dose, so it '
      +'is a far bigger share of a small draw than a large one.';
    notes.push(line);
  })();
  // ── HOW WELL IS THIS CURVE ACTUALLY CALIBRATED? ────────────────────────────
  // The guards above catch a curve that cannot be solved at all. They say nothing
  // about one that solves fine but rests on a weak anchor, and those numbers come out
  // looking exactly as confident as any other. The common case is a single draw taken
  // before the protocol started: the curve is then pinned at a point where almost no
  // drug was on board, and every level downstream is scaled off it.
  (function(){
    var bw=(typeof _tcBwEntries!=='undefined'&&_tcBwEntries)?_tcBwEntries:[];
    var _calNote=_tcCalibrationNote(bw, ctx.startDate);
    if(_calNote) notes.push(_calNote);
  })();
  if(best.phases.some(function(p){return p.overshoot;})){
    notes.push('The outgoing ester alone already puts you at or above '+Math.round(ctx.targetPmol)
      +' pmol/L in the early weeks, so the ramp starts at zero — no dose of the new ester can '
      +'bring a level DOWN. Those weeks are the old ester clearing, not a gap in the plan.');
  }
  if(best.phases.some(function(p){return p.unreachable;})){
    notes.push('Some weeks could not reach the target even at the maximum the solver will '
      +'consider ('+_TC_SOLVE_HI_MG+' mg per injection). Check the concentration and the target.');
  }
  // The app's own ceiling copy, not a new opinion. Above the healthy young-male range is
  // UNMEASURED — not proven harmful, not endorsed — and the solver still computes it.
  var ceil=(typeof _FT_REF!=='undefined')?_FT_REF:null;
  if(ceil&&ceil.ceiling_pmol_l&&ctx.targetPmol>ceil.ceiling_pmol_l){
    notes.push('Target '+Math.round(ctx.targetPmol)+' pmol/L is above the top of the healthy '
      +'young-male range ('+Math.round(ceil.ceiling_pmol_l)+' pmol/L). '
      +(ceil.above_ceiling_note||''));
  }
  notes.push('Doses are snapped to '+ctx.stepMl+' ml at '+ctx.concMgPerMl
    +' mg/ml, so each step is '+Math.round(best.stepMg*10)/10+' mg. The levels shown are the '
    +'SNAPPED schedule, not the exact solution.');
  // THE CONCENTRATION CAN BE THE LIMITING FACTOR, and it is invisible unless said.
  // One 0.1 ml step at 250 mg/ml is 25 mg — at every-2-days that is 87 mg/week of
  // granularity, so the dose can only land above or below the requirement and the
  // weekly level sawtooths. A thinner vial is a finer dial.
  // THE LEVER IS THE SYRINGE STEP, NOT THE VIAL.
  // This used to say "that is the vial, not the schedule" and suggest a thinner
  // concentration. That was wrong, and measurably so: at a fixed 250 mg/ml, going
  // from 0.1 to 0.05 to 0.01 ml steps takes the same solve from 13% drift to 10% to
  // 4%. The concentration is usually not the user's to choose — 250 mg/ml is the
  // standard vial — while the volume they draw is.
  if(best.stepPmol>ctx.targetPmol*0.08){
    var finer=(ctx.stepMl>0.025)?(ctx.stepMl/2):null;
    var msg='One '+ctx.stepMl+' ml step ('+Math.round(best.stepMg*10)/10+' mg) moves your level '
      +'by about '+Math.round(best.stepPmol)+' pmol/L, '
      +Math.round(100*best.stepPmol/ctx.targetPmol)+'% of target. That is what makes the level '
      +'sag between dose steps: the dose can only be held flat while the outgoing ester '
      +'keeps decaying under it.';
    if(finer) msg+=' Drawing to '+finer+' ml instead ('+Math.round(ctx.concMgPerMl*finer*10)/10
      +' mg per step at this concentration) roughly halves that.';
    notes.push(msg);
  }

  // ── AND HOW TO GET THERE, NOT ONLY WHERE TO END UP ───────────────────────
  // Computed against the schedule that WON, because a front-load is sized to the plan
  // it rides on: the maintenance rate decides the depot, and the depot decides the
  // dose. Computed last for the same reason.
  var loading=null;
  try{
    var _ld=_tcSolveLoadingDose(ctx, best);
    if(_ld&&_ld.loading&&_ld.plan){
      loading=_ld.loading;
      // The ramp that assumes the front-load REPLACES the one that does not. Anything
      // else shows a schedule solved for a gap the loading dose has already closed.
      best=_ld.plan;
    }
  }
  catch(e){ if(typeof _logErr==='function')_logErr('tcSolveLoadingDose',e); }
  if(loading){
    var _ln='Loading dose: make the first injection on '+loading.date+' '
      +loading.firstDoseMg+' mg instead of '+loading.maintenanceMg+' mg — an extra '
      +loading.mg+' mg ('+loading.ml+' ml), as ONE bigger injection rather than a second '
      +'one. It fills the depot to the level this schedule maintains instead of waiting '
      +'for it to fill at the maintenance rate, so you open at target instead of '
      +'climbing to it: across the plan the level sits about '+loading.missWith
      +' pmol/L from target on average, against '+loading.missWithout+' without it.';
    if(loading.peakOverWithout>loading.peakOver+0.5){
      _ln+=' The ramp is also gentler for it — without the loading dose the schedule has '
        +'to climb hard to close the opening gap and overshoots '+loading.peakOverWithout
        +'% in the middle of the plan; with it, '+loading.peakOver+'%.';
    }
    // ⚠️ SAY WHAT THE FAST ARRIVAL COSTS. The front-load is allowed to peak higher
    // while the depot fills than the settled plan ever does — that is the whole reason
    // it can close the gap in days — and a number the solver is willing to spend is a
    // number the person spending it is entitled to see. Stated as a multiple of the
    // peak this schedule already produces every week, because that is the comparison
    // that makes it judgeable: against target alone, "104% over" reads as reckless
    // when the plan it rides on does 53% every week for a year.
    if(loading.raisePeakOver!=null&&loading.raisePeakOver>loading.peakOver+0.5){
      _ln+=' Getting there this fast is paid for once, while the depot fills: over the '
        +'first '+loading.raiseWeeks+' week'+(loading.raiseWeeks===1?'':'s')+' the level '
        +'peaks about '+loading.raisePeakOver+'% over target, against '+loading.peakOver
        +'% once it settles'
        +((loading.raisePeakOverWithout!=null&&loading.raisePeakOverWithout>0)
          ?(' — and '+loading.raisePeakOverWithout+'% over the same weeks without it, '
            +'because the ramp climbing to close the gap is its own overshoot')
          :'')
        +'. If peaks are what you are managing, this is the trade: a higher few days '
        +'for weeks less spent below target.';
    }
    _ln+=' The whole schedule below was re-solved assuming this dose, so do not apply '
      +'one without the other.';
    notes.push(_ln);
  }

  return {
    // results already has `best` removed above — slicing again silently dropped the
    // next-ranked option, which is how the variable-interval solve came 2nd and was
    // never shown.
    best: best, alternatives: results, target: ctx.targetPmol, loading: loading,
    concMgPerMl: ctx.concMgPerMl, stepMl: ctx.stepMl, weeks: ctx.weeks,
    incomingId: ctx.incomingId, startDate: ctx.startDate, notes: notes,
    // dose_phases, in the shape the generator and the ramp editor already consume.
    dose_phases: best.phases.map(function(p){
      var e={w:p.w, d:String(Math.round(p.mg*10)/10), u:'mg'};
      if(p.iv>0)e.iv=p.iv;    // per-phase interval; absent means "use the compound's cadence"
      if(p.pattern&&p.pattern.length)e.pattern=p.pattern.slice();
      return e;
    })
  };
}

// ── Free-T history: the single, explicit writer ──────────────────────────────
// Persists /plasma-history EXACTLY as the plasma curve is currently displayed
// (from _tcDrawnFT). This is the ONLY thing in the app that writes free-T history,
// and it runs ONLY on an explicit user action — the "Update saved history" button.
// Nothing captures automatically: the history view fetches and plots, and stays put
// until the user chooses to refresh it. Returns Promise<bool> (true = written).
function tcSaveHistoryFromCurve() {
  if (typeof AGENT_URL === 'undefined') return Promise.resolve(false);
  var d = _tcDrawnFT;
  if (!d || !d.values || !d.values.length) return Promise.resolve(false);
  var maxV = 0;
  var entries = d.values.map(function(v, k){
    if (v > maxV) maxV = v;
    var dt = new Date(d.firstMs + k * 86400000);
    var ds = dt.getUTCFullYear() + '-' + String(dt.getUTCMonth()+1).padStart(2,'0') + '-' + String(dt.getUTCDate()).padStart(2,'0');
    return { date: ds, marker: 'free_t', value: v, unit: d.unit };
  });
  // Never persist an absurdly-high curve — that means a mis-calibration slipped through.
  if (d.unit === 'pmol/L' && maxV > 6000) return Promise.resolve(false);
  var hdrs = authHeaders({ 'Content-Type': 'application/json' });
  return fetch(AGENT_URL + '/plasma-history?marker=free_t', { method: 'DELETE', headers: hdrs })
    .then(function(){ return fetch(AGENT_URL + '/plasma-history/batch', {
        method: 'POST', headers: hdrs, body: JSON.stringify({ entries: entries }) }); })
    .then(function(r){ return !!(r && r.ok); })
    .catch(function(){ return false; });
}
// Button handler: capture once, with inline feedback on the button itself.
function tcUpdateSavedHistory(btnId) {
  var b = btnId && document.getElementById(btnId);
  if (b) { b.disabled = true; b.textContent = 'Saving\u2026'; }
  return tcSaveHistoryFromCurve().then(function(ok){
    if (b) { b.disabled = false; b.textContent = ok ? '\u2713 Saved history' : 'Could not save \u2014 try again'; }
    return ok;
  });
}

function _tcDrawManualChart(canvasId, log, zoom3) {
  var canvas = document.getElementById(canvasId);
  if (!canvas || !log || log.length === 0) return;

  var sorted = log.slice().sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  var _S = _tcFreeTSeries(sorted, { calFT: canvas._testCalFTHook, shbg: canvas._testShbgHook, start: canvas._testStartHook });
  var firstDate = _S.firstDate, totalDays = _S.totalDays, logDays = _S.logDays, total = _S.total, calFT = _S.calFT, scale = _S.scale,
      calFT_arr = _S.calFT_arr, _calFTlo = _S.calFTlo, _calFThi = _S.calFThi, unitLabel = _S.unitLabel,
      _mftNum = _S.measuredFT, _ghAnnot = _S.ghAnnot, _betaAnnot = _S.betaAnnot, _bfAnnot = _S.bfAnnot, _tier = _S.tier;
  var _pkLo = _S.totalLo, _pkHi = _S.totalHi, _hasPkBand = _S.hasPkBand,
      _pkLoCal = _S.calFTPkLo, _pkHiCal = _S.calFTPkHi;
  // Cache the per-day free-T EXACTLY as this chart displays it, so saving to T-History
  // stores verbatim what the user sees — no separate re-derivation, no divergence, no
  // calibration-context bug. Only when calibrated to a real measurement (calFT set); an
  // uncalibrated estimate is never eligible to become history. Runs day 0 → last
  // injection (matching the history view's "ends at the last injection" contract).
  // End at the last injection that has actually been TAKEN — its date on or before today.
  // The plasma log includes scheduled/future doses (a series projects forward), and
  // history must never run into the future: it stops where the last checked injection is.
  if (calFT && sorted.length) {
    var _hNowMs = Date.now(), _hLastPastMs = null;
    for (var _hi = 0; _hi < sorted.length; _hi++) {
      var _hms = new Date(sorted[_hi].date).getTime();
      if (isFinite(_hms) && _hms <= _hNowMs) _hLastPastMs = _hms;   // sorted ascending → last one wins
    }
    if (_hLastPastMs === null) {
      _tcDrawnFT = null;   // nothing taken yet — no history to store
    } else {
      var _hEnd = Math.max(0, Math.min(totalDays, Math.round((_hLastPastMs - firstDate.getTime()) / 86400000)));
      var _hVals = [];
      for (var _hk = 0; _hk <= _hEnd; _hk++) {
        var _hv = total[_hk] * (calFT_arr ? calFT_arr[_hk] : scale);
        _hVals.push((!isFinite(_hv) || _hv < 0) ? 0 : Math.round(_hv * 1000) / 1000);
      }
      _tcDrawnFT = { firstMs: firstDate.getTime(), unit: unitLabel || 'pmol/L', values: _hVals };
    }
  } else {
    _tcDrawnFT = null;
  }

  // Steady-state peak in pmol/L, taken from the SAME expression the chart plots
  // (total * calFT_arr). Second half of the series only, matching the ss window
  // _tcComputeStats uses, so the ramp-up does not read as the plateau.
  // This is a read, not a calculation: no model call, no re-derivation.
  (function(){
    // ⚠️ THE WINDOW IS THE DOSING PERIOD, NOT totalDays.
    // totalDays includes the WASHOUT TAIL, sized off the slowest half-life — for a
    // 75-day depot bound that is 323 days on top of a 61-day schedule. Halving
    // totalDays therefore put this window at day 192-385, i.e. Jan-Jul of the FOLLOWING
    // year, months after the last injection. It reported the decaying tail as the
    // steady-state exposure: 309 pmol/L "within the healthy young-male range" for a
    // protocol whose actual plateau is ~1090, above the 804 top of that range. The
    // reassurance was exactly backwards, and it disagreed with the chart directly
    // above it (894 today).
    // logDays is the last injection's day index — the same second-half-of-the-cycle
    // window _tcComputeStats uses, which is what the original comment intended.
    var _ssEnd  = (logDays > 0) ? Math.min(logDays, totalDays) : totalDays;
    var _ssFrom = Math.floor(_ssEnd / 2), _ssPk = 0;
    for (var _si = _ssFrom; _si <= _ssEnd; _si++) {
      var _sv = total[_si] * (calFT_arr ? calFT_arr[_si] : scale);
      if (isFinite(_sv) && _sv > _ssPk) _ssPk = _sv;
    }
    // calFT null means the baseline never solved, so the series is not on a
    // pmol/L scale and a multiple of it would be meaningless.
    _tcSsPeakPmol = (calFT && _ssPk > 0) ? _ssPk : null;
    var _el = document.getElementById('tc-exposure-note');
    if (_el) _el.innerHTML = (typeof _ftExposureHtml === 'function' && _tcSsPeakPmol)
      ? _ftExposureHtml(_tcSsPeakPmol) : '';
  })();

  var dpr  = window.devicePixelRatio || 1;
  var cssW = canvas.offsetWidth || 300;
  var cssH = 150;
  canvas.width  = cssW * dpr; canvas.height = cssH * dpr;
  canvas.style.width  = cssW + 'px'; canvas.style.height = cssH + 'px';
  var ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  // Estradiol overlay: plotted on its OWN right-hand axis (E2 ~40-600 pmol/L sits far
  // below free T ~200-2500 on a shared axis and would read as a flat line). Only when a
  // calibrated prediction exists; an uncalibrated band stays in the card, not the chart.
  var _e2 = _S.e2;
  var _e2draw = !!(_e2 && _e2.calibrated && calFT && _tcShowE2());
  var _E2_COL = '#e879c9';

  var PAD = {top:12, right: _e2draw ? 48 : 14, bottom:26, left:52};
  var cW  = cssW - PAD.left - PAD.right;
  var cH  = cssH - PAD.top  - PAD.bottom;

  var maxV = 0;
  for (var i = 0; i <= totalDays; i++) {
    var _svc = total[i] * (calFT_arr ? calFT_arr[i] : scale);
    var _sv  = _calFThi ? Math.max(_svc, total[i] * _calFThi[i]) : _svc;  // include band top
    if (_sv > maxV) maxV = _sv;
  }
  if (_mftNum && calFT && _mftNum > maxV) maxV = _mftNum * 1.1;
  if (!maxV) { ctx.fillStyle = '#555'; ctx.font = '11px -apple-system,system-ui,sans-serif'; ctx.fillText('No data', 10, 40); return; }
  var vMax = maxV * 1.1;

  // Clip x-axis to where free T last crosses back down to baseline (the interesting area)
  var xDays = totalDays;
  if (_mftNum && calFT) {
    xDays = _tcSettleDay(function (t) {
      return total[t] * (calFT_arr ? calFT_arr[t] : scale);
    }, totalDays, logDays);
  }

  // Zoom window
  var _zoom = zoom3 || _tcChartZoom || 'whole';
  var nowDay = Math.round((Date.now() - firstDate.getTime()) / 86400000);
  // Panning applies to Whole as well now: the trim decides the window, not what
  // exists, so dragging must still reach the washout. Every clamp is totalDays
  // rather than xDays for the same reason — otherwise a tighter trim would
  // silently shorten how far the other zooms can be dragged.
  // The window is built UNPANNED first (panDays 0 below), then slid by an offset
  // clamped to what the data actually holds. Applying a raw offset inside these
  // expressions let a fast flick push xStart past xEnd and invert the window —
  // 3mo dragged hard right produced xStart 10017 against xEnd 237.
  var panDays = 0;
  var xStart = 0, xEnd = xDays;
  if (_zoom === 'today')       { xStart = Math.max(0, nowDay - 2 + panDays); xEnd = Math.min(totalDays, nowDay + 2 + panDays); }
  else if (_zoom === 'week')   { xStart = Math.max(0, nowDay - 3 + panDays); xEnd = Math.min(totalDays, nowDay + 4 + panDays); }
  else if (_zoom === 'month')  { xStart = Math.max(0, nowDay - 15 + panDays); xEnd = Math.min(totalDays, nowDay + 15 + panDays); }
  // 3 months: the span a titration decision actually plays out over — long enough to see
  // accumulation trend, short enough to still resolve individual injections.
  else if (_zoom === '3mo')    { xStart = Math.max(0, nowDay - 45 + panDays); xEnd = Math.min(totalDays, nowDay + 45 + panDays); }
  else                         { xStart = 0; xEnd = Math.min(totalDays, xDays); }

  // Slide it. Whole pans too now: the trim chose the window, not what exists, so
  // the hidden washout must stay reachable by dragging. The clamped value is
  // written back so a flick past the end does not bank an offset the user then
  // has to drag all the way back.
  panDays = Math.max(-xStart, Math.min(Math.round(_tcChartPanOffset || 0), totalDays - xEnd));
  if (!(panDays === panDays)) panDays = 0;               // NaN guard
  _tcChartPanOffset = panDays;
  xStart += panDays; xEnd += panDays;
  // Whole view: make sure "today" is inside the window so its marker/level show
  // even when the curve has already washed back to baseline before today.
  if (_zoom === 'whole' && nowDay > xEnd && nowDay <= totalDays) xEnd = nowDay;
  if (xEnd <= xStart) xEnd = Math.min(xDays, xStart + 7);

  // Find peak within visible window
  var peakV = 0, peakT = 0;
  for (var _pi = xStart; _pi <= xEnd; _pi++) {
    var _pv = total[_pi] * (calFT_arr ? calFT_arr[_pi] : scale);
    if (_pv > peakV) { peakV = _pv; peakT = _pi; }
  }

  function xOf(t){ return PAD.left + ((t - xStart) / (xEnd - xStart)) * cW; }
  function yOf(v){ return PAD.top  + cH - (v / vMax) * cH; }

  // E2 right-axis scale: max of the E2 band over the VISIBLE window (so the axis tracks
  // the zoom, like the free-T axis). Its own scale, never shared with free T.
  var _e2Max = 0;
  if (_e2draw) {
    for (var _em = xStart; _em <= xEnd; _em++) {
      var _ev = (_e2.hi && isFinite(_e2.hi[_em])) ? _e2.hi[_em]
              : (_e2.mid && _e2.mid[_em] != null && isFinite(_e2.mid[_em]) ? _e2.mid[_em] : 0);
      if (_ev > _e2Max) _e2Max = _ev;
    }
    if (!(_e2Max > 0)) _e2draw = false;
  }
  var _e2VMax = _e2Max * 1.15;
  function yOfE2(v){ return PAD.top + cH - (v / _e2VMax) * cH; }

  var winDays = xEnd - xStart;
  var gridStep = winDays <= 7 ? 1 : winDays <= 30 ? 5 : xDays <= 28 ? 7 : xDays <= 84 ? 14 : 28;
  ctx.strokeStyle = '#2a2a2a'; ctx.lineWidth = 0.5;
  for (var dg = xStart; dg <= xEnd; dg += gridStep) {
    var gx = xOf(dg);
    ctx.beginPath(); ctx.moveTo(gx, PAD.top); ctx.lineTo(gx, PAD.top + cH); ctx.stroke();
  }

  // Measured FT reference line — teal: this is calibrated to the user's own labs
  if (_mftNum && calFT) {
    var _refY = yOf(_mftNum);
    ctx.strokeStyle = DATA_TEAL + '99'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(PAD.left, _refY); ctx.lineTo(PAD.left + cW, _refY); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = DATA_TEAL + 'cc'; ctx.font = '8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'left';
    ctx.fillText(Math.round(_mftNum), PAD.left + 3, _refY - 2);
  }

  ctx.fillStyle = '#555'; ctx.font = '9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
  for (var ti = 0; ti <= 3; ti++) {
    var ty = PAD.top + (cH / 3) * ti;
    ctx.strokeStyle = '#2a2a2a'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(PAD.left, ty); ctx.lineTo(PAD.left + cW, ty); ctx.stroke();
    var tv = vMax * (1 - ti / 3);
    ctx.fillText(calFT ? Math.round(tv) : (tv >= 100 ? Math.round(tv) : tv >= 10 ? tv.toFixed(1) : tv.toFixed(2)), PAD.left - 4, ty + 3);
  }
  ctx.save(); ctx.translate(10, PAD.top + cH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.fillStyle = '#444';
  ctx.font = '8px -apple-system,system-ui,sans-serif';
  ctx.fillText(unitLabel, 0, 0); ctx.restore();

  // ── ESTIMATE STATE — an educated guess, labelled as one. ──
  // Without a dated lab the curve is calibrated to the POPULATION AVERAGE for the user's
  // age. It is still a real pmol/L curve — units never change — but the level it is
  // pinned to is a population figure, not this user's. Say so plainly and ask for a test.
  // Drawn as ONE block below, next to the badge — not here. This used to paint three
  // lines starting at PAD.top+10, directly underneath the pill badge that starts at
  // PAD.top+2, so the badge sat on top of the first line and the result read
  // "...ge for your age" over a coloured pill, with the remaining two lines running
  // across the curve. Two separate warnings saying the same thing, overlapping.

  // SHBG suppression + β-source annotation (top-right of chart)
  if (_ghAnnot) {
    ctx.font = '8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
    ctx.fillStyle = '#3cffa077';
    ctx.fillText(_ghAnnot, PAD.left + cW, PAD.top + 9);
  }
  if (_betaAnnot) {
    ctx.font = '8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
    ctx.fillStyle = '#8891a5aa';   // muted: shows whether β is personalised or population default
    ctx.fillText(_betaAnnot, PAD.left + cW, PAD.top + (_ghAnnot ? 19 : 9));
  }
  if (_bfAnnot) {
    ctx.font = '8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
    ctx.fillStyle = '#ff6b2baa';   // amber: SHBG baseline personalised from body fat %
    ctx.fillText(_bfAnnot, PAD.left + cW, PAD.top + ((_ghAnnot ? 10 : 0) + (_betaAnnot ? 10 : 0) + 9));
  }

  var lineColor = _tcCompInfo(sorted[0].compId).dot || '#e8a020';

  // SHBG β-uncertainty band: shaded region between the β=0.15 and β=0.40 free-T curves.
  // Pinches to zero width at the bloodwork draw (calibrated) and widens away from it.
  // ── PK uncertainty band ─────────────────────────────────────────────────────
  // Drawn first, so the SHBG band and the curve itself sit on top of it. Only appears
  // for compounds whose backend entry declares a half-life range; for a depot ester that
  // range is the published inter-individual spread, and it is wide enough that a single
  // line would misrepresent the evidence. See the backend's
  // docs/enhanced-bodybuilding/11-testosterone-undecanoate-pk.md
  if (calFT && _hasPkBand && _pkLo && _pkHi) {
    var _pkTop = function(t){ return Math.max(_pkLo[t]*_pkLoCal, _pkHi[t]*_pkHiCal) || 0; };
    var _pkBot = function(t){ return Math.min(_pkLo[t]*_pkLoCal, _pkHi[t]*_pkHiCal) || 0; };
    ctx.beginPath();
    ctx.moveTo(xOf(xStart), yOf(_pkTop(xStart)));
    for (var _pt = xStart + 1; _pt <= xEnd; _pt++) ctx.lineTo(xOf(_pt), yOf(_pkTop(_pt)));
    for (var _pb = xEnd; _pb >= xStart; _pb--) ctx.lineTo(xOf(_pb), yOf(_pkBot(_pb)));
    ctx.closePath();
    ctx.fillStyle = lineColor + '14';
    ctx.fill();
    ctx.strokeStyle = lineColor + '33';
    ctx.setLineDash([3,3]); ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xOf(xStart), yOf(_pkTop(xStart)));
    for (var _pt2 = xStart + 1; _pt2 <= xEnd; _pt2++) ctx.lineTo(xOf(_pt2), yOf(_pkTop(_pt2)));
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(xOf(xStart), yOf(_pkBot(xStart)));
    for (var _pb2 = xStart + 1; _pb2 <= xEnd; _pb2++) ctx.lineTo(xOf(_pb2), yOf(_pkBot(_pb2)));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (calFT_arr && _calFTlo && _calFThi) {
    var _bandTop = function(t){ return Math.max(total[t]*_calFTlo[t], total[t]*_calFThi[t]) || 0; };
    var _bandBot = function(t){ return Math.min(total[t]*_calFTlo[t], total[t]*_calFThi[t]) || 0; };
    ctx.beginPath();
    ctx.moveTo(xOf(xStart), yOf(_bandTop(xStart)));
    for (var _bt = xStart + 1; _bt <= xEnd; _bt++) ctx.lineTo(xOf(_bt), yOf(_bandTop(_bt)));
    for (var _bb = xEnd; _bb >= xStart; _bb--) ctx.lineTo(xOf(_bb), yOf(_bandBot(_bb)));
    ctx.closePath();
    ctx.fillStyle = lineColor + '26';
    ctx.fill();
  }

  // Today's level y — computed early so the peak label (same left-axis lane) can dodge it.
  var _tdClamp = Math.max(0, Math.min(totalDays, nowDay));
  var _tdLvl = calFT ? (total[_tdClamp] * (calFT_arr ? calFT_arr[_tdClamp] : scale)) : 0;
  var _todayLabelY = (calFT && _tdLvl > 0 && nowDay >= xStart && nowDay <= xEnd) ? yOf(_tdLvl) : null;

  // Peak highlight line + y-axis label
  if (calFT && peakV > 0 && peakV > (_mftNum || 0) * 1.05) {
    var _pkY = yOf(peakV);
    ctx.strokeStyle = lineColor + 'aa'; ctx.lineWidth = 1; ctx.setLineDash([4,3]);
    ctx.beginPath(); ctx.moveTo(PAD.left, _pkY); ctx.lineTo(PAD.left + cW, _pkY); ctx.stroke();
    ctx.setLineDash([]);
    // Keep the peak number clear of today's boxed number when the two sit at the same height.
    var _pkTextY = (_todayLabelY != null) ? _tcNudgeLabelY(_pkY, [_todayLabelY], 11, PAD.top + 6, PAD.top + cH - 2) : _pkY;
    ctx.fillStyle = lineColor; ctx.font = 'bold 8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
    ctx.fillText(Math.round(peakV), PAD.left - 4, _pkTextY + 3);
  }

  var grad = ctx.createLinearGradient(0, PAD.top, 0, PAD.top + cH);
  grad.addColorStop(0, lineColor + '55'); grad.addColorStop(1, lineColor + '00');
  ctx.beginPath(); ctx.moveTo(xOf(xStart), PAD.top + cH);
  for (var t2 = xStart; t2 <= xEnd; t2++) {
    ctx.lineTo(xOf(t2), yOf(total[t2] * (calFT_arr ? calFT_arr[t2] : scale) || 0));
  }
  ctx.lineTo(xOf(xEnd), PAD.top + cH);
  ctx.closePath(); ctx.fillStyle = grad; ctx.fill();

  ctx.beginPath(); ctx.moveTo(xOf(xStart), yOf(total[xStart] * (calFT_arr ? calFT_arr[xStart] : scale) || 0));
  for (var t3 = xStart + 1; t3 <= xEnd; t3++) {
    ctx.lineTo(xOf(t3), yOf(total[t3] * (calFT_arr ? calFT_arr[t3] : scale) || 0));
  }
  // The plasma curve is ALWAYS a solid line. Estimate tiers used to draw it dashed, which
  // made an uncalibrated curve read as broken rather than uncertain — at Whole zoom the
  // dashes alias against the injection cycles and the line disappears entirely. Lower
  // confidence is already carried by the badge, the wider band and the axis note; it does
  // not also need to degrade the line itself.
  ctx.strokeStyle = lineColor; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
  ctx.setLineDash([]);

  // ── ESTRADIOL (E2) OVERLAY — right axis, pink ────────────────────────────────
  // The band (lo..hi) shaded, the central line solid. When the central line is null
  // (a sub-anchor aromatase-inhibitor dose) only the band is drawn — never a false
  // point. Same visible window as free T; its own y-scale (yOfE2).
  if (_e2draw) {
    var _e2clip = function(v){ return (isFinite(v) && v >= 0) ? v : 0; };
    if (_e2.lo && _e2.hi) {
      ctx.beginPath();
      ctx.moveTo(xOf(xStart), yOfE2(_e2clip(_e2.hi[xStart])));
      for (var _eh = xStart + 1; _eh <= xEnd; _eh++) ctx.lineTo(xOf(_eh), yOfE2(_e2clip(_e2.hi[_eh])));
      for (var _elo = xEnd; _elo >= xStart; _elo--) ctx.lineTo(xOf(_elo), yOfE2(_e2clip(_e2.lo[_elo])));
      ctx.closePath();
      ctx.fillStyle = _E2_COL + '22'; ctx.fill();
    }
    if (_e2.mid) {
      ctx.beginPath();
      var _eStarted = false;
      for (var _ec = xStart; _ec <= xEnd; _ec++) {
        var _emv = _e2.mid[_ec];
        if (_emv == null || !isFinite(_emv)) { _eStarted = false; continue; }
        var _ex = xOf(_ec), _ey = yOfE2(_emv);
        if (!_eStarted) { ctx.moveTo(_ex, _ey); _eStarted = true; } else { ctx.lineTo(_ex, _ey); }
      }
      ctx.strokeStyle = _E2_COL; ctx.lineWidth = 1.75; ctx.lineJoin = 'round'; ctx.stroke();
    }
    // Right axis ticks in the E2 colour, so which line reads off which axis is clear.
    ctx.fillStyle = _E2_COL; ctx.font = '9px -apple-system,system-ui,sans-serif';
    ctx.textAlign = 'left';
    for (var _et = 0; _et <= 3; _et++) {
      var _etv = _e2VMax * _et / 3;
      ctx.fillText(String(Math.round(_etv)), PAD.left + cW + 4, yOfE2(_etv) + 3);
    }
    ctx.font = '8px -apple-system,system-ui,sans-serif';
    ctx.fillText('E2', PAD.left + cW + 4, PAD.top - 2);
    // Legend: Free T (left axis) vs E2 (right axis).
    ctx.font = '9px -apple-system,system-ui,sans-serif';
    ctx.fillStyle = lineColor; ctx.fillRect(PAD.left + 2, PAD.top + 2, 10, 2);
    ctx.fillStyle = '#aaa'; ctx.fillText('Free T', PAD.left + 15, PAD.top + 6);
    var _lgx = PAD.left + 15 + ctx.measureText('Free T').width + 10;
    ctx.fillStyle = _E2_COL; ctx.fillRect(_lgx, PAD.top + 2, 10, 2);
    ctx.fillStyle = '#aaa'; ctx.fillText('E2' + (_e2.aiBand ? ' (band)' : ''), _lgx + 13, PAD.top + 6);
    ctx.textAlign = 'start';
  }

  // ── PER-ESTER ATTRIBUTION LINES ────────────────────────────────────────────
  // Drawn ON TOP of the total, not under it: they sit below it by construction and
  // the gradient fill under the total curve would otherwise wash them out. Thinner
  // than the total (1.5 vs 2) so the headline curve still reads as the headline.
  // Only when more than one compound is in play — see _tcAttrCompIds.
  var _attr = _tcAttrSeries(_S, sorted);
  if (calFT && _attr.length) {
    if (canvas._testAttrHook) canvas._testAttrHook(_attr);
    _attr.forEach(function(_c) {
      if (!_tcAttrVisible(_c.id)) return;
      // SAME per-day conversion factor as the total curve. This is what makes the
      // lines sum to it rather than being a second, disagreeing model.
      var _cv = function(t) {
        var v = _c.rate[t] * (calFT_arr ? calFT_arr[t] : scale);
        return (isFinite(v) && v > 0) ? v : 0;
      };
      ctx.beginPath();
      ctx.moveTo(xOf(xStart), yOf(_cv(xStart)));
      for (var _ct = xStart + 1; _ct <= xEnd; _ct++) ctx.lineTo(xOf(_ct), yOf(_cv(_ct)));
      ctx.strokeStyle = _c.color; ctx.lineWidth = 1.5; ctx.lineJoin = 'round';
      ctx.stroke();
    });
  }

  // AVERAGE reference line (teal, toggleable) — the mean level over the CURRENTLY
  // VISIBLE window, so it tracks the zoom (day/week/month/whole) instead of sitting at
  // one global value. In Whole it reads the whole-cycle average; zoom in and it reports
  // the average of just what you're looking at. Still makes the "peak differs, average
  // doesn't" point: an infrequent-large schedule peaks far above it, a frequent one hugs it.
  if (calFT && _tcShowAvg()) {
    // ⚠️ THE AVERAGE STOPS AT THE LAST INJECTION.
    // Henrik, 2026-08-29: "Average should not include time before first injection in
    // history or after last planned injection in the current active protocol."
    //
    // It ran over the whole visible window, so at Whole zoom it averaged in the washout
    // tail — a stretch where nothing is being taken and the level is decaying toward
    // zero by construction. That dragged the figure well below anything the schedule
    // actually holds: a plan sitting at ~1570 reported avg 1051 because a month of decay
    // was counted as part of it. logDays is the last injection's day index, and day 0 is
    // the first, so the series bounds are the answer.
    //
    // If the visible window is entirely inside the tail there is nothing to average and
    // the line is hidden rather than reporting the decay as a level.
    var _avgTo   = (logDays > 0) ? Math.min(xEnd, logDays) : xEnd;
    var _avgFrom = Math.max(xStart, 0);
    var _avgSum = 0, _avgN = 0;
    for (var _ai = _avgFrom; _ai <= _avgTo; _ai++) { _avgSum += total[_ai] * (calFT_arr ? calFT_arr[_ai] : scale); _avgN++; }
    var _avgLvl = _avgN > 0 ? _avgSum / _avgN : 0;
    if (canvas._testAvgHook) canvas._testAvgHook({ avg: _avgLvl, xStart: xStart, xEnd: xEnd,
                                                  avgFrom: _avgFrom, avgTo: _avgTo, logDays: logDays });
    if (_avgLvl > 0 && _avgLvl <= vMax) {
      var _avY = yOf(_avgLvl);
      ctx.strokeStyle = '#5ad1b0cc'; ctx.lineWidth = 1; ctx.setLineDash([1,3]);
      ctx.beginPath(); ctx.moveTo(PAD.left, _avY); ctx.lineTo(PAD.left + cW, _avY); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#5ad1b0'; ctx.font = 'bold 8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
      ctx.fillText('avg ' + Math.round(_avgLvl), PAD.left + cW, _avY - 3);
    }
  }

  // Warning badge for estimate tiers — a pill top-left of the plot so the user never
  // mistakes an age-default / no-SHBG curve for a bloodwork-calibrated result.
  if (_tier && _tier !== 'measured' && calFT) {
    var _badge = (_tier === 'estimate') ? '⚠ ESTIMATE · NO BLOODWORK' : '⚠ EST · NO SHBG DATA';
    ctx.font = 'bold 8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'left';
    var _badgeW = (ctx.measureText(_badge).width || 0) + 10;
    var _bx = PAD.left + 2, _by = PAD.top + 2;
    ctx.fillStyle = '#e8a020dd';
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(_bx, _by, _badgeW, 12, 3); ctx.fill(); }
    else { ctx.fillRect(_bx, _by, _badgeW, 12); }
    ctx.fillStyle = '#1a1205'; ctx.fillText(_badge, _bx + 5, _by + 9);
    // One line of guidance, BELOW the pill (badge is 12px tall from _by), so nothing
    // overlaps. It says what to do; the badge already says what is wrong.
    ctx.font = '8px -apple-system,system-ui,sans-serif';
    ctx.fillStyle = '#e0a030bb';
    ctx.fillText('Not your levels — add a dated blood test',
                 _bx + 1, _by + 23);
  }

  // "Now" vertical line + TODAY'S free-T level (Y-axis label) — shown in EVERY
  // zoom, including Whole. The horizontal marker + left-axis number always report
  // today's estimated free T; a dot marks where "now" meets the curve.
  var _ndClamp = Math.max(0, Math.min(totalDays, nowDay));
  var _nowLvl = calFT ? (total[_ndClamp] * (calFT_arr ? calFT_arr[_ndClamp] : scale)) : 0;
  if (canvas._testNowHook) canvas._testNowHook(_nowLvl);
  if (nowDay >= xStart && nowDay <= xEnd) {
    var nowX = xOf(nowDay);
    ctx.strokeStyle = '#ffffff33'; ctx.lineWidth = 1.5; ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(nowX, PAD.top); ctx.lineTo(nowX, PAD.top + cH); ctx.stroke();
    ctx.fillStyle = '#ffffff99'; ctx.font = 'bold 8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('today', nowX, PAD.top + 8);
    if (calFT && _nowLvl > 0) {
      var _nlY = yOf(_nowLvl);
      ctx.strokeStyle = '#ffffff66'; ctx.lineWidth = 1; ctx.setLineDash([2,2]);
      ctx.beginPath(); ctx.moveTo(PAD.left, _nlY); ctx.lineTo(PAD.left + cW, _nlY); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffffff'; ctx.beginPath(); ctx.arc(nowX, _nlY, 3, 0, 2*Math.PI); ctx.fill();
      // Boxed Y-axis label so today's level stays legible over the gridline numbers.
      var _lbl = String(Math.round(_nowLvl));
      ctx.font = 'bold 9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
      var _tw = ctx.measureText(_lbl).width;
      ctx.fillStyle = '#000000cc'; ctx.fillRect(PAD.left - 7 - _tw, _nlY - 6, _tw + 6, 12);
      ctx.fillStyle = '#ffffff'; ctx.fillText(_lbl, PAD.left - 4, _nlY + 3);
    }
  }

  sorted.forEach(function(e) {
    var injectDay = Math.round((new Date(e.date + 'T12:00:00') - firstDate) / 86400000);
    if (injectDay < xStart || injectDay > xEnd) return;
    var dot = _tcCompInfo(e.compId).dot || lineColor;
    var ix = xOf(injectDay);
    ctx.strokeStyle = dot + '99'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(ix, PAD.top + cH); ctx.lineTo(ix, PAD.top + cH + 5); ctx.stroke();
  });

  // ── SCHEDULED BUT NEVER TICKED — marked WHERE THE CURVE GOES FLAT ──────────
  // These doses are excluded from the model (a plan the user did not confirm taking
  // is not the past — unchanged rule), which is correct but invisible: the curve
  // simply stops rising, and with a 56-day depot it can tip into a visible DECLINE
  // for several days. Reported three times as "the curve flatlines", most recently
  // read as an artefact of two adjacent series joining — it is not, the join is
  // seamless. The note under the chart already names the dates; the gap has to be
  // legible at the point it happens, not only in prose. Drawn as a hollow amber
  // stem so it reads as "a dose belongs here and is not counted", never as a dose.
  var _skVis = _tcSkippedVisible();
  if (_skVis.length) {
    ctx.save();
    _skVis.forEach(function(e) {
      if (!e || !e.date) return;
      var sd = Math.round((new Date(e.date + 'T12:00:00') - firstDate) / 86400000);
      if (sd < xStart || sd > xEnd) return;
      var sx = xOf(sd);
      ctx.strokeStyle = '#e8a020cc'; ctx.lineWidth = 1; ctx.setLineDash([2,2]);
      ctx.beginPath(); ctx.moveTo(sx, PAD.top); ctx.lineTo(sx, PAD.top + cH + 5); ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.arc(sx, PAD.top + cH + 3, 2.2, 0, Math.PI * 2);
      ctx.strokeStyle = '#e8a020'; ctx.lineWidth = 1.2; ctx.stroke();
    });
    ctx.restore();
  }

  // Bloodwork dots — one per entry that has a free_t value, plotted at their calendar date
  if (_tcBwEntries && calFT) {
    _tcBwEntries.forEach(function(bwE) {
      if (bwE.free_t == null) return;
      var bwDay = Math.round((new Date(bwE.date + 'T12:00:00') - firstDate) / 86400000);
      if (bwDay < xStart || bwDay > xEnd) return;
      var bwX = xOf(bwDay);
      var bwY = yOf(bwE.free_t);
      ctx.beginPath();
      ctx.arc(bwX, bwY, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#e8a020cc';
      ctx.fill();
      ctx.strokeStyle = '#e8a020';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    });
  }

  ctx.fillStyle = '#555'; ctx.font = '9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'center';
  var labelEvery = winDays <= 7 ? 1 : winDays <= 30 ? 5 : xDays <= 28 ? 7 : xDays <= 84 ? 14 : 28;
  // The ladder above tops out at one label per 28 days, which was fine while the widest
  // span was a few months. A slow depot ester now carries a washout tail sized off its
  // half-life, so the visible span can exceed a year — at which point 28-day spacing
  // packs ~14 labels into room for ~8 and they overlap into an unreadable smear.
  // Widen only when they genuinely would not fit, so every span that already fitted
  // keeps its existing spacing exactly.
  // Widen only when the labels genuinely would not fit. This must be measured against
  // the VISIBLE span (winDays), not the total series length: zoomed in to a month the
  // window is ~30 days even when the whole series runs past a year, and sizing off the
  // total pushed the step beyond the window so only the leftmost label ever drew.
  if (winDays > 84) {
    var _lblMinPx  = 44;   // "26 Sep" at 9px plus breathing room
    var _maxLabels = Math.max(2, Math.floor(cW / _lblMinPx));
    while (Math.floor(winDays / labelEvery) + 1 > _maxLabels) labelEvery *= 2;
  }
  // Whatever the ladder produced, never step past the visible window — that is what
  // leaves an axis with a single lonely label.
  if (labelEvery > Math.max(1, Math.floor(winDays / 2))) {
    labelEvery = Math.max(1, Math.floor(winDays / 2));
  }
  for (var dl = xStart; dl <= xEnd; dl += labelEvery) {
    var lx = xOf(dl);
    var labelDate = new Date(firstDate.getTime() + dl * 86400000);
    var _MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    var lbl = labelDate.getDate() + ' ' + _MONTHS[labelDate.getMonth()];
    ctx.fillText(lbl, lx, PAD.top + cH + 18);
  }
  // canPan: Whole is draggable only when the trim actually hid something.
  canvas._tcPanState = {xStart: xStart, xEnd: xEnd, cW: cW, zoom: _zoom,
                        canPan: (xEnd < totalDays || xStart > 0)};
}

// ── OPTIMIZER ─────────────────────────────────────────────────────────────────

function _tcOptimize() {
  var result = {plan: null, suggestions: [], warnings: [], calibration: {}};

  var ttNum   = parseDec(_tcp.totalT)          || 0;
  var shbgNum = parseDec(_tcp.shbg)            || 0;
  var mftNum  = parseDec(_tcp.measuredFT)      || 0;
  var curDose = parseDec(_tcp.currentDoseMgWk) || 0;
  var tgtFT   = parseDec(_tcp.targetFT)        || 0;

  var vermFT  = (ttNum > 0 && shbgNum > 0) ? _tcVermeulenFT(ttNum, shbgNum) : null;
  var ftFrac  = null;
  if (mftNum > 0 && ttNum > 0)    ftFrac = mftNum / (ttNum * 1000);
  else if (vermFT && ttNum > 0)   ftFrac = vermFT  / (ttNum * 1000);

  var targetTT = (tgtFT > 0 && ftFrac > 0) ? (tgtFT / ftFrac / 1000) : null;
  var mgToNmol = (curDose > 0 && ttNum > 0) ? (ttNum / curDose) : null;

  result.calibration = {ttNum:ttNum, shbgNum:shbgNum, mftNum:mftNum, curDose:curDose,
                        tgtFT:tgtFT, vermFT:vermFT, ftFrac:ftFrac,
                        targetTT:targetTT, mgToNmol:mgToNmol};

  // Always suggest HCG
  var hasHCG = _tcp.inventory.some(function(inv){ return inv.compId === 'hcg'; });
  result.suggestions.push(hasHCG ? {
    type: 'hcg-included', priority: 0,
    message: 'HCG in inventory — run 250–500 IU 2×/week alongside TRT to maintain testicular function.'
  } : {
    type: 'hcg-missing', priority: 1,
    message: 'Add HCG (250–500 IU 2×/week) to prevent testicular atrophy and preserve intratesticular testosterone.'
  });

  var testInv = _tcp.inventory.filter(function(inv){ return inv.compId !== 'hcg'; });

  if (testInv.length === 0) {
    result.suggestions.push({
      type: 'no-inventory', priority: 2,
      message: 'Open the inventory above to equip your compounds — T-Calc will build an optimised multi-ester schedule.'
    });
    return result;
  }

  // ── Determine total weekly dose ───────────────────────────────────────────
  var autoMgPerWeek, doseSource;
  if (targetTT !== null && mgToNmol !== null) {
    autoMgPerWeek = targetTT / mgToNmol;
    doseSource    = 'personal';
  } else if (targetTT !== null) {
    autoMgPerWeek = targetTT / 0.20;
    doseSource    = 'population';
    result.suggestions.push({
      type: 'calibration-estimate', priority: 3,
      message: 'Dose uses population average (±50% accuracy). Add your current weekly dose alongside bloodwork for a personal calculation.'
    });
  } else if (tgtFT > 0) {
    autoMgPerWeek = 150;
    doseSource    = 'default';
    result.suggestions.push({
      type: 'need-bloodwork', priority: 2,
      message: 'Enter Total T from bloodwork to enable personal dosing. Showing 150 mg/wk as a starting point.'
    });
  } else {
    autoMgPerWeek = 150;
    doseSource    = 'default';
    result.suggestions.push({
      type: 'using-default', priority: 3,
      message: 'Enter bloodwork + target free T for a personalised dose. Showing 150 mg/wk as a starting point.'
    });
  }

  autoMgPerWeek = Math.max(50, Math.min(600, autoMgPerWeek));

  var ovDose     = parseDec(_tcp.overrideDoseMgWk)    || 0;
  var ovInterval = parseDec(_tcp.overrideIntervalDays) || 0;
  var isManual   = ovDose > 0 || ovInterval > 0;
  if (isManual) doseSource = 'manual';
  var reqMgPerWeek = ovDose > 0 ? ovDose : autoMgPerWeek;

  // ── Dose allocation: PK-optimal (equal SS trough per ester) ─────────────
  // w_i = (e^(k_i × iv_i) − 1) / iv_i.  Short esters clear faster so they
  // need more mg/week to hold the same trough — the weight reflects that.
  // This minimises combined peak:trough regardless of which esters are equipped.
  // Stock amounts only drive coverage warnings — they never cap the cycle.
  var pkWeights = testInv.map(function(inv) {
    var cd = _tcCompInfo(inv.compId);
    var k  = Math.LN2 / cd.halfLifeDays;
    var iv = _tcSnapInterval(0.585 * cd.halfLifeDays);
    return (Math.exp(k * iv) - 1) / iv;
  });
  var totalPkWeight = pkWeights.reduce(function(a, b){ return a + b; }, 0);

  var effectiveCycle = _tcp.cycleDays;  // never capped by stock
  var compoundPlans  = [];

  testInv.forEach(function(inv, idx) {
    var cd       = _tcCompInfo(inv.compId);
    var bioav    = cd.bioavailability || 1;
    var frac     = totalPkWeight > 0 ? pkWeights[idx] / totalPkWeight : 1 / testInv.length;
    var stock    = parseDec(inv.totalMg) || 0;
    var compMgWkBioav  = reqMgPerWeek * frac;        // bioavailable mg/week for this compound
    var compMgWkApplied = compMgWkBioav / bioav;     // applied mg/week (what the user actually uses)

    var optInterval  = 0.585 * cd.halfLifeDays;
    var compInterval = ovInterval > 0         ? ovInterval
                     : _tcp.preferredFreqDays !== 'auto' ? _tcSnapInterval(parseDec(_tcp.preferredFreqDays) || optInterval)
                     : _tcSnapInterval(optInterval);

    // Cap applied dose per application when the compound has a physical maximum
    // (e.g. transdermal gel: 2 sachets × 50 mg = 100 mg per application)
    if (cd.maxDailyDoseMg) {
      var rawDosePerInj = compMgWkApplied * compInterval / 7;
      if (rawDosePerInj > cd.maxDailyDoseMg) {
        compMgWkApplied = cd.maxDailyDoseMg * 7 / compInterval;
        compMgWkBioav   = compMgWkApplied * bioav;
      }
    }

    // Warn when stock runs short — never shorten the cycle; user can reorder
    if (stock > 0) {
      var weeksAvail = stock / compMgWkApplied;
      if (weeksAvail < _tcp.cycleDays / 7 * 0.9) {
        result.suggestions.push({
          type: 'insufficient-inventory', priority: 1,
          message: '⚠ ' + cd.name + ' stock (' + Math.round(stock) + ' mg) covers ~' +
                   Math.floor(weeksAvail) + ' wk at ' + Math.round(compMgWkApplied) + ' mg/wk applied' +
                   ' — reorder before W' + (Math.floor(weeksAvail) + 1) + '.'
        });
      }
    }

    var ptr = _tcPeakTroughRatio(cd.halfLifeDays, compInterval);
    if (ptr > 2.5) {
      result.warnings.push({
        type: 'high-peak-trough',
        message: cd.name + ' peak:trough ' + ptr.toFixed(1) + '× exceeds 2.5× — increase frequency or use a shorter ester.'
      });
    }

    // Cost per mg from user-entered purchase price (cost is per applied mg)
    var costTotal  = parseDec(inv.costTotal) || 0;
    var costPerMg  = (costTotal > 0 && stock > 0) ? costTotal / stock : null;
    var costPerWeek = costPerMg !== null ? compMgWkApplied * costPerMg : null;

    compoundPlans.push({
      compId:           cd.id,
      cd:               cd,
      intervalDays:     compInterval,
      autoIntervalDays: _tcSnapInterval(optInterval),
      dosePerInj:       Math.round(compMgWkApplied * compInterval / 7 * 10) / 10,  // applied mg per dose
      mgPerWeek:        Math.round(compMgWkBioav),                                   // bioavailable mg/week shown in summary
      costPerMg:        costPerMg,
      costPerWeek:      costPerWeek !== null ? Math.round(costPerWeek * 100) / 100 : null
    });
  });

  // Total cycle cost (only when every compound has cost data)
  var totalCostPerCycle = null;
  if (compoundPlans.length > 0 && compoundPlans.every(function(cp){ return cp.costPerWeek !== null; })) {
    totalCostPerCycle = Math.round(
      compoundPlans.reduce(function(s, cp){ return s + cp.costPerWeek * effectiveCycle / 7; }, 0) * 100
    ) / 100;
  }

  result.plan = {
    compounds:        compoundPlans,
    totalMgPerWeek:   Math.round(reqMgPerWeek),
    autoMgPerWeek:    Math.round(autoMgPerWeek),
    cycleDays:        effectiveCycle,
    doseSource:       doseSource,
    isManual:         isManual,
    ftFrac:           ftFrac,
    totalCostPerCycle: totalCostPerCycle
  };

  return result;
}

// ── PK schedule + curve ───────────────────────────────────────────────────────

function _tcBuildSchedule(plan) {
  var cycleDays = plan.cycleDays;
  var nonHCG = plan.compounds.filter(function(c){ return c.compId !== 'hcg'; });
  if (nonHCG.length === 0) return [];

  function makeInj(cp, day, dose) {
    var bioav = cp.cd.bioavailability || 1;
    var hl    = cp.cd.halfLifeDays;
    return {
      day:          Math.round(day),
      dose:         Math.round(dose * bioav * 10) / 10,  // bioavailable dose drives PK curve
      compId:       cp.compId,
      halfLifeDays: hl,
      ka:           _tcKa(hl, cp.cd.tmaxDays),
      dot:          cp.cd.dot,
      name:         cp.cd.name,
      dosePerInj:   cp.dosePerInj                        // applied dose shown in schedule
    };
  }

  // Single compound — simple periodic
  if (nonHCG.length === 1) {
    var cp0 = nonHCG[0], s0 = [], d0 = 0;
    while (d0 < cycleDays) { s0.push(makeInj(cp0, d0, cp0.dosePerInj)); d0 += cp0.intervalDays; }
    return s0;
  }

  // ── Multi-compound: backbone + compensatory forward simulation ──────────────
  // Backbone = longest half-life; compensators sorted slowest-first (prefer coverage)
  var sorted      = nonHCG.slice().sort(function(a,b){ return b.cd.halfLifeDays - a.cd.halfLifeDays; });
  var backbone    = sorted[0];
  var compensators = sorted.slice(1);

  var backboneStart = Math.max(0, parseInt(_tcp.backboneStartDay) || 0);

  // Floor = 60% of backbone's single injection dose.
  // Compensators fire whenever the total plasma curve drops below this.
  var T_floor = backbone.dosePerInj * 0.60;

  // 1. Schedule backbone at its standard interval starting at backboneStart
  var sched = [];
  var d = backboneStart;
  while (d < cycleDays) { sched.push(makeInj(backbone, d, backbone.dosePerInj)); d += backbone.intervalDays; }

  // 2. Build backbone plasma curve
  var curve = new Float64Array(cycleDays + 1);
  function addToCurve(inj) {
    var ke = Math.LN2 / inj.halfLifeDays;
    var ka = inj.ka || _tcKa(inj.halfLifeDays);
    for (var t = inj.day; t <= cycleDays; t++)
      curve[t] += _tcPkConc(inj.dose, ka, ke, t - inj.day);
  }
  sched.forEach(addToCurve);

  // 3. Forward simulation — inject compensators on demand when curve < T_floor
  var lastInjDay = {};
  compensators.forEach(function(cp){ lastInjDay[cp.compId] = -9999; });

  for (var day = 0; day <= cycleDays; day++) {
    if (curve[day] >= T_floor) continue;
    // Below floor — try compensators slowest-first (maximises coverage per injection)
    for (var ci = 0; ci < compensators.length; ci++) {
      var cp = compensators[ci];
      if (day - lastInjDay[cp.compId] < cp.intervalDays) continue;
      var inj = makeInj(cp, day, cp.dosePerInj);
      sched.push(inj);
      addToCurve(inj);
      lastInjDay[cp.compId] = day;
      if (curve[day] >= T_floor) break;
    }
  }

  sched.sort(function(a,b){ return a.day - b.day || a.compId.localeCompare(b.compId); });
  return sched;
}

function _tcBuildCurve(sched, plan) {
  var n = plan.cycleDays + 1;
  var total = new Float64Array(n);
  for (var t = 0; t < n; t++) {
    var c = 0;
    for (var j = 0; j < sched.length; j++) {
      var inj = sched[j];
      if (inj.day <= t) {
        var ke = Math.LN2 / inj.halfLifeDays;
        var ka = inj.ka || _tcKa(inj.halfLifeDays);
        c += _tcPkConc(inj.dose, ka, ke, t - inj.day);
      }
    }
    total[t] = c;
  }
  return total;
}

function _tcComputeStats(total, sched, plan) {
  var n = plan.cycleDays + 1;

  // Full-cycle peak/trough
  var peak = 0, trough = Infinity;
  for (var t = 0; t < n; t++) {
    if (total[t] > peak)   peak   = total[t];
    if (total[t] < trough) trough = total[t];
  }
  if (trough === Infinity) trough = 0;

  // Use second half of cycle for "settled" band (avoids ramp-up distortion)
  var midDay = Math.floor(n / 2);
  var latePeak = 0, lateTrough = Infinity;
  for (var t2 = midDay; t2 < n; t2++) {
    if (total[t2] > latePeak)   latePeak   = total[t2];
    if (total[t2] < lateTrough) lateTrough = total[t2];
  }
  if (lateTrough === Infinity) lateTrough = trough;

  var ssTrough  = lateTrough;
  var ssPeak    = latePeak;
  var bandFloor = ssTrough * 0.85;
  var bandCeil  = ssPeak   * 1.15;

  var inBand = 0;
  for (var t3 = 0; t3 < n; t3++)
    if (total[t3] >= bandFloor && total[t3] <= bandCeil) inBand++;

  var firstInBand = null;
  for (var t4 = 7; t4 < n; t4++) {
    if (total[t4] >= ssTrough * 0.90 && firstInBand === null)
      firstInBand = Math.ceil(t4 / 7);
  }

  return {
    peak: peak, trough: trough,
    ssTrough: ssTrough, ssPeak: ssPeak,
    bandFloor: bandFloor, bandCeil: bandCeil,
    peakTroughRatio:  trough > 0 ? peak / trough : 0,
    inBandPct:        Math.round(inBand / n * 100),
    totalMg:          Math.round(sched.reduce(function(s, inj){ return s + inj.dose; }, 0)),
    firstInBandWeek:  firstInBand
  };
}

// ── Chart ─────────────────────────────────────────────────────────────────────

function _tcDrawChart(canvasId, total, stats, plan, sched, calFT, measuredFT) {
  var canvas = document.getElementById(canvasId);
  if (!canvas) return;
  var lineColor = (plan.compounds && plan.compounds.length > 0) ? plan.compounds[0].cd.dot : '#e8a020';
  var cycleDays = plan.cycleDays;
  var scale     = calFT || 1;
  // ALWAYS pmol/L. There is no other unit and there must never be one — see the
  // "NEVER SWITCH UNITS" rule in CLAUDE.md. A curve that silently became mg/day when it
  // could not calibrate was never a requested feature; it rendered a y-axis of 0-35 where
  // the user expected 217+ and read as a broken chart.
  var unitLabel = 'pmol/L';

  var dpr  = window.devicePixelRatio || 1;
  var cssW = canvas.offsetWidth || 300;
  var cssH = 150;
  canvas.width = cssW * dpr; canvas.height = cssH * dpr;
  canvas.style.width = cssW + 'px'; canvas.style.height = cssH + 'px';
  var ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  var PAD = {top:12, right:14, bottom:26, left:52};
  var cW = cssW - PAD.left - PAD.right, cH = cssH - PAD.top - PAD.bottom;
  var totalWeeks = Math.ceil(cycleDays / 7);

  var maxV = stats ? stats.bandCeil * scale * 1.1 : 0;
  for (var i = 0; i <= cycleDays; i++) if (total[i] * scale > maxV) maxV = total[i] * scale;
  if (measuredFT && calFT && measuredFT > maxV) maxV = measuredFT * 1.1;
  if (!maxV) { ctx.fillStyle = '#555'; ctx.font = '11px -apple-system,system-ui,sans-serif'; ctx.fillText('No data', 10, 40); return; }
  var vMax = maxV * 1.05;

  function xOf(t){ return PAD.left + (t / cycleDays) * cW; }
  function yOf(v){ return PAD.top  + cH - (v / vMax) * cH; }

  ctx.strokeStyle = '#2a2a2a'; ctx.lineWidth = 0.5;
  for (var w = 0; w <= totalWeeks; w++) {
    var gx = xOf(w * 7); if (gx > PAD.left + cW + 1) break;
    ctx.beginPath(); ctx.moveTo(gx, PAD.top); ctx.lineTo(gx, PAD.top + cH); ctx.stroke();
  }

  if (stats && stats.bandCeil > 0) {
    ctx.fillStyle = 'rgba(34,204,102,0.09)';
    ctx.fillRect(PAD.left, yOf(stats.bandCeil * scale), cW, yOf(stats.bandFloor * scale) - yOf(stats.bandCeil * scale));
    ctx.strokeStyle = 'rgba(34,204,102,0.4)'; ctx.lineWidth = 1; ctx.setLineDash([4,4]);
    ctx.beginPath(); ctx.moveTo(PAD.left, yOf(stats.ssTrough * scale)); ctx.lineTo(PAD.left+cW, yOf(stats.ssTrough * scale)); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(PAD.left, yOf(stats.ssPeak   * scale)); ctx.lineTo(PAD.left+cW, yOf(stats.ssPeak   * scale)); ctx.stroke();
    ctx.setLineDash([]);
  }

  // Measured free T reference line (dashed orange)
  if (measuredFT && calFT) {
    var refY = yOf(measuredFT);
    ctx.strokeStyle = '#e8a02099'; ctx.lineWidth = 1; ctx.setLineDash([3,3]);
    ctx.beginPath(); ctx.moveTo(PAD.left, refY); ctx.lineTo(PAD.left + cW, refY); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#e8a020bb'; ctx.font = '8px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'left';
    ctx.fillText(Math.round(measuredFT), PAD.left + 3, refY - 2);
  }

  ctx.fillStyle = '#555'; ctx.font = '9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'right';
  for (var ti = 0; ti <= 3; ti++) {
    var ty = PAD.top + (cH / 3) * ti;
    ctx.strokeStyle = '#2a2a2a'; ctx.lineWidth = 0.5;
    ctx.beginPath(); ctx.moveTo(PAD.left, ty); ctx.lineTo(PAD.left+cW, ty); ctx.stroke();
    var tv = vMax * (1 - ti / 3);
    ctx.fillText(calFT ? Math.round(tv) : (tv >= 100 ? Math.round(tv) : tv >= 10 ? tv.toFixed(1) : tv.toFixed(2)), PAD.left - 4, ty + 3);
  }
  ctx.save(); ctx.translate(10, PAD.top + cH/2); ctx.rotate(-Math.PI/2);
  ctx.textAlign = 'center'; ctx.fillStyle = '#444'; ctx.font = '8px -apple-system,system-ui,sans-serif';
  ctx.fillText(unitLabel, 0, 0); ctx.restore();

  var grad = ctx.createLinearGradient(0, PAD.top, 0, PAD.top + cH);
  grad.addColorStop(0, lineColor + '55'); grad.addColorStop(1, lineColor + '00');
  ctx.beginPath(); ctx.moveTo(xOf(0), PAD.top + cH);
  for (var t = 0; t <= cycleDays; t++) ctx.lineTo(xOf(t), yOf(total[t] * scale || 0));
  ctx.lineTo(xOf(cycleDays), PAD.top + cH);
  ctx.closePath(); ctx.fillStyle = grad; ctx.fill();

  ctx.beginPath(); ctx.moveTo(xOf(0), yOf(total[0] * scale || 0));
  for (var t3 = 1; t3 <= cycleDays; t3++) ctx.lineTo(xOf(t3), yOf(total[t3] * scale || 0));
  ctx.strokeStyle = lineColor; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();

  ctx.lineWidth = 1;
  (sched || []).forEach(function(inj) {
    var ix = xOf(inj.day);
    ctx.strokeStyle = (inj.dot || lineColor) + '99';
    ctx.beginPath(); ctx.moveTo(ix, PAD.top + cH); ctx.lineTo(ix, PAD.top + cH + 5); ctx.stroke();
  });

  ctx.fillStyle = '#555'; ctx.font = '9px -apple-system,system-ui,sans-serif'; ctx.textAlign = 'center';
  var labelEvery = totalWeeks <= 8 ? 1 : totalWeeks <= 16 ? 2 : 4;
  for (var w2 = 0; w2 <= totalWeeks; w2 += labelEvery) {
    var lx = xOf(w2 * 7); if (lx > PAD.left + cW + 8) break;
    ctx.fillText('W' + w2, lx, PAD.top + cH + 18);
  }
}

// ── Push log to schedule (writes dated injection entries directly to backend) ──

// Where T-Calc testosterone is written in the schedule. Unassigned → the global
// 'tcalc'; assigned to a stack → the 'tcalc:<stackId>' namespace. The namespace
// never collides with the stack's own injections, so the delete/re-post cycle
// below stays scoped to T-Calc testosterone only.
function _tcTargetCycleId(){
  var tid=_tcp&&_tcp.targetStackId;
  // The STACK's own cycle id — not a 'tcalc:<id>' namespace of its own. That
  // namespace existed so T-Calc's writes could not collide with the stack's, which
  // is precisely what produced two testosterone injections on the same day: same
  // compound, two cycle ids, both rendering. One container, one series.
  if(tid&&typeof _userStacks!=='undefined'&&_userStacks&&_userStacks.some(function(s){return s&&s.id===tid;}))return tid;
  // No stack, no cycle id. "No injections can exist outside of a stack object"
  // (Henrik 2026-08-06). The old global 'tcalc' bucket rendered unconditionally —
  // _tcalcEntryVisible returns true for it without checking any stack — so an
  // unassigned plan sat alongside a stack's own testosterone and the user got two
  // injections on the same day, with the single-source guard never firing because
  // its precondition is that the plan IS assigned. Returning '' means the sync
  // writes nothing until the user picks a stack.
  return '';
}
// Existing 'tcalc' entries are still RENDERED (see _tcalcEntryVisible) — refusing to
// write a new one must never make already-stored injections vanish.
function _tcHasTargetStack(){ return !!_tcTargetCycleId(); }
// Disable a stack's OWN TRT-config testosterone and delete the injections it
// generated (cycle_id '<stackId>', per testo compound, from today). Leaves the
// stack's peptides/enhanced injections untouched. Used when the user switches a
// stack's testosterone source to the T-Calc plan.
// ── T-CALC'S LAST THREE WRITE PATHS ARE GONE (Phase 8, 2026-08-20) ──────────
// _tcClearStackConfigTrt, _tcSetTargetStack and _tcSyncLogToBackend lived here:
// ~150 lines that bound a T-Calc plan to a protocol, cleared the protocol's own
// testosterone to make room for it, and rewrote every future dose from the planner's
// manual log.
//
// Phase 5 disabled them behind _TC_PLANNING_REMOVED and Phase 6 deleted the UI that
// reached them, which left three functions whose first statement was a return. Keeping
// a disabled write path beside a live one is its own hazard: it reads as supported, and
// _tcSetTargetStack still answered its caller with the "scheduling has moved" alert
// about a binding that can no longer be made.
//
// Nothing replaces them. A protocol schedules its own testosterone through
// _genInjBatches, and inj-writer.js is the only module that writes an injection. The one
// caller left, _reconcileStackTestoSource in index.html, is typeof-guarded and its
// precondition — a protocol that is the T-Calc target — can no longer be true.
//
// The reasoning is not lost: the three faults that destroyed a forward schedule on
// 2026-08-14 (an empty cycle_id deleting every injection in the account, no compound
// filter, no unlogged_only) are enforced by injClearFuture/injClearFutureMany in
// inj-writer.js, which is where they belong now that one module owns every delete.


// Assign (copy) the T-Calc testosterone to a stack — active OR inactive. Clears the
// previous home so it never duplicates, then re-syncs into the new one.





// ── Save to stack ─────────────────────────────────────────────────────────────
// "Using t-calc to create a new schedule needs a 'save to stack' user flow, where
// one chose an existing stack or create a new one (and choose if it is TRT or
// Enhanced, but only a tier 3 user will have the option of creating a new Enhanced
// stack, for tier 2 'enhanced' is greyed out)" — Henrik 2026-08-06.

// Fail-open on an unloaded tier, matching _cyclesAllowed: a flaky /user/features
// fetch must not lock an entitled user out of their own tier.
function _tcEnhancedAllowed(){
  if(typeof _featuresLoaded!=='undefined'&&!_featuresLoaded)return true;
  return (typeof _userTier!=='undefined'&&_userTier>=3);
}


// ── A DRAFT THAT IS NOT BOUND IS NOT SCHEDULED — SAY SO ──────────────────────
// _tcSyncLogToBackend() opens with `var _cid=_tcTargetCycleId(); if(!_cid)return;`.
// With no protocol bound it therefore writes NOTHING, silently: the add sheet closes
// as though it succeeded, the curve redraws (drafts are carried forward by
// _tcLoadLogFromStack), and injections.json never hears about any of it. Today reads
// the record, so it stays empty while the planner looks perfectly correct.
//
// Reported 2026-08-14: "no injections show up from today in Today view even if T-calc
// graph looks fine." The record settled it in one read — 7 draft doses (14–26 Aug) in
// tcalc_profiles.json and `targetStackId` absent from the profile entirely.
//
// The pre-existing "not saved to a protocol" text sits on the SIMPLE planner's card
// header only. In the manual planner — the one those 7 doses were added from — that
// header reads "off — advanced planner is on", so there was no indication anywhere.
//
function _tcBoundStack(){
  var tid=_tcp&&_tcp.targetStackId;
  if(!tid||typeof _userStacks==='undefined'||!_userStacks)return null;
  return _userStacks.find(function(s){return s&&s.id===tid;})||null;
}

// ── SAVE TO PROTOCOL — one dropdown, one button ──────────────────────────────
// Henrik, 2026-08-14: "this is a fucked up dialog. remove the create new protocol
// choices, only input is a drop down with existing protocols, active protocol
// prechosen, and a big colored Save button."
//
// The sheet used to put "New protocol → TRT / Enhanced" directly beneath the list
// of existing protocols. Those buttons create an EMPTY protocol and make it the
// only active one, and on 2026-08-14 one tap on Enhanced did exactly that: Today
// went blank, and the bind that followed deleted the account's whole forward
// schedule. A destructive option should not sit inside a dialog whose job is
// "file these doses somewhere".
//

// Keep the sheet up, with a spinner, until the write has landed AND every view has
// rebuilt — then close.
//
// Henrik, 2026-08-14: "the moment I hit Save the dialog disappears and the T-calc
// screen is shown, but the same warning that 7 injections isnt saved in any protocol
// is still visible for a few seconds before it clears."
//
// It closed first and awaited afterwards, so the user was returned to a T-Calc still
// rendering the pre-save state: the orange NOT SCHEDULED YET banner, for as long as
// the backend round-trip took. After the incident earlier today, a warning saying the
// doses are unsaved — displayed immediately after pressing Save — is the last thing
// this screen should show. The sheet is the natural place to hold that wait.
//





// ── T-CALC DEBUG DUMP (staging only) ─────────────────────────────────────────
// Henrik, 2026-08-27: "Should t-calc have a debug output window in stage? Then I
// can give you data instead of screenshots?"
//
// Yes, and every bug fixed today argues for it. Each was found by RECONSTRUCTING the
// stack from a screenshot and guessing at the inputs:
//   #1081  the solver was blind to the outgoing ester's still-scheduled doses. Only
//          knowable from a remark made weeks earlier, not from anything on screen.
//   #1083  the solved ramp was written in the ester's week numbering and read in the
//          protocol's. Needed cycle_start AND the compound's start_date together —
//          neither is displayed anywhere.
// The pairing that actually settles these is PREDICTED vs PLOTTED weekly means in one
// block. A screenshot can never show that; it is the first thing this prints.
//
// In staging and prod alike (Henrik, 2026-11-05: the only thing prod does not need is the Push to
// Prod card). Until then it was hidden outside staging.
//
// Read-only: no fetches, no writes, nothing cached. And nothing authentication-shaped
// goes in — no token, no session, no email. It is a description of the curve's inputs.
function _tcDebugDump(){
  var L=[], p=function(s){L.push(s==null?'':String(s));};
  var pad=function(s,n){s=String(s==null?'':s);while(s.length<n)s+=' ';return s;};
  var dnum=function(v,d){var n=parseDec(v);return isFinite(n)?(d==null?n:Math.round(n*Math.pow(10,d))/Math.pow(10,d)):v;};
  try{
    p('=== T-CALC DEBUG · v'+(typeof VERSION!=='undefined'?VERSION:'?')
      +' · '+new Date().toISOString().replace(/\.\d{3}Z$/,'Z')+' ===');

    // ── the protocol frame: cycle_start against each compound's own start_date ──
    var tid=(typeof _tcTargetCycleId==='function')?_tcTargetCycleId():'';
    var all=(typeof _userStacks!=='undefined'&&_userStacks)?_userStacks.slice():[];
    var stk=all.find(function(s){return s&&s.id===tid;})||null;
    // ⚠️ NEVER DROP THIS SECTION ON A FAILED LOOKUP.
    // The first run printed "PROTOCOL none selected" and then omitted cycle_start and
    // every dose_phases block — which is precisely the pairing that the ramp-offset bug
    // (#1083) turned on, and the one thing no other surface shows. If the target cannot
    // be resolved, dump every stack instead and mark which one T-Calc is pointing at.
    // An unresolved target is itself worth seeing.
    p('');
    var toDump=stk?[stk]:all;
    if(!toDump.length){ p('PROTOCOL  no stacks loaded (targetStackId '+(tid||'—')+')'); }
    if(!stk&&all.length) p('PROTOCOL  target unresolved (targetStackId '+(tid||'—')+') — dumping all '+all.length);
    toDump.forEach(function(stk){
      // ⚠️ EXACTLY ONE PROTOCOL IS ACTIVE AT A TIME, and only the active one generates
      // injections. A compound sitting on an inactive protocol schedules nothing and is
      // therefore invisible to both the curve and the solve — which reads, from the
      // outside, exactly like a compound that was silently dropped.
      var _ix=all.indexOf(stk);
      var _act=(typeof _isActiveStack==='function'&&_ix>=0)?_isActiveStack(_ix):null;
      p('PROTOCOL  '+(stk.name||'(unnamed)')+'  [id '+stk.id+']'
        +(_act===true?'   ACTIVE — generates':_act===false?'   inactive — schedules nothing':'')
        +(stk.id===tid?'   ← T-Calc target':''));
      p('  cycle_start '+(stk.cycle_start||'—')
        +'   end_date '+(stk.end_date||'—')
        +'   cycle_length '+(stk.cycle_length==null?'—':stk.cycle_length));
      var groups=[['trt',stk.trt],['enhanced',stk.enhanced]];
      groups.forEach(function(g){
        var tier=g[0], box=g[1];
        if(!box||!box.compounds||!box.compounds.length)return;   // an empty tier is noise
        p('  '+tier+(box.enabled===false?' (disabled)':''));
        (box.compounds||[]).forEach(function(c){
          if(!c)return;
          p('    '+pad(c.id,14)+' "'+(c.name||'')+'"'+(c.active===false?'  INACTIVE':''));
          p('      start_date '+(c.start_date||'—')+'   end_date '+(c.end_date||'—'));
          p('      cadence '+(c.cadence||'(inferred)')
            +'  freq '+(c.freqVal==null?'—':c.freqVal)+' '+(c.freqUnit||'')
            +'  days '+(c.days?JSON.stringify(c.days):'—')
            +'  dose '+(c.dose==null?'—':c.dose)+' '+(c.unit||''));
          // The ramp exactly as stored — `w` included, because the week ORIGIN is the
          // thing that was wrong and it is invisible from every other surface.
          if(c.dose_phases&&c.dose_phases.length){
            p('      dose_phases (w = weeks from cycle_start):');
            c.dose_phases.forEach(function(ph){
              p('        w'+pad(ph.w,4)+dnum(ph.d,1)+' '+(ph.u||'mg')
                +(ph.iv?'  iv'+ph.iv:'')
                +(ph.pattern&&ph.pattern.length?'  pat['+ph.pattern.map(function(x){return dnum(x,1);}).join(',')+']':''));
            });
          } else p('      dose_phases —');
        });
      });
    });

    // ── what is already committed ahead: the half the solver used to be blind to ──
    p('');
    p('SCHEDULED AHEAD  (future rows the curve reads)');
    var sched=(typeof _tcProtocolInjections==='function')?(_tcProtocolInjections()||[]):[];
    if(!sched.length) p('  none');
    else{
      // ⚠️ GROUPED BY PROTOCOL, NOT JUST BY COMPOUND.
      // There is an open bug in which testosterone doses survive a delete that should
      // reach them — the delete keys on (cycle_id, compound_id) and neither is visible
      // from the UI. Grouping only by compound hides exactly that: rows left behind by a
      // deleted protocol look identical to the live ones, and go on driving the curve.
      // Anyone deleting and recreating a protocol to test would be reading a curve half
      // built from the protocols they thought they had removed.
      var live={};
      all.forEach(function(sx){ if(sx&&sx.id)live[sx.id]=sx.name||sx.id; });
      var byC={};
      sched.forEach(function(e){
        var k=(e.compId||'?')+'\u0000'+(e.cycleId||'');
        (byC[k]=byC[k]||[]).push(e);
      });
      var orphans=0;
      Object.keys(byC).sort().forEach(function(k){
        var parts=k.split('\u0000'), cid=parts[1];
        var rows=byC[k].slice().sort(function(a,b){return a.date<b.date?-1:1;});
        var mgs=rows.map(function(r){return parseDec(r.doseMg)||0;});
        var tot=mgs.reduce(function(a,b){return a+b;},0);
        var lo=Math.min.apply(null,mgs), hi=Math.max.apply(null,mgs);
        var known=cid&&Object.prototype.hasOwnProperty.call(live,cid);
        if(!known)orphans++;
        p('  '+pad(parts[0],14)+pad(rows.length+' rows',11)
          +rows[0].date+' → '+rows[rows.length-1].date
          +'   '+(lo===hi?dnum(lo,1)+' mg':dnum(lo,1)+'–'+dnum(hi,1)+' mg')
          +'   total '+Math.round(tot)+' mg');
        p('                  from '+(cid||'(no cycle id)')
          +(known?'  ['+live[cid]+']':'  ⚠ NO SUCH PROTOCOL — orphaned rows still driving the curve'));
      });
      if(orphans)
        p('  ⚠ '+orphans+' group(s) belong to no existing protocol. Deleting a protocol is '
          +'known not to always remove its doses; these are still being injected into the model.');
    }
    // Rows the cache holds that the curve deliberately ignores. They no longer plot —
    // that is the deactivate fix — but a schedule sitting in the record for a protocol
    // that is switched off, or for one that was deleted, is still worth seeing.
    if(typeof _tcInjExcluded!=='undefined'&&_tcInjExcluded&&_tcInjExcluded.count){
      p('  not plotted ('+_tcInjExcluded.count+' rows, protocol not active):');
      Object.keys(_tcInjExcluded.cycles).sort().forEach(function(k){
        var live=all.some(function(sx){return sx&&sx.id===k;});
        p('    '+pad(k,26)+_tcInjExcluded.cycles[k]+' rows'
          +(live?'  [switched off]':'  ⚠ no such protocol — left behind by a delete'));
      });
    }

    // ── the logged past, and how stale it is ──
    p('');
    p('LOGGED HISTORY  (the tail the solve is built from)');
    var hist=(typeof _tcLoggedHistory==='function')?(_tcLoggedHistory()||[]):[];
    if(!hist.length) p('  none');
    else{
      var hs=hist.slice().sort(function(a,b){return a.date<b.date?-1:1;});
      var byH={};
      hs.forEach(function(e){var k=e.compId||'?';byH[k]=byH[k]||{n:0,mg:0};byH[k].n++;byH[k].mg+=parseDec(e.doseMg)||0;});
      p('  '+hs.length+' rows  '+hs[0].date+' → '+hs[hs.length-1].date);
      Object.keys(byH).sort().forEach(function(k){
        p('  '+pad(k,14)+byH[k].n+' doses, '+Math.round(byH[k].mg)+' mg total');
      });
      var lastMs=parseLocalDate(hs[hs.length-1].date);
      var ageD=lastMs?Math.round((NOW-lastMs)/86400000):null;
      p('  last logged '+hs[hs.length-1].date+(ageD==null?'':'  ('+ageD+' d ago)'));
    }
    // Doses scheduled in the PAST and never ticked. These are the gap between what the
    // model thinks was taken and what was: they under-model the tail, and the on-ramp
    // then over-doses to compensate.
    var untick=0, untickLast=[], untickGhost=0, untickGhostCyc={};
    if(typeof _injectionsCache!=='undefined'&&_injectionsCache){
      var tk=dateKey(NOW);
      var _actIds=(typeof _tcActiveCycleIds==='function')?_tcActiveCycleIds():null;
      Object.keys(_injectionsCache).forEach(function(dk){
        (_injectionsCache[dk]||[]).forEach(function(e){
          if(!e||e.logged||e.active===false)return;
          if((e.date||'')>=tk)return;
          if(typeof _tcIsTestoRow==='function'&&!_tcIsTestoRow(e.tier,e.compound_id))return;
          // A row whose protocol is switched off or no longer exists was never IN the
          // curve, so it cannot be under-modelling the tail — it is a ghost, and the
          // chart no longer reports it as missed (see _tcSkippedVisible). Counted
          // separately rather than dropped: making orphaned rows visible is the whole
          // job of this dump, and the split is what tells the two cases apart.
          var _gh=(!!_actIds&&!_actIds[e.cycle_id||''])
                ||(typeof _tcIsTcalcOwned==='function'&&_tcIsTcalcOwned(e.cycle_id));
          if(_gh){
            untickGhost++;
            var _gk=e.cycle_id||'(no cycle id)';
            untickGhostCyc[_gk]=(untickGhostCyc[_gk]||0)+1;
            return;
          }
          untick++; untickLast.push(e.date+' '+(e.compound_id||'')+' '+(e.dose||'')+(e.unit||''));
        });
      });
    }
    p('  unticked past scheduled: '+untick
      +(untick?'  ← under-models the tail':''));
    untickLast.sort().slice(-5).forEach(function(s){p('    '+s);});
    if(untickGhost){
      p('  ghost rows (inactive or deleted protocol): '+untickGhost
        +'  ← never in the curve, not reported as missed');
      Object.keys(untickGhostCyc).sort().forEach(function(k){
        var live=all.some(function(sx){return sx&&sx.id===k;});
        p('    '+pad(k,26)+untickGhostCyc[k]+' rows'
          +(live?'  [switched off]':'  ⚠ no such protocol — left behind by a delete'));
      });
    }

    // ── calibration: recomputed from the same call the chart makes ──
    p('');
    p('CALIBRATION');
    var bw=(typeof _tcBwEntries!=='undefined'&&_tcBwEntries)?_tcBwEntries:[];
    if(!bw.length) p('  no bloodwork — curve falls back to the population default');
    else bw.slice().sort(function(a,b){return (a.date||'')<(b.date||'')?-1:1;}).slice(-3).forEach(function(b){
      p('  draw '+(b.date||'?')+'  free_t '+(b.free_t||'—')+' '+(b.unit||'')
        +'  total_t '+(b.total_t||'—')+'  shbg '+(b.shbg||'—'));
    });
    var curveLog=(typeof _tcCurveLog==='function')?_tcCurveLog():[];
    var S=null;
    try{ S=(typeof _tcFreeTSeries==='function')
      ? _tcFreeTSeries(curveLog.slice().sort(function(a,b){return a.date<b.date?-1:1;}),{}) : null; }catch(e){}
    if(S){
      p('  calFT '+dnum(S.calFT,4)+'   logDays '+S.logDays+'   totalDays '+S.totalDays
        +'   unit '+(S.unitLabel||'?'));
      p('  curve built from '+curveLog.length+' rows (logged + scheduled, deduped)');
    } else p('  series unavailable');
    p('  profile: birthYear '+((_tcp&&_tcp.birthYear)||'—')
      +'  shbg '+((_tcp&&_tcp.shbg)||'—')
      +'  measuredFT '+((_tcp&&_tcp.measuredFT)||'—')
      +'  currentDoseMgWk '+((_tcp&&_tcp.currentDoseMgWk)||'—'));

    // ── PLOTTED vs PREDICTED — the comparison a screenshot cannot show ──
    p('');
    p('PLOTTED CURVE  (exactly what the chart drew)');
    if(typeof _tcSsPeakPmol!=='undefined'&&_tcSsPeakPmol)
      p('  exposure peak '+Math.round(_tcSsPeakPmol)+' pmol/L');
    var applied=null, appliedId=null;
    if(typeof _trtSolveState!=='undefined'&&_trtSolveState){
      Object.keys(_trtSolveState).forEach(function(k){
        var st=_trtSolveState[k];
        if(st&&(st._applied||st.result)){applied=st;appliedId=k;}
      });
    }
    // Weekly means from the incoming ester's start, so the two lists line up row for row.
    var startKey=null;
    if(appliedId){
      var ac=null;
      (stk?[stk]:all).forEach(function(sx){
        [sx.trt,sx.enhanced].forEach(function(b){
          if(b&&b.compounds)b.compounds.forEach(function(c){if(c&&c.id===appliedId)ac=c;});
        });
      });
      if(ac&&ac.start_date)startKey=ac.start_date;
    }
    // Without a start date the weekly rows would not line up with the predicted ones,
    // but the curve is still worth printing — anchor it at today and say so.
    var anchorKey=startKey||dateKey(NOW);
    // ⚠️ NOT FROM _tcDrawnFT. That array stops at the last PAST injection by
    // construction — it exists to persist free-T HISTORY. Reading the forward plan out
    // of it yielded exactly one week and defeated the whole point of this block, which
    // is to sit the plotted weeks next to the predicted ones. The series below is the
    // same expression the chart plots (total × calFT), over the full horizon.
    if(S&&S.total&&S.totalDays>0){
      var s0=parseLocalDate(anchorKey);
      var off=Math.round((s0-S.firstDate.getTime())/86400000);
      var wk=[];
      for(var w=0;w<16;w++){
        var sum=0,n=0;
        for(var d=off+w*7;d<off+(w+1)*7;d++){
          if(d<0||d>S.totalDays)continue;
          var v=S.total[d]*(S.calFT_arr?S.calFT_arr[d]:S.scale);
          if(isFinite(v)){sum+=v;n++;}
        }
        if(n)wk.push(Math.round(sum/n));
      }
      p('  weekly means from '+anchorKey+(startKey?'  (incoming ester start)':'  (today — no ester start_date found)')+':');
      p('    '+wk.join(' '));
    } else p('  series unavailable');

    p('');
    p('LAST SOLVE');
    // Fall back to the persisted record when nothing was solved in THIS session, so a
    // dump taken after reopening the app still carries the predicted weekly means.
    var _persist={};
    if(typeof _trtLastSolveRecords==='function'){try{_persist=_trtLastSolveRecords()||{};}catch(e){}}
    if(!applied){
      var _ks=Object.keys(_persist);
      if(!_ks.length) p('  none run this session, and none saved');
      else _ks.forEach(function(k){
        var r=_persist[k];
        p('  compound '+k+'  (saved '+(r.at||'?')+')'
          +'  target '+(r.target||'—')+' pmol/L  conc '+(r.conc||'default')
          +'  step '+(r.step||'—')+' ml  weeks '+(r.weeks||'—'));
        p('  winner "'+(r.label||'?')+'"'
          +'  worst '+Math.round((r.worst||0)*100)+'%'
          +(r.worstSettled==null?'':'  settled '+Math.round(r.worstSettled*100)+'%')
          +'  ripple '+Math.round((r.ripple||0)*100)+'%'
          +'  drift '+Math.round((r.drift||0)*100)+'%'
          +'  settleWeeks '+(r.settleWeeks==null?'—':r.settleWeeks));
        if(r.phases&&r.phases.length)
          p('  ramp  '+r.phases.map(function(x){return 'w'+x.w+'='+x.perWeek+'mg/wk';}).join('  '));
        if(r.weekly&&r.weekly.length){
          p('  predicted weekly means:');
          p('    '+r.weekly.join(' '));
        }
      });
    }
    else{
      var pick=applied._applied||(applied.result&&applied.result.best);
      // The field is blank when the default was taken, so print what the solve really
      // used — a dump that reports "conc —" for a solve done at 250 mg/ml is misleading
      // about the one number the syringe steps are derived from.
      var _effConc=parseDec(applied.conc)
        ||((typeof _trtDefaultConc==='function')?_trtDefaultConc(appliedId):null);
      p('  compound '+appliedId
        +'  target '+(applied.target||'—')+' pmol/L'
        +'  conc '+(_effConc||'—')+' mg/ml'+(applied.conc?'':' (default)')
        +'  step '+(applied.step||'—')+' ml'
        +'  weeks '+(applied.weeks||'—'));
      if(!pick) p('  no plan (refused or degenerate)');
      else{
        // ⚠️ SOLVED IS NOT APPLIED, AND THE DUMP MUST NOT BLUR THEM.
        // This printed a winner, its ramp and its predicted weekly means under a heading
        // that reads as "the plan" — whether or not Apply was ever pressed. A solve left
        // unapplied then looks identical to one that is live, while the compound quietly
        // carries something else entirely. That is what turned an unapplied solve into a
        // report of an insane regression: the numbers here were a proposal, the schedule
        // being plotted was a flat default, and nothing said so.
        var _isApplied=!!applied._applied;
        p('  status: '+(_isApplied
            ? 'APPLIED — written to the compound'
            : 'SOLVED but NOT APPLIED — this is a proposal; the compound below is what is actually scheduled'));
        // And check it rather than trust it: an applied plan whose ramp is not on the
        // compound means the write did not survive, which is a real fault worth shouting.
        var _acp=(ac&&ac.dose_phases)?ac.dose_phases:[];
        var _want=(pick.phases||[]).length;
        if(_isApplied&&_want&&!_acp.length)
          p('  ⚠ MISMATCH: applied, but the compound carries no dose_phases at all.');
        else if(_want&&_acp.length&&_acp.length!==_want)
          p('  ⚠ MISMATCH: '+_want+' solved phases vs '+_acp.length+' on the compound.');
        else if(!_isApplied&&!_acp.length)
          p('  the compound has no ramp — it is running its flat dose, not this plan.');
        p('  winner "'+((pick.cadence&&pick.cadence.label)||'?')+'"'
          +'  worst '+Math.round((pick.worst||0)*100)+'%'
          +'  ripple '+Math.round((pick.ripple||0)*100)+'%'
          +'  drift '+Math.round((pick.drift||0)*100)+'%'
          +'  settleWeeks '+(pick.settleWeeks==null?'—':pick.settleWeeks));
        if(pick.phases&&pick.phases.length)
          p('  ramp  '+pick.phases.map(function(x){return 'w'+x.w+'='+x.perWeek+'mg/wk';}).join('  '));
        // A solve horizon longer than the protocol's own length means the tail of the
        // ramp never generates: the last steps are simply dropped, and the level falls
        // short exactly where the ramp was supposed to be climbing.
        var _hostStk=null;
        (stk?[stk]:all).forEach(function(sx){
          [sx.trt,sx.enhanced].forEach(function(b){
            if(b&&b.compounds&&b.compounds.some(function(c){return c&&c.id===appliedId;}))_hostStk=sx;
          });
        });
        if(_hostStk&&_hostStk.cycle_length>0&&pick.phases&&pick.phases.length){
          var lastW=pick.phases[pick.phases.length-1].w||0;
          if(lastW>=_hostStk.cycle_length)
            p('  ⚠ ramp runs to w'+lastW+' but "'+(_hostStk.name||_hostStk.id)
              +'" is only '+_hostStk.cycle_length+' weeks — phases from w'
              +_hostStk.cycle_length+' never generate');
        }
        if(pick.weekly&&pick.weekly.length){
          p('  predicted weekly means:');
          p('    '+pick.weekly.map(function(x){return Math.round(x.mean);}).join(' '));
        }
      }
      if(applied.result&&applied.result.notes&&applied.result.notes.length)
        applied.result.notes.forEach(function(n){p('  note: '+n);});
    }
  }catch(e){
    p('');
    p('DUMP FAILED: '+(e&&e.message||e));
    if(e&&e.stack)p(String(e.stack).split('\n').slice(0,4).join('\n'));
  }
  return L.join('\n');
}
function _tcRunDebugDump(){
  var out=document.getElementById('tc-debug-out');
  if(out)out.textContent=_tcDebugDump();
}
// Selecting text inside a standalone iOS PWA is fiddly, so the copy is a button.
// Falls back to selecting the block when the clipboard API is unavailable.
function _tcCopyDebugDump(){
  var out=document.getElementById('tc-debug-out');
  var btn=document.getElementById('tc-debug-copy');
  if(!out)return;
  if(!out.textContent||out.textContent==='Tap Build.')out.textContent=_tcDebugDump();
  var done=function(ok){
    if(!btn)return;
    var t=btn.textContent; btn.textContent=ok?'✓ Copied':'Select it manually';
    setTimeout(function(){btn.textContent=t;},1800);
  };
  try{
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(out.textContent).then(function(){done(true);},function(){done(false);});
      return;
    }
  }catch(e){}
  try{
    var r=document.createRange(); r.selectNodeContents(out);
    var sel=window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    done(false);
  }catch(e2){ done(false); }
}

// ── Main build ────────────────────────────────────────────────────────────────

function buildTCalc() {
  _tcComputeGhStack();  // refresh SHBG stack (compounds + supplements like Boron)
  var el = document.getElementById('tcalc-body');
  if (!el) return;

  if (!_tcpSessionLoaded) {
    _tcpSessionLoaded = true;
    _tcLoadProfile();
  }

  // Read the schedule out of the stack every time this tab is built. The profile
  // supplies the plan's inputs; the stack supplies the injections. T-Calc showing
  // something different from what is stored is the failure this removes.
  // The past comes from the backend, not from _injectionsCache — that cache spans 14
  // days and the PK model needs every checked injection that is still contributing.
  if (_tcHistoryState === 'idle') _tcFetchHistory();
  _tcLoadLogFromStack();

  if (_tcBwEntries === null && !_tcBwLoading) {
    _tcBwLoading = true;
    _tcFetchBwEntries();
  }

  var iSty = 'background:var(--surface2);border:1px solid var(--border);border-radius:8px;padding:11px 13px;color:var(--text);font-size:16px;font-family:inherit;outline:none;width:100%;box-sizing:border-box';
  var lSty = 'font-size:11px;font-weight:700;letter-spacing:0.8px;color:var(--muted);text-transform:uppercase;margin-bottom:8px;display:block';

  var log      = _tcp.manualLog || [];
  var comps    = _tcManualComps();
  // The curve is driven by _tcCurveLog(), NOT by the manual log: with the simple planner
  // live the schedule is generated from the plan and manualLog is legitimately empty.
  // Gating the card on manualLog meant an active plan — "140 mg/week, 74 injections
  // projected, shown in the plasma curve above" — rendered "No injections logged yet" and
  // no canvas at all. The draw calls already used _tcCurveLog(); only this gate did not.
  // `log` below still means the manual log, which is what the advanced planner edits.
  var validLog = _tcCurveLog();
  var mftNum   = parseDec(_tcp.measuredFT) || 0;

  var html = '';

  // Above the curve, because it is about whether the curve means anything yet.
  // The unsaved-draft banner went with the planner (Phase 6): it existed to offer
  // "Save to protocol" for doses the planner had staged, and nothing stages one now.

  // ── 1. PLASMA CURVE (top — main feature) ─────────────────────────────────────
  var chartDot = (validLog.length > 0 && validLog[0].compId)
    ? (_tcCompInfo(validLog[0].compId).dot || '#e8a020') : '#e8a020';
  html += '<div class="card">';
  html += '<div class="card-header"><div class="card-title-wrap">';
  html += '<div class="card-dot" style="background:' + chartDot + '"></div>';
  html += '<div class="card-title">PLASMA CURVE</div></div>';
  html += '<span style="font-size:11px;color:var(--muted2)">' + (mftNum > 0 ? 'calibrated · pmol/L' : 'add bloodwork to calibrate') + '</span>';
  html += '</div>';
  // Say what the curve is standing on. A silent gap in the history reads as a low
  // number, not as missing data — which is exactly how six weeks of logged TRT went
  // unnoticed until the level looked wrong (2026-08-07).
  html += _tcHistoryNoteHtml();
  // Filled by _tcDrawManualChart once the curve has been plotted — it reads the
  // drawn pmol/L values rather than recomputing them, so it cannot disagree with
  // the chart above it. Empty until then, and empty when the curve is uncalibrated.
  html += '<div id="tc-exposure-note"></div>';
  // Say the curve is still loading rather than drawing a partial one. See
  // _tcInputsReady — each outstanding fetch calls buildTCalc when it lands, so this
  // resolves on its own within a second or two.
  if (!_tcInputsReady()) {
    html += '<div style="padding:8px 16px 18px;font-size:11px;color:var(--muted2)">'
         + 'Loading your injections and bloodwork\u2026 the curve is drawn once they are all in, '
         + 'so it cannot change under you.</div>';
  } else if (validLog.length > 0) {
    html += '<div style="padding:2px 16px 10px">';
    html += '<div style="display:flex;gap:4px;margin-bottom:8px">';
    TC_ZOOM_LEVELS.forEach(function(z) {
      var isA = _tcChartZoom === z;
      html += '<button id="tc-zoom-' + z + '" onclick="_tcSetChartZoom(\'' + z + '\')" style="flex:1;background:' + (isA ? 'rgba(102,136,204,0.25)' : 'none') + ';border:1px solid ' + (isA ? '#6688cc66' : 'var(--border)') + ';border-radius:6px;color:' + (isA ? '#6688cc' : 'var(--muted2)') + ';font-size:9px;font-weight:700;letter-spacing:0.8px;cursor:pointer;padding:5px 2px;font-family:inherit">' + z.toUpperCase() + '</button>';
    });
    html += '</div>';
    html += '<label style="display:flex;align-items:center;gap:5px;font-size:9px;font-weight:700;letter-spacing:0.6px;color:var(--muted2);cursor:pointer;margin-bottom:8px;user-select:none">' +
      '<input type="checkbox" ' + (_tcShowAvg() ? 'checked' : '') + ' onchange="_tcToggleAvgLine(this)" style="accent-color:#5ad1b0;width:13px;height:13px;cursor:pointer;margin:0"> ' +
      '<span style="color:#5ad1b0">■</span> STEADY-STATE AVERAGE' +
      '</label>';
    html += '<label style="display:flex;align-items:center;gap:5px;font-size:9px;font-weight:700;letter-spacing:0.6px;color:var(--muted2);cursor:pointer;margin-bottom:8px;user-select:none">' +
      '<input type="checkbox" ' + (_tcShowE2() ? 'checked' : '') + ' onchange="_tcToggleE2(this)" style="accent-color:#e879c9;width:13px;height:13px;cursor:pointer;margin:0"> ' +
      '<span style="color:#e879c9">■</span> SHOW ESTRADIOL (E2)' +
      '</label>';
    // ── ATTRIBUTION LEGEND ───────────────────────────────────────────────────
    // Only appears when more than one compound feeds the curve; with a single ester
    // there is nothing to attribute. Rows come from _tcAttrRows, the same helper the
    // chart splits by, so the legend cannot name a line the chart does not draw.
    var _attrRows = _tcAttrRows(validLog);
    if (_attrRows.length) {
      html += '<div style="display:flex;flex-wrap:wrap;gap:6px 12px;margin-bottom:8px">';
      _attrRows.forEach(function(r) {
        html += '<label style="display:flex;align-items:center;gap:5px;font-size:9px;font-weight:700;letter-spacing:0.6px;color:var(--muted2);cursor:pointer;user-select:none">' +
          '<input type="checkbox" ' + (_tcAttrVisible(r.id) ? 'checked' : '') +
          ' onchange="_tcToggleAttr(\'' + _esc(String(r.id).replace(/'/g, "\\'")) + '\', this)" style="accent-color:' + r.color + ';width:13px;height:13px;cursor:pointer;margin:0"> ' +
          '<span style="color:' + r.color + '">■</span> ' + _esc(String(r.label).toUpperCase()) +
          '</label>';
      });
      html += '</div>';
      // The caveat has to be on the chart, not in a doc: a component line is that
      // ester's share of the level you actually have, not what it would give alone.
      html += '<div style="font-size:9px;color:var(--muted2);opacity:0.7;line-height:1.5;margin:-4px 0 8px">' +
        'Each line is that compound\'s share of the total at that moment. They add up to the curve \u2014 ' +
        'they are not what one compound would give on its own.</div>';
    }
    html += '<canvas id="tc-main-chart" style="width:100%;display:block;"></canvas>';
    if (mftNum > 0) {
      html += '<button id="tc-hist-save" onclick="tcUpdateSavedHistory(\'tc-hist-save\')" style="width:100%;margin-top:10px;background:none;border:1px solid var(--border);border-radius:10px;color:var(--muted2);font-size:12px;font-weight:600;padding:9px;cursor:pointer">Update saved history</button>';
      html += '<div style="font-size:10px;color:var(--muted2);opacity:0.75;line-height:1.5;margin-top:5px;text-align:center">Saves this exact curve to T-History. It won\'t change on its own — refresh it here whenever you want.</div>';
    }
    html += '</div>';
  } else {
    html += '<div style="padding:28px 16px;text-align:center;color:var(--muted2);font-size:13px">';
    html += 'No injections logged yet.<br><span style="font-size:12px;opacity:0.6">Add injections below to plot your plasma curve.</span>';
    html += '</div>';
  }
  html += '</div>';

  // ── 2. THE PLANNER IS GONE (Phase 6) ─────────────────────────────────────────
  // Henrik, 2026-08-20: "If I only can add injections in the protocol builder why is
  // the injection scheduler still in t-calc?" — exactly right. Phase 5 disabled these
  // write paths but left the UI standing, so the buttons were still there and only
  // said "moved to Plan ▸ Compounds" once pressed. A control that cannot do its job is
  // worse than no control.
  //
  // Removed: the simple planner, the advanced-planner switch, the injection schedule
  // card (protocol picker, Push to schedule, + Add, and the series cards with their
  // Edit/× actions). What remains in T-Calc is what it is for — the curve, the exposure
  // it implies, bloodwork calibration and the stored history.
  //
  // Logging a dose already taken is NOT planning and stays: it is record entry, it is
  // how a mid-cycle user gets their history in, and §8 of the rewrite plan has not
  // settled where else it would live.
  html += '<div class="card">';
  html += '<div class="card-header"><div class="card-title-wrap">';
  html += '<div class="card-dot" style="background:#6688cc"></div>';
  html += '<div class="card-title">INJECTIONS</div></div></div>';
  html += '<div style="padding:14px 16px;display:flex;flex-direction:column;gap:10px">';
  html += '<div style="font-size:12px;color:var(--muted2);line-height:1.6">'
       +  'Scheduling lives in <b>Plan ▸ Compounds</b> — one place, so a compound cannot '
       +  'be scheduled twice. This tab draws what that schedule produces.</div>';
  html += '<div style="display:flex;gap:8px;flex-wrap:wrap">';
  html += '<button onclick="var b=document.getElementById(\'tab-btn-stacks\');if(b)b.click();" '
       +  'style="background:linear-gradient(135deg,#6688cc,#4466aa);border:none;border-radius:8px;color:#fff;font-size:12px;font-weight:600;padding:8px 14px;cursor:pointer;font-family:inherit">Open Plan ▸ Compounds</button>';
  // Record entry moved to Today's "+ Log a past injection" sheet on 2026-08-20
  // (Henrik: "Move Add away from T-calc"), which now also enters a whole run and can
  // tick it off as already taken. T-Calc keeps a route to it rather than a second
  // sheet of its own — one place a dose is entered, as with scheduling.
  html += '<button onclick="if(typeof openPastInjection===\'function\')openPastInjection(\'trt\');" '
       +  'style="background:none;border:1px solid var(--border);border-radius:8px;color:var(--muted2);font-size:12px;font-weight:600;padding:8px 14px;cursor:pointer;font-family:inherit">Log a dose already taken</button>';
  html += '</div></div></div>';

  // ── 4. BLOODWORK (collapsible list) ──────────────────────────────────────────
  var _latestBw = (_tcBwEntries && _tcBwEntries.length) ? _tcBwEntries[0] : null;
  var bwSummary = _latestBw
    ? (_latestBw.free_t != null
        ? 'Calibrated · ' + Math.round(_latestBw.free_t) + ' pmol/L Free T'
        : (_latestBw.total_t != null ? 'Total T ' + _latestBw.total_t + ' nmol/L' : _latestBw.date))
    : (_tcBwEntries === null ? 'Loading…' : 'No entries — tap to add');

  html += '<div class="card">';
  html += '<div class="card-header" onclick="_tcToggleBw()" style="cursor:pointer;user-select:none">';
  html += '<div class="card-title-wrap">';
  html += '<div class="card-dot" style="background:#cc8844"></div>';
  html += '<div class="card-title">BLOODWORK</div></div>';
  html += '<div style="display:flex;align-items:center;gap:8px">';
  if (!_tcBwOpen) {
    html += '<span style="font-size:11px;color:var(--muted2)">' + _esc(bwSummary) + '</span>';
  }
  html += '<span style="font-size:14px;color:var(--muted2);line-height:1">' + (_tcBwOpen ? '▲' : '▼') + '</span>';
  html += '</div></div>';

  if (_tcBwOpen) {
    html += '<div style="padding:14px 16px;display:flex;flex-direction:column;gap:12px">';

    // Age display
    if (_tcp.birthYear) {
      var _bwAge = new Date().getFullYear() - parseInt(_tcp.birthYear);
      html += '<div style="background:var(--surface2);border-radius:8px;padding:10px 14px;display:flex;justify-content:space-between;align-items:center">';
      html += '<span style="font-size:12px;color:var(--muted)">Age (from profile)</span>';
      html += '<span style="font-size:15px;font-weight:700;color:var(--text)">' + _bwAge + ' yrs</span>';
      html += '</div>';
    } else if (_tcAgeMissing) {
      html += '<div style="background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.4);border-radius:8px;padding:10px 14px;font-size:12px;color:#f59e0b;">⚠ Age not set — go to Profile → Age to enable age-stratified reference ranges.</div>';
    }

    // Bloodwork entry lives in the Labs tab now — this panel is read-only context
    // for the free-T model. Route add/edit/delete to the single front door.
    html += '<div style="display:flex;justify-content:flex-end">';
    html += '<button onclick="event.stopPropagation();switchTab(\'labs\',document.getElementById(\'tab-btn-labs\'))" style="background:var(--surface2);border:1px solid var(--border);border-radius:8px;color:var(--text);font-size:11px;font-weight:800;letter-spacing:0.8px;cursor:pointer;padding:7px 14px;font-family:inherit">MANAGE IN LABS →</button>';
    html += '</div>';

    // Entry list
    if (_tcBwEntries === null) {
      html += '<div style="text-align:center;padding:16px 0;color:var(--muted2);font-size:13px">Loading…</div>';
    } else if (_tcBwEntries.length === 0) {
      html += '<div style="text-align:center;padding:16px 0;color:var(--muted2);font-size:13px">No blood test entries yet.<br><span style="font-size:12px;opacity:0.6">Add your first result in the Labs tab.</span></div>';
    } else {
      var _fmtBwDate = function(iso) {
        if (!iso) return '';
        var p = iso.split('-');
        var M = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
        return parseInt(p[2],10) + ' ' + M[parseInt(p[1],10)-1] + ' ' + p[0];
      };
      _tcBwEntries.forEach(function(entry, idx) {
        var isLatest = idx === 0;
        var parts = [];
        if (entry.total_t    != null) parts.push('Total T ' + entry.total_t + ' nmol/L');
        if (entry.shbg       != null) parts.push('SHBG ' + entry.shbg + ' nmol/L');
        if (entry.free_t     != null) parts.push('Free T ' + entry.free_t + ' pmol/L');
        if (entry.dose_at_bw != null) parts.push(entry.dose_at_bw + ' mg/wk');
        if (entry.extra && entry.extra.length) parts.push('+' + entry.extra.length + ' more');
        html += '<div style="background:var(--surface2);border:1px solid ' + (isLatest ? '#cc884455' : 'var(--border)') + ';border-radius:10px;padding:12px 14px;display:flex;justify-content:space-between;align-items:flex-start;gap:10px">';
        html += '<div style="min-width:0;flex:1">';
        html += '<div style="display:flex;align-items:center;gap:8px;margin-bottom:' + (parts.length ? '4' : '0') + 'px">';
        html += '<span style="font-size:14px;font-weight:700;color:var(--text)">' + _esc(_fmtBwDate(entry.date)) + '</span>';
        if (isLatest) html += '<span style="font-size:9px;font-weight:800;letter-spacing:0.8px;background:#cc884433;color:#cc8844;border-radius:4px;padding:2px 6px">LATEST</span>';
        html += '</div>';
        if (parts.length) html += '<div style="font-size:12px;color:var(--muted2);line-height:1.6">' + _esc(parts.join(' · ')) + '</div>';
        html += '</div>';
        html += '</div>';
      });
    }

    // Target free T — user preference, stays editable
    html += '<div style="border-top:1px solid var(--border);padding-top:12px">';
    html += '<div><label style="' + lSty + '">Target free T (pmol/L)</label>';
    html += '<input type="number" inputmode="numeric" min="0" max="10000" step="10" value="' + _esc(_tcp.targetFT) + '" placeholder="225–675 optimal · 600–1000 high-normal TRT" oninput="_tcp.targetFT=this.value;_tcSaveProfile()" onchange="buildTCalc()" style="' + iSty + '"></div>';
    html += '</div>';

    // Calculated outputs from latest entry
    var _bwTgt = parseDec(_tcp.targetFT) || 0;
    if (_latestBw) {
      var _bwTT   = parseDec(_latestBw.total_t)   || 0;
      var _bwSHBG = parseDec(_latestBw.shbg)       || 0;
      var _bwMFT  = parseDec(_latestBw.free_t)     || 0;
      // Same rule as the profile sync: the record answers this, not a typed number.
      var _bwRate = (typeof _tcRateAtDate === 'function') ? _tcRateAtDate(_latestBw.date) : null;
      var _bwDose = (_bwRate && _bwRate.mgPerDay > 0) ? _bwRate.mgPerWeek
                                                      : (parseDec(_latestBw.dose_at_bw) || 0);
      var _bwVerm = (_bwTT > 0 && _bwSHBG > 0) ? _tcVermeulenFT(_bwTT, _bwSHBG) : null;
      var _bwFrac = _bwMFT > 0 && _bwTT > 0 ? _bwMFT / (_bwTT * 1000)
                  : (_bwVerm !== null && _bwTT > 0 ? _bwVerm / (_bwTT * 1000) : null);
      var _bwTgtTT = (_bwTgt > 0 && _bwFrac > 0) ? (_bwTgt / _bwFrac / 1000) : null;
      var _bwMgNm  = (_bwDose > 0 && _bwTT > 0) ? (_bwTT / _bwDose) : null;
      if (_bwVerm !== null || _bwTgtTT !== null) {
        html += '<div style="background:var(--surface2);border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:8px">';
        if (_bwVerm !== null) {
          html += '<div style="display:flex;justify-content:space-between;align-items:baseline">';
          html += '<span style="font-size:13px;color:var(--muted)">Vermeulen est. free T</span>';
          html += '<span style="font-size:15px;font-weight:700;color:var(--text)">' + Math.round(_bwVerm) + ' pmol/L</span></div>';
        }
        if (_bwFrac !== null) {
          html += '<div style="display:flex;justify-content:space-between;align-items:baseline">';
          html += '<span style="font-size:13px;color:var(--muted)">Free T fraction</span>';
          html += '<span style="font-size:15px;font-weight:700;color:var(--text)">' + (_bwFrac * 100).toFixed(2) + '%</span></div>';
        }
        if (_bwTgtTT !== null) {
          html += '<div style="display:flex;justify-content:space-between;align-items:baseline">';
          html += '<span style="font-size:13px;color:var(--muted)">Total T needed</span>';
          html += '<span style="font-size:15px;font-weight:700;color:var(--accent)">' + _bwTgtTT.toFixed(1) + ' nmol/L</span></div>';
        }
        if (_bwMgNm !== null && _bwTgtTT !== null) {
          html += '<div style="display:flex;justify-content:space-between;align-items:baseline">';
          html += '<span style="font-size:13px;color:var(--muted)">Weekly dose needed</span>';
          html += '<span style="font-size:15px;font-weight:700;color:var(--accent)">' + Math.round(_bwTgtTT / _bwMgNm) + ' mg/wk</span></div>';
        }
        html += '</div>';
      }
    } else if (_tcBwEntries && _tcBwEntries.length === 0) {
      html += '<div style="font-size:13px;color:var(--muted2);line-height:1.5">Add blood test entries to calibrate the plasma curve and enable dose calculations.<br>Optimal male free T: 225–675 pmol/L · High-normal TRT: 600–1000 pmol/L</div>';
    }

    html += '</div>'; // close padding
  }
  html += '</div>'; // close card

  // ── Estradiol (E2) prediction ────────────────────────
  // Hidden by default; the "SHOW ESTRADIOL (E2)" checkbox in the chart controls toggles
  // this wrapper in place so the view never shifts.
  html += '<div id="tc-e2-card-wrap" style="' + (_tcShowE2() ? '' : 'display:none') + '">' + _tcE2CardHtml() + '</div>';

  // ── Debug dump ──────────────────────────────────────────────────────────────
  {
    html += '<div style="background:var(--surface);border:1px solid var(--border);border-radius:12px;overflow:hidden;margin-top:12px">'
      + '<div style="padding:14px 16px 0"><div style="font-size:10px;font-weight:700;letter-spacing:1.8px;color:#666">DEBUG DUMP</div></div>'
      + '<div style="padding:10px 16px 14px">'
      + '<div style="font-size:12px;color:var(--muted2);margin-bottom:10px;line-height:1.5">'
      + 'The curve\u2019s inputs as text: the protocol frame, what is scheduled ahead, the '
      + 'logged tail, the calibration, and the last solve \u2014 with its predicted weekly '
      + 'means next to the ones actually plotted. Read-only, and it carries nothing to do '
      + 'with your login.</div>'
      + '<div style="display:flex;gap:8px;margin-bottom:10px">'
      + '<button onclick="_tcRunDebugDump()" style="background:var(--accent);color:#000;border:none;border-radius:8px;padding:8px 18px;font-size:13px;font-weight:600;cursor:pointer;font-family:var(--font-ui);">Build</button>'
      + '<button id="tc-debug-copy" onclick="_tcCopyDebugDump()" style="background:var(--surface2);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:8px 18px;font-size:13px;font-weight:600;cursor:pointer;font-family:var(--font-ui);">Copy</button>'
      + '</div>'
      + '<pre id="tc-debug-out" style="white-space:pre;overflow-x:auto;user-select:text;-webkit-user-select:text;background:#0a0a0a;border:1px solid #2a2a2a;border-radius:8px;padding:10px;font-size:10px;line-height:1.45;color:#ccc;max-height:420px;margin:0">Tap Build.</pre>'
      + '</div></div>';
  }

  el.innerHTML = html;

  if (validLog.length > 0) {
    requestAnimationFrame(function() { _tcDrawManualChart('tc-main-chart', validLog, _tcChartZoom); _tcAttachPanListeners(document.getElementById('tc-main-chart')); });
  }
}
