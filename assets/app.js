/*
 * The site. Fetches config.json and data/*.json with relative URLs, builds the
 * model in the browser and renders the views. Nothing about any organisation,
 * appeal, country or amount is written in this file: it all comes from those
 * files. Every string that comes from them is escaped before it reaches the page.
 */
import * as core from './core.js';
import { buildModel, DataError, agg, cAgg, countrySeries, tuples, mEntry, mDim, dimOn, ancestors, descendants, sum, median, parseDate, isoDate, FILTER_KEYS as FK, AMOUNT_STATUSES as SK, STAGES, EVENTS, witnessState, NO_DONOR, UNPLEDGED, UNALLOCATED } from './model.js';

window.__appStarted = true;
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FILES = { config: 'config.json', meta: 'data/meta.json', plan: 'data/plan.json', entries: 'data/entries.json', roots: 'data/roots.json', attestations: 'data/attestations.json', flags: 'data/flags.json', outcomes: 'data/outcomes.json' };

let M, CFG, V, ORG = 'the publisher', F = {};
const lab = (kind, key) => key == null ? 'Not specified' : M.label(kind, key);
const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
const lc = s => String(s).toLocaleLowerCase();
const plural = (n, one, many) => n === 1 ? one : (many || one + 's');
function safeUrl(u) { if (typeof u !== 'string' || !u) return null; const s = u.trim(); return /^(https?:|mailto:)/i.test(s) || !/^[a-z][a-z0-9+.-]*:/i.test(s) ? s : null; }
function tpl(s, vars) { return String(s || '').replace(/\{(\w+)\}/g, (m, k) => k in vars ? vars[k] : m); }

/* ================= formatting (locale and currency come from config) ================= */
let money, moneyFull, moneyLong, moneyUnit, moneyExact, num, ppl, pplLong, monthName, UNIT1, MINOR, MU = 1;
function setupFormat() {
  const loc = (() => { try { return Intl.NumberFormat.supportedLocalesOf([CFG.number_locale || CFG.locale || 'en'])[0] || 'en'; } catch (err) { return 'en'; } })();
  const dloc = (() => { try { return Intl.DateTimeFormat.supportedLocalesOf([CFG.locale || 'en'])[0] || 'en'; } catch (err) { return 'en'; } })();
  const cur = CFG.currency && /^[A-Z]{3}$/.test(CFG.currency.code || '') ? CFG.currency.code : null;
  /* every amount in the data is a whole number of minor units; MU minor units make one unit of the currency */
  const exp = M.cur.exp; MU = M.cur.unit;
  const mk = o => { try { return new Intl.NumberFormat(loc, cur ? Object.assign({ style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol' }, o) : o); } catch (err) { return new Intl.NumberFormat(loc, o); } };
  const compact = [0, 1, 2].map(d => mk({ notation: 'compact', minimumFractionDigits: d, maximumFractionDigits: d }));
  const full = mk({ maximumFractionDigits: 0 }), unit = mk({ minimumFractionDigits: 2, maximumFractionDigits: 2 }), exact = mk({ minimumFractionDigits: exp, maximumFractionDigits: exp });
  const long = (() => { try { return new Intl.NumberFormat(loc, Object.assign({ notation: 'compact', maximumFractionDigits: 1 }, cur ? { style: 'currency', currency: cur } : {})); } catch (err) { return compact[1]; } })();
  /* the long form takes the currency symbol from the page locale, so it stays unambiguous (for example a prefixed dollar sign) */
  const sym = (() => { try { return new Intl.NumberFormat(dloc, { style: 'currency', currency: cur }).formatToParts(1).filter(p => p.type === 'currency')[0].value; } catch (err) { return null; } })();
  const plain = new Intl.NumberFormat(loc, { maximumFractionDigits: 0 }), pc = [0, 1].map(d => new Intl.NumberFormat(loc, { notation: 'compact', minimumFractionDigits: d, maximumFractionDigits: d }));
  const plong = new Intl.NumberFormat(loc, { notation: 'compact', compactDisplay: 'long', maximumFractionDigits: 1 });
  money = v => { if (v == null || isNaN(v)) return 'n/a'; v = v / MU; const a = Math.abs(v); return a < 1000 ? full.format(Math.round(v)) : compact[a >= 1e9 ? 2 : a >= 1e6 ? 1 : 0].format(v); };
  moneyFull = v => full.format(v / MU); moneyExact = v => exact.format(v / MU); moneyLong = v => { v = v / MU; return sym && long.formatToParts ? long.formatToParts(v).map(p => p.type === 'currency' ? sym : p.value).join('') : long.format(v); }; moneyUnit = v => unit.format(v / MU);
  num = n => plain.format(Math.round(n));
  ppl = n => n >= 1e6 ? pc[1].format(n) : n >= 1e3 ? pc[0].format(n) : plain.format(Math.round(n));
  pplLong = n => plong.format(n);
  const mf = new Intl.DateTimeFormat(dloc, { month: 'short', timeZone: 'UTC' }), mfy = new Intl.DateTimeFormat(dloc, { month: 'short', year: '2-digit', timeZone: 'UTC' });
  monthName = (ms, withYear) => (withYear ? mfy : mf).format(new Date(ms));
  UNIT1 = full.format(1);
  const mu = CFG.currency && CFG.currency.minor_unit;
  MINOR = mu && MU > 1 ? { name: mu.name, symbol: mu.symbol, per_major: MU } : null;
}
function pct(a, b) { return b ? (100 * a / b).toFixed(1) + '%' : 'n/a'; }
/* a share of one currency unit: minor units when config names them, a percentage otherwise */
function share(v, D, longForm) { if (!D) return 'n/a'; return MINOR ? (MINOR.per_major * v / D).toFixed(1) + (longForm ? ' ' + esc(MINOR.name || '') : esc(MINOR.symbol || '')) : (100 * v / D).toFixed(1) + '%'; }
const day = ms => ms == null ? '' : isoDate(ms);
const daysBetween = (a, b) => Math.round((b - a) / 864e5);
const monthLabels = () => M.monthStarts.map(ms => monthName(ms, M.monthStarts.length > 12));
const cname = code => M.CB[code] ? M.CB[code].name : '';
const donorLabel = k => k === NO_DONOR ? 'Not attributed to a donor' : k === UNPLEDGED ? 'Not yet pledged' : (k == null ? 'Not specified' : k);
const lineLabel = k => k === UNALLOCATED ? 'Received, not yet allocated' : lab('line', k);

/* ================= drawing helpers ================= */
const TONES = ['accent', 'slate', 'amber', 'red', 'ink3'];
function setupDefs() {
  let h = '';
  TONES.forEach(c => {
    const v = 'var(--' + c + ')';
    h += '<pattern id="p-hatch-' + c + '" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="1.5" y1="0" x2="1.5" y2="6" data-style="stroke:' + v + ';stroke-width:2.2"/></pattern>';
    h += '<pattern id="p-dots-' + c + '" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2.5" cy="2.5" r="1.3" data-style="fill:' + v + '"/></pattern>';
    h += '<pattern id="p-cross-' + c + '" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0L6 6M6 0L0 6" data-style="stroke:' + v + ';stroke-width:1.3;fill:none"/></pattern>';
  });
  $('defs').innerHTML = h;
}
const tone = t => TONES.indexOf(t) >= 0 ? t : 'slate';
function swStyle(fill, t) {
  t = tone(t);
  const v = 'var(--' + t + ')';
  if (fill === 'outline') return 'fill:var(--surface);stroke:' + v + ';stroke-width:1;stroke-dasharray:3 2';
  if (fill === 'hatch' || fill === 'dots' || fill === 'cross') return 'fill:url(#p-' + fill + '-' + t + ');stroke:' + v + ';stroke-width:1';
  if (fill === 'ink') return 'fill:var(--ink);stroke:var(--ink);stroke-width:1';
  return 'fill:' + v + ';stroke:' + v + ';stroke-width:1';
}
const statusSw = k => { const s = V.status.get(k) || {}; return swStyle(s.fill || 'solid', s.tone); };
const swIconStyle = style => '<svg class="ic" viewBox="0 0 14 14" aria-hidden="true"><rect x="1" y="1" width="12" height="12" data-style="' + style + '"/></svg>';
const swIcon = k => swIconStyle(statusSw(k));
function glyph(name, t) {
  const c = 'var(--' + tone(t) + ')', s = 'var(--surface)';
  switch (name) {
    case 'dashed-ring': return '<circle cx="7" cy="7" r="5" data-style="fill:none;stroke:' + c + ';stroke-width:1.6;stroke-dasharray:2.4 1.8"/>';
    case 'half': return '<circle cx="7" cy="7" r="5" data-style="fill:none;stroke:' + c + ';stroke-width:1.6"/><path d="M7 2a5 5 0 0 1 0 10z" data-style="fill:' + c + '"/>';
    case 'check': return '<circle cx="7" cy="7" r="6" data-style="fill:' + c + '"/><path d="M4 7.3l2.1 2.1L10 5.2" data-style="fill:none;stroke:' + s + ';stroke-width:1.7"/>';
    case 'warning': return '<path d="M7 1l6.2 11.5H.8z" data-style="fill:' + c + '"/><path d="M7 5v3.6M7 10.2v.9" data-style="stroke:' + s + ';stroke-width:1.6;fill:none"/>';
    case 'cross-box': return '<rect x="1.5" y="1.5" width="11" height="11" data-style="fill:' + c + '"/><path d="M4.4 4.4l5.2 5.2M9.6 4.4L4.4 9.6" data-style="stroke:' + s + ';stroke-width:1.6;fill:none"/>';
    case 'ring': return '<circle cx="7" cy="7" r="5" data-style="fill:none;stroke:' + c + ';stroke-width:1.6"/>';
    case 'ring-dot': return '<circle cx="7" cy="7" r="5" data-style="fill:none;stroke:' + c + ';stroke-width:1.6"/><circle cx="7" cy="7" r="2.3" data-style="fill:' + c + '"/>';
    case 'square': return '<rect x="2.3" y="2.3" width="9.4" height="9.4" data-style="fill:none;stroke:' + c + ';stroke-width:1.6"/>';
    case 'square-dot': return '<rect x="2.3" y="2.3" width="9.4" height="9.4" data-style="fill:none;stroke:' + c + ';stroke-width:1.6"/><rect x="5" y="5" width="4" height="4" data-style="fill:' + c + '"/>';
    default: return '<circle cx="7" cy="7" r="5.5" data-style="fill:' + c + '"/>';
  }
}
const gIcon = (name, t) => '<svg viewBox="0 0 14 14" aria-hidden="true">' + glyph(name, t) + '</svg>';
function sIcon(k) { const s = V.status.get(k) || {}; return gIcon(s.glyph, s.tone); }
function st(k) { return '<span class="st">' + sIcon(k) + esc(lab('status', k)) + '</span>'; }
const OKI = () => gIcon('check', 'accent'), BADI = () => gIcon('warning', 'amber');
const XI = '<svg class="ic" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" data-style="stroke:currentColor;stroke-width:1.6;fill:none"/></svg>';
const LOCK = '<svg class="ic" viewBox="0 0 14 14" aria-hidden="true"><rect x="2.5" y="6" width="9" height="6.5" data-style="fill:currentColor"/><path d="M4.5 6V4.2a2.5 2.5 0 0 1 5 0V6" data-style="fill:none;stroke:currentColor;stroke-width:1.5"/></svg>';
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 4200); }
function hbar(v, max, cls, mark) { const w = max > 0 ? Math.max(0, Math.min(100, 100 * v / max)) : 0; return '<span class="hbar"><i class="' + (cls || '') + '" data-style="width:' + w.toFixed(1) + '%"></i>' + (mark != null && max > 0 ? '<b data-style="left:' + Math.min(100, 100 * mark / max).toFixed(1) + '%"></b>' : '') + '</span>'; }
function colChart(vals, labs, fmt, label, col) {
  const W = Math.max(340, vals.length * 46), H = 150, mx = Math.max.apply(null, vals.concat([1e-9])), bw = (W - 20) / Math.max(1, vals.length); let o = '';
  vals.forEach((v, i) => { const h = (H - 50) * v / mx, x = 10 + i * bw; o += '<rect x="' + (x + 7).toFixed(1) + '" y="' + (H - 26 - h).toFixed(1) + '" width="' + (bw - 14).toFixed(1) + '" height="' + Math.max(.6, h).toFixed(1) + '" data-style="fill:var(--' + (col || 'slate') + ')"/><text class="ax" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 9) + '" text-anchor="middle">' + esc(labs[i]) + '</text><text class="ax" x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 31 - h).toFixed(1) + '" text-anchor="middle">' + esc(fmt(v)) + '</text>'; });
  return '<div class="chart"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(label + ': ' + vals.map((v, i) => labs[i] + ' ' + fmt(v)).join(', ')) + '">' + o + '</svg></div>';
}
function tri(plan, paid, del, max) { const w = v => (max ? Math.max(0, Math.min(100, 100 * v / max)) : 0).toFixed(1); return '<svg viewBox="0 0 100 20" preserveAspectRatio="none" data-style="display:block;width:100%;height:26px" aria-hidden="true">' + (plan == null ? '' : '<rect x="0" y="1" width="' + w(plan) + '" height="5" data-style="' + statusSw('planned') + ';stroke-width:.6"/>') + '<rect x="0" y="8" width="' + w(paid) + '" height="5" data-style="fill:var(--slate)"/>' + (del == null ? '' : '<rect x="0" y="15" width="' + w(del) + '" height="5" data-style="fill:var(--ink)"/>') + '</svg>'; }
const table = (cls, head, rows) => '<div class="tblwrap"><table class="tbl' + (cls ? ' ' + cls : '') + '"><thead><tr>' + head.map(h => '<th' + (h[1] ? ' class="r"' : '') + '>' + h[0] + '</th>').join('') + '</tr></thead><tbody>' + rows + '</tbody></table></div>';
const td = (l, html, cls) => '<td data-l="' + esc(l) + '"' + (cls ? ' class="' + cls + '"' : '') + '>' + html + '</td>';
const emptyP = msg => '<p class="dim small">' + msg + '</p>';

/* ================= routing and chrome ================= */
const NAV = [['headline', 'Headline'], ['flow', 'Money flow'], ['ledger', 'Ledger'], ['country', 'Countries'], ['overhead', 'Overhead'], ['integrity', 'Integrity and audit'], ['flags', 'Flags and disputes'], ['data', 'Open data']];
const FN = { donor: 'Donor', line: 'Budget line', region: 'Region', country: 'Country', modality: 'Modality', status: 'Status', stage: 'Stage', q: 'Search', under: 'Trace' };
let ROUTE = { view: '', arg: null }, LASTKEY = '';
function parseHash() {
  const h = location.hash.replace(/^#\/?/, ''), i = h.indexOf('?'), p = (i < 0 ? h : h.slice(0, i)).split('/').filter(Boolean), f = {};
  if (i >= 0) h.slice(i + 1).split('&').forEach(kv => { const j = kv.indexOf('='); if (j < 0) return; const k = kv.slice(0, j); let v = kv.slice(j + 1); try { v = decodeURIComponent(v); } catch (err) { /* keep raw */ } if (FK.indexOf(k) >= 0 && v) f[k] = v; });
  let arg = p[1] || null; try { if (arg) arg = decodeURIComponent(arg); } catch (err) { /* keep raw */ }
  return { view: p[0] || 'headline', arg: arg, F: f };
}
function qs(f) { const s = FK.filter(k => f[k]).map(k => k + '=' + encodeURIComponent(f[k])).join('&'); return s ? '?' + s : ''; }
function href(view, arg, f) { return esc('#/' + view + (arg ? '/' + encodeURIComponent(arg) : '') + qs(f || F)); }
function rawHref(view, arg, f) { return '#/' + view + (arg ? '/' + encodeURIComponent(arg) : '') + qs(f || F); }
function go(view, arg, f) { const h = rawHref(view, arg, f); if (location.hash === h) render(); else location.hash = h; }
function setF(pairs, soft) {
  const f = Object.assign({}, F); Object.keys(pairs).forEach(k => { if (pairs[k]) f[k] = pairs[k]; else delete f[k]; });
  if (f.country && M.CB[f.country] && f.region && M.CB[f.country].region !== f.region) delete f.country;
  if (soft) { F = f; try { history.replaceState(null, '', rawHref(ROUTE.view, ROUTE.arg, F)); } catch (err) { /* ignore */ } renderChrome(); return; }
  go(ROUTE.view, ROUTE.arg, f);
}
function fLabel(k, v) { return k === 'donor' ? donorLabel(v) : k === 'line' ? lab('line', v) : k === 'region' ? lab('region', v) : k === 'country' ? (cname(v) || v) : k === 'modality' ? lab('modality', v) : k === 'status' ? lab('status', v) : k === 'stage' ? lab('stage', v) : k === 'under' ? 'downstream of ' + v : k === 'q' ? '"' + v + '"' : v; }
const fAttr = o => esc(Object.keys(o).map(k => k + '=' + encodeURIComponent(o[k])).join('&'));
function parsePairs(s) { const o = {}; s.split('&').forEach(kv => { const j = kv.indexOf('='); if (j < 0) return; let v = kv.slice(j + 1); try { v = decodeURIComponent(v); } catch (err) { /* keep raw */ } o[kv.slice(0, j)] = v; }); return o; }
function defaultCountry() { const d = CFG.site.default_country; return F.country && M.CB[F.country] && !M.CB[F.country].global ? F.country : (ROUTE.view === 'country' && ROUTE.arg) || (d && M.CB[d] && !M.CB[d].global ? d : (M.C[0] ? M.C[0].code : null)); }
function renderChrome() {
  const cur = ROUTE.view === 'entry' ? 'ledger' : ROUTE.view;
  $('nav').innerHTML = NAV.map(n => '<a href="' + href(n[0], n[0] === 'country' ? defaultCountry() : null) + '"' + (cur === n[0] ? ' aria-current="page"' : '') + '>' + n[1] + '</a>').join('');
  const ks = FK.filter(k => F[k]); $('fbar').hidden = !ks.length;
  $('fbarIn').innerHTML = '<span class="dim">Filtered to</span>' + ks.map(k => '<button class="chip" type="button" data-clear="' + k + '">' + FN[k] + ': ' + esc(fLabel(k, F[k])) + ' ' + XI + '<span class="sr">remove this filter</span></button>').join('') + '<button class="btn sm" type="button" data-clear="*">Clear all</button><span class="dim small">Applies to Headline, Money flow and Ledger.</span>';
}
function setupChrome() {
  const s = CFG.site, vars = tplVars();
  document.title = s.name;
  try { if (CFG.locale) document.documentElement.lang = CFG.locale; } catch (err) { /* ignore */ }
  const b = $('banner'); if (s.notice) { b.textContent = s.notice; b.hidden = false; } else b.hidden = true;
  const logo = safeUrl(s.logo);
  $('brand').innerHTML = (logo ? '<img src="' + esc(logo) + '" alt="">' : '') + esc(s.name) + (s.tagline ? '<span>' + esc(tpl(s.tagline, vars)) + '</span>' : '');
  const L = CFG.links || {}, bits = [];
  const repo = safeUrl(L.repository), contact = safeUrl(L.contact);
  if (repo) bits.push('<a href="' + esc(repo) + '" rel="noopener">Source code</a>');
  if (contact) bits.push('<a href="' + esc(contact) + '" rel="noopener">Contact</a>');
  bits.push('Record as of ' + esc(M.asOf) + (M.meta.dataset ? '. Dataset: ' + esc(M.meta.dataset) : ''));
  $('footer').innerHTML = (Array.isArray(s.footer) ? s.footer : []).map(p => '<p>' + esc(p) + '</p>').join('') + '<p>' + bits.join(' &middot; ') + '</p>';
  /* colour tokens from config override the CSS custom properties */
  const th = CFG.theme || {}, decl = o => Object.keys(o || {}).filter(k => /^[a-z0-9-]+$/.test(k) && /^[#(),.%\w\s-]+$/.test(String(o[k]))).map(k => '--' + k + ':' + o[k]).join(';');
  const li = decl(th.light), da = decl(th.dark);
  /* added as rules to the site's own stylesheet through the CSSOM, which a strict content security policy allows */
  const rulesToAdd = [];
  if (li) rulesToAdd.push(':root{' + li + '}');
  if (da) rulesToAdd.push('@media (prefers-color-scheme:dark){:root:not([data-theme=light]){' + da + '}}', ':root[data-theme=dark]{' + da + '}');
  if (li) rulesToAdd.push(':root[data-theme=light]{' + li + '}');
  const sheet = Array.from(document.styleSheets).filter(x => x.href && /app\.css(\?|$)/.test(x.href))[0];
  rulesToAdd.forEach(r => { try { sheet.insertRule(r, sheet.cssRules.length); } catch (err) { /* keep the default colours */ } });
}
function tplVars() {
  return { name: CFG.site.name, sought: moneyLong(M.sought), people: ppl(sum(M.C, c => c.people)), people_long: pplLong(sum(M.C, c => c.people)), countries: M.C.length, month: Math.min(M.monthsElapsed, M.duration), months: M.duration, as_of: M.asOf, appeal: (CFG.appeal && CFG.appeal.title) || '' };
}
const VIEWS = {}, AFTER = {}, ACT = {}, CHG = {}, INP = {};
function render() {
  const r = parseHash(); ROUTE = r; F = r.F; renderChrome();
  const v = VIEWS[r.view] || VIEWS.headline; $('view').innerHTML = v(r.arg);
  if (AFTER[r.view]) AFTER[r.view](r.arg);
  fillSigs();
  const key = r.view + '/' + (r.arg || ''); if (key !== LASTKEY) { if (LASTKEY) { window.scrollTo(0, 0); $('view').focus({ preventScroll: true }); } LASTKEY = key; }
}
function fClick(el) {
  const p = parsePairs(el.getAttribute('data-f')); const same = Object.keys(p).every(k => F[k] === p[k]); if (same) Object.keys(p).forEach(k => { p[k] = ''; });
  const to = el.getAttribute('data-go'); if (to) { const f = Object.assign({}, F); Object.keys(p).forEach(k => { if (p[k]) f[k] = p[k]; else delete f[k]; }); go(to, null, f); } else setF(p);
}
function wire() {
  document.addEventListener('click', ev => {
    const t = ev.target; if (!t.closest) return; let el;
    if ((el = t.closest('[data-clear]'))) { const k = el.getAttribute('data-clear'); if (k === '*') go(ROUTE.view, ROUTE.arg, {}); else setF({ [k]: '' }); return; }
    if ((el = t.closest('[data-act]'))) { const fn = ACT[el.getAttribute('data-act')]; if (fn) fn(el, ev); return; }
    if ((el = t.closest('[data-f]'))) { fClick(el); return; }
    if (!t.closest('a,button,input,select,label') && (el = t.closest('tr[data-href]'))) location.hash = el.getAttribute('data-href');
  });
  document.addEventListener('keydown', ev => { if (ev.key !== 'Enter' && ev.key !== ' ') return; const el = ev.target.closest && ev.target.closest('svg [data-f]'); if (el) { ev.preventDefault(); fClick(el); } });
  document.addEventListener('change', ev => { const el = ev.target.closest && ev.target.closest('[data-chg]'); if (el && CHG[el.getAttribute('data-chg')]) CHG[el.getAttribute('data-chg')](el); });
  document.addEventListener('input', ev => { const el = ev.target.closest && ev.target.closest('[data-inp]'); if (el && INP[el.getAttribute('data-inp')]) INP[el.getAttribute('data-inp')](el); });
  window.addEventListener('hashchange', render);
  let rz = 0; window.addEventListener('resize', () => { cancelAnimationFrame(rz); rz = requestAnimationFrame(() => { if (ROUTE.view === 'flow') drawSankey(); }); });
}

/* ================= signatures: never shown as valid without being checked ================= */
const KEYS = new Map(), sigCache = new Map();
function setupKeys() { M.keys.forEach(k => KEYS.set(k.id, k)); }
/* valid only if the signature verifies AND the key was valid on the root's date (core.checkRootSignature) */
function sigCheck(d, sig, role) {
  if (!sig || !sig.signature) return Promise.resolve('missing');
  const ck = d.index + '/' + role + '/' + sig.key_id + '/' + sig.signature;
  if (!sigCache.has(ck)) sigCache.set(ck, core.checkRootSignature(M.keys, role, M.ledgerId, d.raw, sig).catch(() => 'malformed'));
  return sigCache.get(ck);
}
function sigBadge(s, role) {
  if (s === 'valid') return '<span class="st">' + OKI() + 'Signature valid</span>';
  if (s === 'invalid') return '<span class="chip bad wrapok">' + BADI() + 'Signature does not verify</span>';
  if (s === 'malformed') return '<span class="chip bad wrapok">' + BADI() + 'Signature or key is malformed</span>';
  if (s === 'unsupported') return '<span class="chip wrapok">Signature present, cannot be checked in this browser</span>';
  if (s === 'nokey') return '<span class="chip warn wrapok">Signature present, no matching public key in the configuration</span>';
  if (s === 'keydate') return '<span class="chip bad wrapok">' + BADI() + 'Signed with a key that was not valid on that date</span>';
  return '<span class="chip warn">' + (role === 'agency' ? 'Not signed' : 'Pending') + '</span>';
}
const sigSlot = (d, which) => '<span data-sig="' + d.index + ':' + which + '"><span class="dim small">Checking signature...</span></span>';
function fillSigs() {
  document.querySelectorAll('[data-sig]').forEach(el => {
    const p = el.getAttribute('data-sig').split(':'), d = M.DAYS[+p[0]]; if (!d) return;
    const role = p[1] === 'a' ? 'agency' : 'witness', sig = role === 'agency' ? d.raw.agency_signature : (d.raw.witness_signatures || [])[+p[2]];
    sigCheck(d, sig, role).then(s => { el.innerHTML = sigBadge(s, role); });
  });
}
const witnesses = d => Array.isArray(d.raw.witness_signatures) ? d.raw.witness_signatures : [];
/* a root short of co-signatures is pending while it is inside the policy window, and overdue after it */
function witnessText(d) {
  if (d.wUnknown) return '';
  const p = M.witnessPolicy, valid = d.wValid || 0, s = witnessState(M, d, valid);
  if (s === 'met') return '';
  const need = (p.required - valid) + ' more co-signature' + (p.required - valid === 1 ? '' : 's');
  return s === 'overdue' ? '<span class="chip bad wrapok">' + BADI() + 'Overdue: ' + need + ' required within ' + p.withinDays + ' days</span>' : '<span class="chip warn wrapok">Pending: ' + need + ' due within ' + p.withinDays + ' days</span>';
}
const keyName = id => { const k = KEYS.get(id); return k ? (k.name || k.id) : id; };

/* ================= 1. Headline ================= */
function sliceNote() { const ks = ['donor', 'line', 'region', 'country', 'modality'].filter(k => F[k]); return ks.length ? ' for ' + ks.map(k => fLabel(k, F[k])).join(', ') : ''; }
function splitSegments(a, D) {
  const tf = ['solid', 'hatch', 'cross', 'dots'], of = ['cross', 'dots', 'hatch', 'solid'], segs = [];
  M.transferLines.forEach((k, i) => { const l = V.line.get(k); segs.push({ sw: swStyle(tf[i % 4], 'accent'), label: l.reach_label || 'Reached people: ' + lab('line', k), note: l.reach_note || 'value in recipients\' hands', v: a.tvByLine[k] }); });
  segs.push({ sw: swStyle('solid', 'slate'), label: 'Delivery costs', note: 'transport, storage, handling and transfer fees on delivered assistance', v: a.delCost });
  M.overheadLines.forEach((k, i) => { const l = V.line.get(k); segs.push({ sw: swStyle(of[i % 4], 'slate'), label: l.split_label || lab('line', k), note: l.split_note || 'paid on this line', v: a.disbByLine[k] }); });
  segs.push({ sw: swStyle('hatch', 'ink3'), label: 'Paid, not yet delivered', note: 'with suppliers, in transit, in storage or with transfer providers', v: a.transit });
  segs.push({ sw: statusSw('writtenoff'), label: lab('status', 'writtenoff'), note: 'paid out and recorded as lost', v: a.wo });
  segs.push({ sw: statusSw('planned'), label: 'Not yet spent', note: 'still held: unallocated, uncommitted or awaiting payment', v: D - a.disb });
  return segs;
}
VIEWS.headline = function () {
  const a = agg(M, F), dim = dimOn(F), E = M.E;
  const FL = Object.assign({ sought: 'Sought', pledged: 'Pledged', received: 'Received', allocated: 'Allocated', committed: 'Committed', disbursed: 'Disbursed', delivered: 'Delivered', verified: 'Verified' }, (CFG.labels && CFG.labels.funnel) || {});
  const rows = [[FL.sought, a.plan, F.donor ? 'Not shown for one donor. The appeal target is not split by donor.' : '']];
  if (dim) rows.push([FL.pledged, null, 'Not shown for this slice. Pledges and receipts are pooled; they are not tied to a country or budget line.'], [FL.received, null, ''], [FL.allocated, a.alloc, 'planned for this slice but not yet funded from receipts']);
  else rows.push([FL.pledged, a.pledged, 'not yet pledged'], [FL.received, a.received, 'pledged but not received']);
  rows.push([FL.committed, a.committed, dim ? 'allocated but not yet under contract' : 'received but not yet under contract, of which ' + money(a.received - a.alloc) + ' is not yet allocated to a country or line'],
    [FL.disbursed, a.disb, 'under contract but not yet paid'],
    [FL.delivered, a.delivered, 'paid but not delivered: ' + money(a.transit) + ' ' + esc(lc(lab('status', 'transit'))) + ', ' + money(a.wo) + ' ' + esc(lc(lab('status', 'writtenoff'))) + ', ' + money(a.ohDisb) + ' paid on overhead lines, which end at payment and are never counted as delivered'],
    [FL.verified, a.verDel, 'delivered but not independently verified, of which ' + money(a.disputed) + ' is ' + esc(lc(lab('status', 'disputed')))]);
  let base = null, prev = null, fun = '';
  rows.forEach(r => {
    const v = r[1];
    if (v == null) { fun += '<div class="fun-row"><span class="lab">' + esc(r[0]) + '</span><div class="fun-bar"><i class="na"></i></div><span class="amt dim">n/a</span><span class="pc"></span>' + (r[2] ? '<span class="fun-gap">' + r[2] + '</span>' : '') + '</div>'; return; }
    if (base == null) base = v;
    fun += '<div class="fun-row"><span class="lab">' + esc(r[0]) + '</span><div class="fun-bar"><i data-style="width:' + (base ? Math.max(.3, Math.min(100, 100 * v / base)) : 0).toFixed(2) + '%"></i></div><span class="amt">' + money(v) + '</span><span class="pc">' + pct(v, base) + '</span>' + (prev != null && r[2] ? '<span class="fun-gap">' + money(prev - v) + ' ' + r[2] + '</span>' : '') + '</div>'; prev = v;
  });
  const D = dim ? a.alloc : a.received, word = dim ? 'allocated to this slice' : 'received', segs = splitSegments(a, D);
  let x = 0, bar = ''; segs.forEach(s => { const w = D ? 1000 * s.v / D : 0; bar += '<rect x="' + x.toFixed(1) + '" y="1" width="' + Math.max(0, w).toFixed(1) + '" height="42" data-style="' + s.sw + '"><title>' + esc(s.label) + ': ' + money(s.v) + '</title></rect>'; x += Math.max(0, w); });
  const noEv = M.TX.filter(e => !e.evidence.length).length, openF = M.FLAGS.filter(f => f.open), over = openF.filter(f => f.overdue).length;
  const cnt = fn => E.filter(e => mDim(e, F) && fn(e)).length;
  const bad = [['Payments and contracts running late', money(a.late), cnt(e => e.late) + ' entries', 'ledger', null, 'Contracts awaiting an overdue payment, and payments made later than the contract date.'],
    [esc(lab('status', 'writtenoff')), money(a.wo), cnt(e => e.status === 'writtenoff') + ' entries', 'ledger', { status: 'writtenoff' }, 'Money paid that will never reach a person.'],
    ['Disputed deliveries', money(a.disputed), cnt(e => e.status === 'disputed' && e.stage === 'delivery') + ' deliveries', 'ledger', { status: 'disputed' }, 'Delivery claimed but challenged. Not counted as verified.'],
    ['Delivered but unverified', money(a.delivered - a.verDel), pct(a.delivered - a.verDel, a.delivered) + ' of delivered', 'ledger', { status: 'claimed' }, 'Claimed by ' + esc(ORG) + '. No independent party has signed.'],
    ['Entries with no evidence attached', String(noEv), pct(noEv, M.TX.length) + ' of all transactions', 'ledger', null, 'Whole log, not affected by filters.'],
    ['Open public flags', String(openF.length), M.targetDays ? over + ' past the ' + M.targetDays + ' working day response target' : over + ' past their response date', 'flags', null, 'Whole log, not affected by filters.']];
  const ld = M.lastDay, la = M.lastAtt, summary = CFG.appeal && CFG.appeal.summary ? esc(tpl(CFG.appeal.summary, tplVars())) + ' ' : '';
  const rootCell = ld ? '<dd><a class="mono" href="' + href('integrity') + '">' + esc(ld.rootHash.slice(0, 16)) + '</a><small>' + esc(ld.date) + '. ' + cap(esc(ORG)) + ': ' + sigSlot(ld, 'a') + ' Witness: ' + (witnesses(ld).length ? witnesses(ld).map((w, i) => sigSlot(ld, 'w:' + i)).join(' ') + ' ' : '') + (witnessText(ld) || (witnesses(ld).length ? '' : 'none required.')) + '</small></dd>' : '<dd>None<small>No signed root has been published.</small></dd>';
  return '<h1>Where the money is' + esc(sliceNote()) + '</h1><p class="lede">' + summary + 'This is the public record of what has happened to it so far, including what has not happened.</p>' +
    '<dl class="strip"><div><dt>Record as of</dt><dd>' + esc(M.asOf) + '<small>Month ' + Math.min(M.monthsElapsed, M.duration) + ' of ' + M.duration + '. ' + num(E.length) + ' entries in the log.</small></dd></div>' +
    '<div><dt>People reached, monthly average</dt><dd>' + ppl(a.reached) + ' of ' + ppl(a.target) + '<small>' + pct(a.reached, a.target) + ' of target. Claimed by ' + esc(ORG) + ', not all verified.</small></dd></div>' +
    '<div><dt>Countries with a delivery recorded</dt><dd>' + a.active + ' of ' + a.countries + '<small>' + (a.countries - a.active) + ' planned ' + plural(a.countries - a.active, 'country has', 'countries have') + ' no delivery yet.</small></dd></div>' +
    '<div><dt>Latest signed root</dt>' + rootCell + '</div>' +
    '<div><dt>Last independent attestation</dt>' + (la ? '<dd>' + daysBetween(la.ms, M.asOfMs) + ' days ago<small><a href="' + href('integrity') + '">' + esc(la.id) + '</a>, ' + esc(la.raw.attestor || '') + '</small></dd>' : '<dd>None<small>No attestation is on the register.</small></dd>') + '</div></dl>' +
    '<h2>From appeal to verified delivery</h2><p class="dim small">Each bar is a share of the first figure shown. The line under each bar says how much did not make it from the stage above, and why.</p><div class="fun">' + fun + '</div>' +
    '<h2>Of every ' + esc(UNIT1) + ' ' + word + '</h2>' + (D > 0 ? '<p class="dim small">' + money(D) + ' ' + word + '. Segments sum to ' + (MINOR ? MINOR.per_major + ' ' + esc(MINOR.name || '') : '100%') + '.</p><div class="split"><svg viewBox="0 0 1000 44" preserveAspectRatio="none" role="img" aria-label="Split of every ' + esc(UNIT1) + ' ' + word + '. Values are listed below.">' + bar + '</svg></div>' +
      '<ul class="legend">' + segs.map(s => '<li>' + swIconStyle(s.sw) + '<span>' + esc(s.label) + '<span class="dim small"> ' + esc(s.note) + '</span></span><b>' + share(s.v, D) + '</b></li>').join('') + '</ul>' +
      '<p class="small dim">Of the delivered amounts, ' + share(a.verDel, D, true) + ' is independently verified and ' + share(a.disputed, D, true) + ' is disputed. Delivery costs are shown separately from what reached people because a transfer line pays for moving and handing over assistance as well as the assistance itself.</p>' : '<p class="empty">Nothing has been ' + word + ' yet, so there is no split to show.</p>') +
    '<h2>What has not gone to plan</h2>' + table('', [['Item'], ['Amount', 1], ['Scale'], ['What it means']], bad.map(b => '<tr><td><a href="' + href(b[3], null, b[4] ? Object.assign({}, F, b[4]) : F) + '">' + b[0] + '</a></td><td class="r"><strong>' + b[1] + '</strong></td><td>' + b[2] + '</td><td class="dim">' + b[5] + '</td></tr>').join('')) +
    '<div class="note"><strong>How to read a trace</strong>Donor money is pooled, so no single unit of money is literally tagged. Each allocation is attributed to receipts pro rata by tranche, and that method is stated on every trace.' + (CFG.site.data_note ? ' ' + esc(CFG.site.data_note) : '') + '</div>';
};

/* ================= 2. Money flow ================= */
let FLOWMODE = 'actual';
let measCtx = null, measFam = null;
function textW(s, px, bold) {
  if (measCtx === null) { try { measCtx = document.createElement('canvas').getContext('2d') || false; measFam = getComputedStyle(document.body).fontFamily || 'sans-serif'; } catch (err) { measCtx = false; } }
  if (!measCtx) return s.length * px * .6;
  measCtx.font = (bold ? '700 ' : '') + px + 'px ' + measFam;
  return measCtx.measureText(s).width * 1.03;
}
/* longest prefix of s that fits maxW, with an ellipsis; null if fewer than 3 characters fit */
function fitText(s, maxW, px, bold) {
  if (textW(s, px, bold) <= maxW) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (textW(s.slice(0, mid).trimEnd() + '…', px, bold) <= maxW) lo = mid; else hi = mid - 1; }
  return lo >= 3 ? s.slice(0, lo).trimEnd() + '…' : null;
}
/*
 * Label layout for one column. Every label stays inside its own lane (the
 * space to the right of the column's blocks). A label that does not fit on
 * one line wraps its value under it; when the column is short of height the
 * smallest blocks are cut to one truncated line, then to the value only, then
 * dropped (the full text stays in the tooltip and the accessible name).
 * Labels are then nudged down and back up so no two overlap.
 */
function layoutLabels(nodes, lane, yMin, yMax) {
  const LH = 14, GAP = 3;
  const items = nodes.map(n => {
    const vw = textW(n.val, 11), o = { n: n, v: n.val, lines: 1, h: LH, cut: false, drop: false };
    if (textW(n.lab, 12, n.on) + 5 + vw <= lane) o.t = n.lab;
    else { const t2 = fitText(n.lab, lane, 12, n.on); if (t2) { o.t = t2; o.lines = 2; o.h = 27; o.cut = t2 !== n.lab; } else { o.t = ''; o.cut = true; } }
    if (!o.t && vw > lane) o.drop = true;
    return o;
  });
  const total = () => sum(items, i => i.drop ? 0 : i.h + GAP) - GAP, avail = yMax - yMin, bySize = items.slice().sort((a, b) => a.n.v - b.n.v);
  for (const it of bySize) { if (total() <= avail) break; if (it.lines === 2) { const t1 = fitText(it.n.lab, lane - 5 - textW(it.v, 11), 12, it.n.on); it.lines = 1; it.h = LH; it.t = t1 || ''; it.cut = true; } }
  for (const it of bySize) { if (total() <= avail) break; if (it.t) { it.t = ''; it.cut = true; } }
  for (const it of bySize) { if (total() <= avail) break; it.drop = true; }
  const live = items.filter(i => !i.drop);
  let y = yMin; live.forEach(it => { it.y = Math.max(it.n.y + it.n.h / 2 - it.h / 2, y); y = it.y + it.h + GAP; });
  let lim = yMax; for (let i = live.length - 1; i >= 0; i--) { const it = live[i]; if (it.y + it.h > lim) it.y = lim - it.h; lim = it.y - GAP; }
  return items;
}
function sankeySVG(t, boxW) {
  const W = Math.max(560, Math.floor(boxW || 0)), H = 580, top = 30, nw = 12, pad = 10, byC = !!F.region, f = n => n.toFixed(1);
  const laneLast = Math.round(Math.min(200, Math.max(112, W * .17))), step = (W - laneLast - nw) / 4, lane = step - nw - 6 - 8;
  const cols = [{ k: 'donor', h: 'Donors', lab: donorLabel, ord: M.donors.concat([NO_DONOR, UNPLEDGED]) }, { k: 'line', h: 'Budget lines', lab: lineLabel, ord: M.lineKeys.concat([UNALLOCATED]) }, { k: byC ? 'country' : 'region', h: byC ? 'Countries in region' : 'Regions', lab: x => byC ? (cname(x) || lab('region', x)) : lab('region', x), ord: byC ? null : Array.from(V.region.keys()) }, { k: 'modality', h: 'Modality', lab: x => lab('modality', x), ord: Array.from(V.modality.keys()) }, { k: 'status', h: 'Status', lab: x => lab('status', x), ord: SK }];
  const pseudo = id => id === UNPLEDGED || id === UNALLOCATED || id === NO_DONOR || id == null;
  cols.forEach((c, ci) => {
    const m = new Map(); t.forEach(x => { const v = x[c.k]; if (v === undefined) return; m.set(v, (m.get(v) || 0) + x.amt); });
    const ns = Array.from(m).map(p => ({ id: p[0], v: p[1] })).filter(n => n.v > 0);
    const oi = id => { const i = c.ord ? c.ord.indexOf(id) : -1; return i < 0 ? 1e6 : i; };
    if (c.ord) ns.sort((a, b) => oi(a.id) - oi(b.id) || b.v - a.v); else ns.sort((a, b) => b.v - a.v);
    ns.forEach((n, i) => { n.i = i; n.lab = c.lab(n.id); n.val = money(n.v); n.ok = !pseudo(n.id); n.on = n.ok && F[c.k] === n.id; });
    c.nodes = ns; c.idx = new Map(ns.map(n => [n.id, n])); c.tot = sum(ns, n => n.v); c.x = ci * step; c.lane = ci === 4 ? laneLast - 8 : lane;
  });
  if (!cols[0].tot) return '<p class="empty">' + (M.E.length ? 'No money matches the current filters.' : 'The log has no entries yet, so there is no flow to draw.') + '</p>';
  const sc = Math.min.apply(null, cols.map(c => c.tot ? (H - top - 8 - pad * (c.nodes.length - 1)) / c.tot : Infinity));
  cols.forEach(c => { let y = top; c.nodes.forEach(n => { n.y = y; n.h = Math.max(1.5, n.v * sc); y += n.h + pad; }); });
  let out = '';
  for (let ci = 0; ci < 4; ci++) {
    const A = cols[ci], B = cols[ci + 1], m = new Map();
    t.forEach(x => { const s = A.idx.get(x[A.k]), d = B.idx.get(x[B.k]); if (!s || !d || x[A.k] === undefined || x[B.k] === undefined) return; const k = s.i + '|' + d.i; m.set(k, (m.get(k) || 0) + x.amt); });
    const ls = Array.from(m).map(p => { const q = p[0].split('|'); return { s: A.nodes[+q[0]], d: B.nodes[+q[1]], v: p[1] }; }).filter(l => l.v > 0);
    ls.sort((p, q) => p.s.i - q.s.i || p.d.i - q.d.i); ls.forEach(l => { l.sy = l.s.y + (l.s.o || 0); l.s.o = (l.s.o || 0) + l.v * sc; });
    ls.sort((p, q) => p.d.i - q.d.i || p.s.i - q.s.i); ls.forEach(l => { l.ty = l.d.y + (l.d.in || 0); l.d.in = (l.d.in || 0) + l.v * sc; });
    ls.forEach(l => {
      const x0 = A.x + nw, x1 = B.x, mx = (x0 + x1) / 2, h = Math.max(.7, l.v * sc), ok = l.s.ok && l.d.ok, tip = l.s.lab + ' to ' + l.d.lab + ': ' + money(l.v);
      const tn = ci === 3 ? (V.status.get(l.d.id) || {}).tone : null, toned = tn === 'accent' || tn === 'amber' || tn === 'red';
      out += '<path class="sk-link' + (toned ? ' tone' : '') + '"' + (toned ? ' data-style="fill:var(--' + tn + ')"' : '') + (ok ? ' data-f="' + fAttr({ [A.k]: l.s.id, [B.k]: l.d.id }) + '"' : '') + ' d="M' + f(x0) + ' ' + f(l.sy) + 'C' + f(mx) + ' ' + f(l.sy) + ' ' + f(mx) + ' ' + f(l.ty) + ' ' + f(x1) + ' ' + f(l.ty) + 'L' + f(x1) + ' ' + f(l.ty + h) + 'C' + f(mx) + ' ' + f(l.ty + h) + ' ' + f(mx) + ' ' + f(l.sy + h) + ' ' + f(x0) + ' ' + f(l.sy + h) + 'Z"><title>' + esc(tip) + (ok ? '. Select to filter.' : '') + '</title></path>';
    });
  }
  cols.forEach((c, ci) => {
    const end = ci === 4, lx = c.x + nw + 6, head = fitText(c.h, c.lane + nw + 6, 12, true) || '';
    out += '<text class="sk-head" x="' + f(c.x) + '" y="15">' + esc(head) + (head !== c.h ? '<title>' + esc(c.h) + '</title>' : '') + '</text>';
    layoutLabels(c.nodes, c.lane, top, H - 4).forEach(it => {
      const n = it.n; let txt = '';
      if (!it.drop) {
        const cy = it.y + it.h / 2, off = cy < n.y - 1 || cy > n.y + n.h + 1;
        if (off) txt += '<line x1="' + f(c.x + nw) + '" y1="' + f(n.y + n.h / 2) + '" x2="' + f(lx - 2) + '" y2="' + f(cy) + '"/>';
        if (it.lines === 2) txt += '<text x="' + f(lx) + '" y="' + f(it.y + 11) + '">' + esc(it.t) + '<tspan class="v" x="' + f(lx) + '" dy="13">' + esc(it.v) + '</tspan></text>';
        else txt += '<text x="' + f(lx) + '" y="' + f(it.y + 11) + '">' + (it.t ? esc(it.t) + '<tspan class="v" dx="5">' + esc(it.v) + '</tspan>' : '<tspan class="v">' + esc(it.v) + '</tspan>') + '</text>';
      }
      out += '<g class="sk-node"' + (n.ok ? ' tabindex="0" role="button" aria-pressed="' + n.on + '" data-f="' + fAttr({ [c.k]: n.id }) + '"' : '') + ' aria-label="' + esc(n.lab + ', ' + n.val + (n.ok ? '. Filter to this.' : '')) + '"><rect x="' + f(c.x) + '" y="' + f(n.y) + '" width="' + nw + '" height="' + f(n.h) + '"' + (end ? ' data-style="' + statusSw(n.id) + '"' : '') + '/>' + txt + '<title>' + esc(n.lab + ': ' + n.val) + '</title></g>';
    });
  });
  return '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="group" aria-label="Money flow diagram. The same figures are in the table below.">' + out + '</svg>';
}
function drawSankey() { const box = $('skBox'); if (!box) return; const w = box.clientWidth; if (drawSankey.w === w && drawSankey.key === location.hash + FLOWMODE && box.firstChild) return; drawSankey.w = w; drawSankey.key = location.hash + FLOWMODE; box.innerHTML = sankeySVG(tuples(M, F, FLOWMODE), w); }
VIEWS.flow = function () {
  const t = tuples(M, F, FLOWMODE), tot = sum(t, x => x.amt), tt = t.filter(x => x.line !== UNALLOCATED);
  const cell = (l, s) => { const v = sum(tt, x => x.line === l && x.status === s ? x.amt : 0); return '<td class="r">' + (v > 0 ? '<button class="chip" type="button" data-f="' + fAttr({ line: l, status: s }) + '">' + money(v) + '</button>' : '<span class="dim">0</span>') + '</td>'; };
  drawSankey.key = null;
  return '<h1>Money flow' + esc(sliceNote()) + '</h1><p class="lede">Follow the money left to right: who gave it, which budget line it sits in, where it was sent, in what form, and where it stands today. Select any block or band to filter the whole site to that slice.</p>' +
    '<div class="rowact"><div class="seg" role="group" aria-label="Plan or actual"><button class="btn" type="button" data-act="mode" data-v="actual" aria-pressed="' + (FLOWMODE === 'actual') + '">Actual to date</button><button class="btn" type="button" data-act="mode" data-v="plan" aria-pressed="' + (FLOWMODE === 'plan') + '">Plan</button></div>' +
    '<span class="dim small">' + (FLOWMODE === 'plan' ? 'The appeal as published, ' + money(tot) + ', split by who has pledged so far. All of it is ' + esc(lab('status', 'planned')) + ' by definition.' : 'Cash received to date, ' + money(tot) + ', and its current status.') + '</span></div>' +
    '<div class="sankey-box" id="skBox" tabindex="0" aria-label="Money flow diagram, scrolls sideways on small screens"></div>' +
    '<p class="small dim">Blocks can be reached with the Tab key and chosen with Enter. Selecting a region shows its countries. A label that does not fit is shortened; its full text is in the tooltip and in the table below. Status is drawn as a pattern as well as a colour:</p><ul class="stkey small">' + SK.map(s => '<li><span class="st">' + swIcon(s) + esc(lab('status', s)) + '</span></li>').join('') + '</ul>' +
    '<h2>The same flow as a table: budget line by status</h2><div class="tblwrap"><table class="tbl"><thead><tr><th>Budget line</th>' + SK.map(s => '<th class="r">' + st(s) + '</th>').join('') + '<th class="r">Total</th></tr></thead><tbody>' +
    (M.lineKeys.length ? M.lineKeys.map(l => '<tr><td><button class="chip" type="button" data-f="' + fAttr({ line: l }) + '">' + esc(lab('line', l)) + '</button></td>' + SK.map(s => cell(l, s)).join('') + '<td class="r"><strong>' + money(sum(tt, x => x.line === l ? x.amt : 0)) + '</strong></td></tr>').join('') : '<tr><td colspan="' + (SK.length + 2) + '" class="empty">No budget lines are configured.</td></tr>') +
    '</tbody><tfoot><tr><td>Total</td>' + SK.map(s => '<td class="r">' + money(sum(tt, x => x.status === s ? x.amt : 0)) + '</td>').join('') + '<td class="r">' + money(sum(tt, x => x.amt)) + '</td></tr></tfoot></table></div>' +
    (FLOWMODE === 'actual' && !dimOn(F) && !F.status ? '<p class="small dim">Plus ' + money(tot - sum(tt, x => x.amt)) + ' received and not yet allocated to any line or country.</p>' : '') +
    '<div class="rowact"><a class="btn" href="' + href('ledger') + '">Open these entries in the ledger</a><a class="btn" href="' + href('headline') + '">See the headline for this slice</a></div>';
};
AFTER.flow = drawSankey;
ACT.mode = function (el) { FLOWMODE = el.getAttribute('data-v'); render(); };

/* ================= 3. Ledger explorer ================= */
const LS = { sort: 'date', dir: -1, shown: 50, delayed: false, min: 0 };
const KINDS = STAGES.concat(EVENTS, ['withdrawn']);
const kindKey = e => e.stage || e.event || 'withdrawn';
const kindLabel = e => e.stage ? lab('stage', e.stage) : e.event ? lab('event', e.event) : 'Content withdrawn';
const SORTS = { date: e => e.seq, id: e => e.seq, stage: e => KINDS.indexOf(kindKey(e)), country: e => cname(e.country) || '~', line: e => e.line ? lab('line', e.line) : '~', cat: e => e.cat, amt: e => e.amt, status: e => e.status ? Array.from(V.status.keys()).indexOf(e.status) : 99, ev: e => e.evidence.length };
const LCOLS = [['date', 'Recorded'], ['id', 'ID'], ['stage', 'Stage or event'], ['country', 'Country'], ['line', 'Budget line'], ['cat', 'Counterparty category'], ['amt', 'Amount', 1], ['status', 'Status'], ['ev', 'Evidence', 1]];
function ledgerRows() {
  let r = M.E.filter(e => mEntry(M, e, F)); if (LS.delayed) r = r.filter(e => e.late); if (LS.min) r = r.filter(e => Math.abs(e.amt) >= LS.min * 1e6 * MU);
  const f = SORTS[LS.sort] || SORTS.date, d = LS.dir; return r.sort((a, b) => { const x = f(a), y = f(b); return (x < y ? -1 : x > y ? 1 : a.seq - b.seq) * d; });
}
function opt(v, l, sel) { return '<option value="' + esc(v) + '"' + (sel === v ? ' selected' : '') + '>' + esc(l) + '</option>'; }
function countryOpts(sel, any, withGlobal) {
  const groups = Array.from(V.region.keys()).map(r => [lab('region', r), M.C.filter(c => c.region === r)]);
  const other = M.C.filter(c => !V.region.has(c.region)); if (other.length) groups.push(['Other', other]);
  return (any ? opt('', any, sel || '') : '') + groups.filter(g => g[1].length).map(g => '<optgroup label="' + esc(g[0]) + '">' + g[1].map(c => opt(c.code, c.name, sel)).join('') + '</optgroup>').join('') + (withGlobal ? Object.keys(M.CB).filter(k => M.CB[k].global).map(k => opt(k, M.CB[k].name, sel)).join('') : '');
}
function statusOpts(sel) {
  const used = new Set(M.TX.map(e => e.status)); V.status.forEach(s => { if (s.amount_status && used.has(s.key)) used.add(s.amount_status); }); if (sel) used.add(sel);
  const grp = g => Array.from(V.status.values()).filter(s => (s.group === 'upstream') === g && used.has(s.key)).map(s => opt(s.key, s.label || s.key, sel)).join('');
  const up = grp(true), dn = grp(false);
  return opt('', 'All statuses', sel || '') + (up ? '<optgroup label="Before payment">' + up + '</optgroup>' : '') + (dn ? '<optgroup label="From payment onwards">' + dn + '</optgroup>' : '');
}
function fsel(name, label, opts) { return '<div class="field"><label for="lf-' + name + '">' + label + '</label><select id="lf-' + name + '" name="' + name + '" data-chg="lf">' + opts + '</select></div>'; }
VIEWS.ledger = function () {
  return '<h1>Ledger</h1><p class="lede">Every entry in the public log, in the order it was recorded. Entries are never edited: a correction, a dispute, new evidence or a lifted redaction is a later entry that points at the earlier one. Select a row to see where its money came from and where it went next.</p>' +
    '<div class="controls"><div class="field" data-style="grid-column:span 2"><label for="lf-q">Search ID, counterparty, category, country or hash</label><input id="lf-q" type="search" data-inp="q" value="' + esc(F.q || '') + '" autocomplete="off"></div>' +
    fsel('stage', 'Stage or event', opt('', 'All entries', F.stage || '') + '<optgroup label="Transactions">' + STAGES.map(k => opt(k, lab('stage', k), F.stage)).join('') + '</optgroup><optgroup label="Events">' + EVENTS.map(k => opt(k, lab('event', k), F.stage)).join('') + opt('withdrawn', 'Content withdrawn', F.stage) + '</optgroup>') +
    fsel('country', 'Country', countryOpts(F.country, 'All countries', true)) +
    fsel('line', 'Budget line', opt('', 'All budget lines', F.line || '') + M.lineKeys.map(k => opt(k, lab('line', k), F.line)).join('')) +
    fsel('modality', 'Modality', opt('', 'All modalities', F.modality || '') + Array.from(V.modality.keys()).map(k => opt(k, lab('modality', k), F.modality)).join('')) +
    fsel('status', 'Status', statusOpts(F.status)) +
    '<div class="field"><label for="lf-min">Minimum amount, millions</label><input id="lf-min" type="number" min="0" step="1" inputmode="decimal" data-inp="min" value="' + (LS.min || '') + '"></div>' +
    '<div class="field"><label for="lf-sort">Sort by</label><select id="lf-sort" data-chg="sort">' + LCOLS.map(c => opt(c[0] + ':-1', c[1] + ', high to low or newest', LS.sort + ':' + LS.dir) + opt(c[0] + ':1', c[1] + ', low to high or oldest', LS.sort + ':' + LS.dir)).join('') + '</select></div>' +
    '<label class="check"><input type="checkbox" data-chg="delayed"' + (LS.delayed ? ' checked' : '') + '> Running late only</label></div>' +
    '<div class="rowact"><button class="btn sm" type="button" data-act="csv">Export view as CSV</button><button class="btn sm" type="button" data-act="json">Export view as JSON</button><button class="btn sm" type="button" data-act="copy">Copy link to this view</button></div>' +
    '<div id="ledgerOut"></div>';
};
function renderLedger() {
  const out = $('ledgerOut'); if (!out) return; const rows = ledgerRows(), show = rows.slice(0, LS.shown);
  const nEv = rows.filter(e => e.kind !== 'transaction').length;
  const byStage = STAGES.map(s => { const r = rows.filter(e => e.stage === s); return r.length ? '<span class="chip">' + esc(lab('stage', s)) + ': ' + money(sum(r, e => e.amt)) + ' in ' + r.length + '</span>' : ''; }).join(' ');
  const mapped = F.status ? Array.from(V.status.values()).filter(s => s.amount_status === F.status) : [];
  const hint = mapped.length ? '<p class="small dim">' + esc(lab('status', F.status)) + ' describes money, not a single record: it is the part of an allocation not yet paid out. This filter therefore also lists entries in the states ' + mapped.map(s => esc(s.label || s.key)).join(' and ') + ', whose money it covers.</p>' : '';
  if (!M.E.length) { out.innerHTML = '<div class="tblwrap"><p class="empty">The log has no entries yet.</p></div>'; return; }
  if (!rows.length) { out.innerHTML = hint + '<div class="tblwrap"><p class="empty">No entries match these filters. Remove a filter above, or <button class="btn sm" type="button" data-clear="*">clear all filters</button></p></div>'; return; }
  out.innerHTML = '<p class="small" role="status" data-style="margin-top:1rem"><strong>' + rows.length + ' of ' + M.E.length + ' entries.</strong> Totals by stage (do not add stages together: they are the same money at different points):</p><p>' + byStage + (nEv ? ' <span class="chip">Events and withdrawals: ' + nEv + '</span>' : '') + '</p>' + hint +
    '<div class="tblwrap"><table class="tbl resp"><thead><tr>' + LCOLS.map(c => '<th' + (c[2] ? ' class="r"' : '') + (LS.sort === c[0] ? ' aria-sort="' + (LS.dir > 0 ? 'ascending' : 'descending') + '"' : '') + '><button type="button" data-act="sort" data-k="' + c[0] + '">' + c[1] + '</button></th>').join('') + '</tr></thead><tbody>' +
    show.map(e => {
      const first = '<tr class="click" data-href="' + href('entry', e.id) + '">' + td('Recorded', esc(e.recorded) + (e.recordedLate ? '<br><span class="small dim">occurred ' + esc(e.date) + '</span>' : ''), 'nowrap') + td('ID', '<a class="mono" href="' + href('entry', e.id) + '">' + esc(e.id) + '</a>');
      if (e.kind === 'withdrawn') return first + td('Stage or event', '<span class="chip warn">Content withdrawn</span>') + '<td colspan="6" class="dim">The content of this entry was taken down' + (e.withdrawnBy ? ' by ' + esc(e.withdrawnBy.id) : '') + '. Its hashes remain, so the chain still verifies.</td></tr>';
      if (e.kind === 'event') return first + td('Stage or event', '<span class="chip">' + esc(kindLabel(e)) + '</span>') + td('Country', esc(cname(e.country) || '')) + td('Budget line', e.line ? esc(lab('line', e.line)) : '') + '<td colspan="4" data-l="About">About <a class="mono" href="' + href('entry', e.subject.id) + '">' + esc(e.subject.id) + '</a><span class="dim">' + esc(eventLine(e)) + '</span></td></tr>';
      const open = e.redactions.filter(r => !(r.lifted && r.lifted.ok)).length;
      return first + td('Stage or event', esc(lab('stage', e.stage)) + (e.corrects ? ' <span class="chip">Correction</span>' : '')) + td('Country', esc(cname(e.country) || e.donor || '')) + td('Budget line', e.line ? esc(lab('line', e.line)) : '<span class="dim">Pooled</span>') + td('Counterparty category', esc(e.cat) + (open ? ' <span class="st dim" title="' + open + ' redacted field(s)">' + LOCK + '<span class="sr">has redacted fields</span></span>' : '')) + td('Amount', '<strong>' + money(e.amt) + '</strong>', 'r nowrap') + td('Status', st(e.status) + (e.late ? ' <span class="chip warn">Late ' + e.late + ' d</span>' : '')) + td('Evidence', e.evidence.length || '<span class="chip warn">None</span>', 'r') + '</tr>';
    }).join('') +
    '</tbody></table></div>' + (rows.length > show.length ? '<div class="rowact"><button class="btn" type="button" data-act="more">Show 50 more (' + (rows.length - show.length) + ' remaining)</button></div>' : '');
}
AFTER.ledger = renderLedger;
CHG.lf = function (el) { LS.shown = 50; setF({ [el.name]: el.value }, true); renderLedger(); };
CHG.sort = function (el) { const p = el.value.split(':'); LS.sort = p[0]; LS.dir = +p[1]; renderLedger(); };
CHG.delayed = function (el) { LS.delayed = el.checked; LS.shown = 50; renderLedger(); };
INP.q = function (el) { LS.shown = 50; setF({ q: el.value.trim() }, true); renderLedger(); };
INP.min = function (el) { LS.min = Math.max(0, parseFloat(el.value) || 0); LS.shown = 50; renderLedger(); };
ACT.sort = function (el) { const k = el.getAttribute('data-k'); if (LS.sort === k) LS.dir = -LS.dir; else { LS.sort = k; LS.dir = k === 'amt' || k === 'date' || k === 'ev' ? -1 : 1; } renderLedger(); const s = $('lf-sort'); if (s) s.value = LS.sort + ':' + LS.dir; const b = document.querySelector('#ledgerOut [data-k="' + k + '"]'); if (b) b.focus(); };
ACT.more = function () { LS.shown += 50; renderLedger(); };
const slug = () => String(CFG.site.slug || CFG.site.name || 'ledger').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'ledger';
function download(name, text, type) { try { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: type })); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); toast('Downloaded ' + name + '.'); } catch (err) { toast('This browser blocked the download.'); } }
function toCSV(entries) {
  const ks = ['prev_hash', 'content_hash', 'hash', 'withdrawn_by']; entries.forEach(e => Object.keys(e.raw).forEach(k => { if (ks.indexOf(k) < 0) ks.push(k); }));
  const val = (e, k) => k === 'prev_hash' ? e.prev : k === 'content_hash' ? e.contentHash : k === 'hash' ? e.hash : k === 'withdrawn_by' ? (e.withdrawn ? e.env.withdrawn.by : null) : (k === 'id' ? e.id : e.raw[k]);
  const cell = v => { let s; if (v == null) s = ''; else if (Array.isArray(v)) s = v.map(x => x && typeof x === 'object' ? (x.document_hash || (x.field ? x.field + ':' + x.code : x.id && x.amount != null ? x.id + ':' + x.amount : JSON.stringify(x))) : String(x)).join(' '); else s = typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [ks.join(',')].concat(entries.map(e => ks.map(k => cell(val(e, k))).join(','))).join('\n') + '\n';
}
ACT.json = function () { download(slug() + '-view.json', JSON.stringify(ledgerRows().map(e => e.env), null, 1), 'application/json'); };
ACT.csv = function () { const r = ledgerRows(); if (!r.length) { toast('Nothing to export.'); return; } download(slug() + '-view.csv', toCSV(r), 'text/csv'); };
ACT.fullcsv = function () { if (!M.E.length) { toast('The log has no entries to export.'); return; } download(slug() + '-ledger.csv', toCSV(M.E), 'text/csv'); };
ACT.copy = function () { const u = location.href; if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(u).then(() => toast('Link copied. It reopens this filtered view.'), () => toast('Copy was blocked. The link is in the address bar.')); else toast('The link to this view is in the address bar.'); };

/* ================= 4. Transaction detail ================= */
const rule = code => (Array.isArray(CFG.redaction_rules) ? CFG.redaction_rules : []).filter(r => r.code === code)[0] || null;
function lockChip(r) { return '<span class="chip lock">' + LOCK + ' Withheld, code ' + esc(r.code) + '</span>'; }
function red(e, field) { return e.redactions.filter(r => r.field === field)[0]; }
const synth = () => CFG.site.synthetic_name_note ? ' <span class="dim small">(' + esc(CFG.site.synthetic_name_note) + ')</span>' : '';
function tlItem(x, me) { return '<li' + (me ? ' class="me" aria-current="true"' : '') + '><span class="stg">' + esc(lab('stage', x.stage)) + (x.corrects ? ' (correction)' : '') + ', ' + esc(x.date) + '</span>' + (me ? '<span class="mono">' + esc(x.id) + '</span> (this entry)' : '<a class="mono" href="' + href('entry', x.id) + '">' + esc(x.id) + '</a>') + ' &nbsp;<strong>' + money(x.amt) + '</strong> &nbsp;' + st(x.status) + '<br><span class="small dim">' + esc(x.donor || cname(x.country) || '') + (x.line ? ', ' + esc(lab('line', x.line)) : '') + ', ' + esc(x.cat) + '</span></li>'; }
function flagStatus(f) { return '<span class="chip' + (f.open ? ' warn' : '') + '">' + (f.overdue ? esc(f.st.label || f.status) + ', response overdue' : esc(f.st.label || f.status)) + (f.local ? ' (this page only)' : '') + '</span>'; }
function flagList(fs) { if (!fs.length) return emptyP('No flags on this entry.'); return table('resp', [['Flag'], ['Raised'], ['Category'], ['Status'], ['Response due']], fs.map(f => '<tr>' + td('Flag', esc(f.id), 'mono') + td('Raised', esc(day(f.raisedMs))) + td('Category', esc(f.categoryLabel) + '<br><span class="small dim">' + esc(f.note) + '</span>') + td('Status', flagStatus(f)) + td('Response due', esc(day(f.dueMs)) || '<span class="dim">Not set</span>') + '</tr>').join('')); }
const submitMode = () => { const s = (CFG.flags && CFG.flags.submit) || {}; return s.mode === 'github-issues' && /^[\w.-]+\/[\w.-]+$/.test(s.repository || '') ? 'github-issues' : s.mode === 'endpoint' && /^https?:\/\//i.test(s.url || '') ? 'endpoint' : s.mode === 'local' ? 'local' : 'none'; };
function flagIntro() {
  const tgt = M.targetDays ? ' ' + cap(ORG) + ' has ' + M.targetDays + ' working days to respond.' : '', m = submitMode();
  if (m === 'local') return 'Flags are public and numbered.' + esc(tgt) + ' On this site a flag you raise is held in this page only: it is not saved or sent anywhere, and it disappears when the page is reloaded.';
  if (m === 'github-issues') return 'Flags are public and numbered.' + esc(tgt) + ' Raising a flag opens a prefilled public issue on ' + esc(CFG.flags.submit.repository) + ' in a new tab; it is raised once you submit it there. The register on this site is updated when the data is next published.';
  if (m === 'endpoint') return 'Flags are public and numbered.' + esc(tgt) + ' Raising a flag sends it to the flag service for this site. The register here is updated when the data is next published.';
  return 'Flags are public and numbered.' + esc(tgt) + ' This site is not configured to accept new flags.';
}
const OUTCOME = { upheld: 'Upheld', partly_upheld: 'Partly upheld', not_upheld: 'Not upheld', withdrawn: 'Withdrawn by the person who raised it' };
const clip = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s; };
const elink = x => '<a class="mono" href="' + href('entry', x.id) + '">' + esc(x.id) + '</a>';
/* the redaction record on the subject that a redaction_lifted event answered */
function liftOf(ev) { const s = ev.subject; if (!s) return null; const r = s.redactions.filter(x => x.lifted && x.lifted.by === ev)[0]; return r ? r.lifted : null; }
/* one line saying what an event did, as plain text */
function eventLine(e) {
  const c = e.raw;
  if (e.event === 'evidence_added') { const n = Array.isArray(c.evidence) ? c.evidence.length : 0; return ': ' + n + ' ' + plural(n, 'document') + ' added'; }
  if (e.event === 'dispute_opened') return ': ' + clip(c.reason || 'dispute opened', 90);
  if (e.event === 'dispute_closed') return ': closed, ' + lc(OUTCOME[c.outcome] || c.outcome || 'outcome not stated');
  if (e.event === 'redaction_lifted') { const l = liftOf(e); return ': ' + (c.field || 'field') + ' revealed, ' + (l && l.ok ? 'matches the commitment' : 'DOES NOT MATCH the commitment'); }
  if (e.event === 'content_withdrawn') return ': ' + clip(c.reason || 'content withdrawn', 90);
  return '';
}
/* why an entry has the status it has; statuses are derived from the log, never stored */
function statusWhy(e) {
  const open = e.disputes.filter(d => !d.close)[0];
  if (open) return 'A dispute opened by ' + elink(open.open) + ' has not been closed.';
  if (e.stage === 'loss') return 'A loss is its own recorded fact.';
  if (e.stage === 'verification') return 'A verification entry is the independent party\'s own record.';
  if (e.stage === 'delivery') return e.status === 'verified' ? 'Verification entries cover the full amount.' : (e.verifiedAmt > 0 ? 'Verification entries cover ' + money(e.verifiedAmt) + ' of ' + money(e.amt) + ', so the rest is still a claim.' : 'No verification entry covers this delivery yet, so it is a claim by ' + esc(ORG) + '.');
  if (e.stage === 'disbursement') return M.isTransfer(e.line) ? (e.status === 'transit' ? 'Paid. No delivery has been recorded against this payment.' : 'Follows the deliveries recorded against this payment.') : (e.status === 'verified' ? 'Verification entries cover the full amount.' : 'Paid. Not covered in full by a verification entry.');
  return 'Given by the stage of the entry.';
}
function revealed(r) { return '<br><span class="small"><span class="st">' + OKI() + 'Revealed by ' + elink(r.lifted.by) + ' on ' + esc(r.lifted.by.recorded) + '. Matches the commitment made on ' + esc(r.made) + '.</span></span>'; }
function fieldCell(e, field, value, shown, none) {
  const rs = e.redactions.filter(r => r.field === field), ok = rs.filter(r => r.lifted && r.lifted.ok)[0], bad = rs.filter(r => r.lifted && !r.lifted.ok)[0], open = rs.filter(r => !r.lifted)[0];
  rs.forEach(r => { r.made = e.recorded; });
  if (bad) return (value ? shown : lockChip(bad)) + '<br><span class="chip bad wrapok">' + BADI() + 'A value published by ' + esc(bad.lifted.by.id) + ' DOES NOT MATCH the commitment made on ' + esc(e.recorded) + '. It is not shown as this entry\'s value.</span>';
  if (ok) return shown + revealed(ok);
  if (open) return (value ? shown + ' ' : '') + lockChip(open);
  return value ? shown : none;
}
function integrityPanel(e) {
  const d = e.dayRef;
  return '<section><h2>Integrity</h2><dl class="kv">' + (e.withdrawn ? '' : '<dt>Recorded in the log</dt><dd>' + esc(e.recorded) + '</dd>') + '<dt>Content hash</dt><dd class="mono">' + esc(e.contentHash) + '</dd><dt>Previous entry hash</dt><dd class="mono">' + esc(e.prev) + '</dd><dt>Entry hash</dt><dd class="mono">' + esc(e.hash) + '</dd><dt>Position in log</dt><dd>' + (e.seq + 1) + ' of ' + M.E.length + '</dd>' +
    (d ? '<dt>Signed root</dt><dd>Number ' + esc(d.seq) + ', ' + esc(d.date) + '. Leaf ' + (e.leaf + 1) + ' of ' + d.entries.length + '.</dd><dt>Root hash</dt><dd class="mono">' + esc(d.rootHash) + '</dd><dt>Root signature</dt><dd>' + cap(esc(ORG)) + ': ' + sigSlot(d, 'a') + '</dd>' : '<dt>Signed root</dt><dd><span class="chip warn wrapok">Not yet covered by a signed root</span></dd>') + '</dl>' +
    (e.withdrawn ? '' : '<details><summary>Canonical JSON that is hashed</summary><pre>' + esc(core.canonical(e.raw)) + '</pre><p class="small dim">content hash = SHA-256(this text). entry hash = SHA-256(previous entry hash + content hash). The text is the content of the entry with keys sorted and no whitespace; it holds no decimal numbers, only whole numbers and text.</p></details>') +
    (e.kind === 'transaction' ? '<label class="check"><input type="checkbox" id="tamper"> Simulate tampering: add ' + moneyFull(MU) + ' to the amount before recomputing</label>' : '') +
    '<div class="rowact"><button class="btn pri" type="button" data-act="verify" data-id="' + esc(e.id) + '">Verify in this browser</button></div><div id="vres" aria-live="polite"></div>' +
    '<p class="small dim">A matching hash proves this record has not changed since it was published. It does not prove the record was true when written. This check runs in code served by the same site as the data; the <a href="' + href('integrity') + '">standalone verifier</a> with keys from elsewhere is the stronger check.</p></section>';
}
function flagPanel(e) {
  const m = submitMode(), cats = (CFG.flags && Array.isArray(CFG.flags.categories)) ? CFG.flags.categories : [];
  const form = m === 'none' ? '' : '<div class="field mt8"><label for="fcat">What is the concern?</label><select id="fcat">' + cats.map(x => opt(x.key, x.label || x.key, '')).join('') + '</select></div>' +
    '<div class="field mt6"><label for="fnote">What should be checked? (public, at least 10 characters)</label><textarea id="fnote" maxlength="400" aria-describedby="ferr"></textarea></div><p id="ferr" class="small ferr" role="alert"></p>' +
    '<div class="rowact"><button class="btn" type="button" data-act="flag" data-id="' + esc(e.id) + '">' + (m === 'github-issues' ? 'Open a public issue for this flag' : m === 'endpoint' ? 'Send public flag' : 'Raise flag in this page') + '</button></div><div id="fres" aria-live="polite"></div>';
  return '<section><h2>Flag this entry</h2><p class="small dim">' + flagIntro() + '</p><div id="eflags">' + flagList(M.FLAGS.filter(f => f.entry === e.id)) + '</div>' + form + '</section>';
}
const back = () => '<p class="small"><a href="' + href('ledger') + '">Back to the ledger</a></p>';
function withdrawnView(e) {
  const w = e.withdrawnBy, c = w ? w.raw : {}, repl = c.replaced_by && M.BY[c.replaced_by];
  return back() + '<h1>Content withdrawn <span class="mono">' + esc(e.id) + '</span></h1>' +
    '<div class="note"><strong>The content of this entry has been taken down</strong>' + (w ? 'Withdrawn on ' + esc(w.recorded) + ' by ' + elink(w) + '. Reason given: ' + esc(String(c.reason || 'none stated').replace(/\.\s*$/, '')) + '.' : 'The file names withdrawal event ' + esc(e.env.withdrawn.by) + ', which is not in the log.') + (repl ? ' Re-issued as ' + elink(repl) + '.' : ' No replacement entry is named.') + '</div>' +
    '<div class="grid2"><section><h2>What can still be checked</h2><ul class="rules"><li>The entry keeps its id, its content hash, the hash of the entry before it and its own hash.</li><li>Its hash still recomputes from those values, and the next entry still commits to it, so the rest of the log is unaffected and the removal itself is visible to everyone.</li><li>Anyone who kept a copy of the original content can show it is the real one: it will hash to the content hash above.</li></ul>' +
    '<h3>What can no longer be checked here</h3><p class="small">What the entry said. Its amount is no longer counted in any total on this site. ' + (repl ? 'The replacement entry is counted instead.' : '') + '</p></section>' + integrityPanel(e) + '</div>' +
    '<div class="grid2">' + flagPanel(e) + '</div>';
}
function eventView(e) {
  const c = e.raw, s = e.subject, kv = [['Event', esc(kindLabel(e))], ['About', elink(s) + ' <span class="dim">' + esc(s.kind === 'transaction' ? lab('stage', s.stage) + ', ' + (cname(s.country) || s.donor || '') : kindLabel(s)) + '</span>'], ['Happened on', esc(e.date)], ['Recorded in the log', esc(e.recorded)]];
  let extra = '';
  if (e.event === 'dispute_opened') { const d = s.disputes.filter(x => x.open === e)[0]; kv.push(['Reason', esc(c.reason || 'Not stated')]); if (c.flag) kv.push(['Public flag', '<a href="' + href('flags') + '">' + esc(c.flag) + '</a>']); kv.push(['State', d && d.close ? 'Closed by ' + elink(d.close) + ': ' + esc(OUTCOME[d.close.raw.outcome] || d.close.raw.outcome || '') : '<span class="chip warn">Open</span> The entry it is about is shown as ' + esc(lc(lab('status', 'disputed'))) + ' until a closing event is recorded.']); }
  if (e.event === 'dispute_closed') { kv.push(['Outcome', esc(OUTCOME[c.outcome] || c.outcome || 'Not stated')]); if (c.dispute && M.BY[c.dispute]) kv.push(['Closes', elink(M.BY[c.dispute])]); if (c.correction && M.BY[c.correction]) kv.push(['Correction entry', elink(M.BY[c.correction])]); if (c.note) kv.push(['Note', esc(c.note)]); }
  if (e.event === 'content_withdrawn') { kv.push(['Reason', esc(c.reason || 'Not stated')]); if (c.replaced_by && M.BY[c.replaced_by]) kv.push(['Re-issued as', elink(M.BY[c.replaced_by])]); }
  if (e.event === 'redaction_lifted') {
    const l = liftOf(e), r = s.redactions.filter(x => x.lifted && x.lifted.by === e)[0];
    kv.push(['Field revealed', esc(c.field)], ['Value', esc(typeof c.value === 'string' ? c.value : JSON.stringify(c.value))], ['Salt', '<span class="mono">' + esc(c.salt) + '</span>'], ['Commitment in ' + esc(s.id), r && r.commitment ? '<span class="mono">' + esc(r.commitment) + '</span>' : 'None']);
    extra = l && l.ok ? '<div class="result ok"><p class="verdict">' + OKI() + 'Matches the commitment made on ' + esc(s.recorded) + '.</p><p class="small">SHA-256(salt + "|" + field + "|" + value) equals the commitment published in ' + esc(s.id) + ' when the value was withheld. The value revealed now is the value that was held back then.</p></div>'
      : '<div class="result bad"><p class="verdict">' + BADI() + 'DOES NOT MATCH the commitment made on ' + esc(s.recorded) + '.</p><p class="small">' + (l && l.known ? 'The value and salt published here do not hash to the commitment in ' + esc(s.id) + '. Either this is not the value that was withheld, or the commitment was wrong.' : esc(s.id) + ' made no commitment for this field, so the value cannot be checked.') + ' The site does not show this value on the entry.</p></div>';
  }
  if (e.event === 'evidence_added') extra = evidenceTable((Array.isArray(c.evidence) ? c.evidence : []).map(d => ({ doc: d, by: null })));
  return back() + '<h1>' + esc(kindLabel(e)) + ' <span class="mono">' + esc(e.id) + '</span></h1><p class="lede">An event is an entry in the same log as the transactions. It records something that happened to an earlier entry, which itself is never edited.</p>' +
    '<div class="grid2"><section><h2>Record</h2><dl class="kv">' + kv.map(x => '<dt>' + x[0] + '</dt><dd>' + x[1] + '</dd>').join('') + '</dl>' + extra + '</section>' + integrityPanel(e) + '</div><div class="grid2">' + flagPanel(e) + '</div>';
}
function evidenceTable(list) {
  return table('resp', [['Document'], ['Issued by'], ['Date'], ['Document hash (SHA-256)'], ['Availability']], list.map(x => { const v = x.doc, u = safeUrl(v.public_url); return '<tr>' + td('Document', esc(v.type) + ' <span class="dim mono">' + esc(v.id) + '</span>' + (x.by ? '<br><span class="small dim">Added later by ' + elink(x.by) + ' on ' + esc(x.by.recorded) + '</span>' : '')) + td('Issued by', esc(v.issued_by || '')) + td('Date', esc(v.date || '')) + '<td data-l="Document hash" class="mono" title="' + esc(v.document_hash) + '">' + esc(String(v.document_hash || '').slice(0, 24)) + '...</td>' + td('Availability', v.withheld_reason ? '<span class="chip lock">' + LOCK + ' ' + esc(v.withheld_reason) + '</span>' : u ? '<a href="' + esc(u) + '" rel="noopener">Public document</a>' : '<span class="dim small">Hash published. No public file is linked in this dataset.</span>') + '</tr>'; }).join(''));
}
VIEWS.entry = function (id) {
  const e = M.BY[id]; if (!e) return '<h1>Entry not found</h1><p>There is no entry ' + esc(id || '') + ' in the log. <a href="#/ledger">Back to the ledger</a></p>';
  if (e.withdrawn) return withdrawnView(e);
  if (e.kind === 'event') return eventView(e);
  const r = e.raw, anc = ancestors(e), des = descendants(e), c = M.CB[e.country], cors = e.corrections, coarse = /^\d{4}-\d{2}$/.test(r.occurred_on || '');
  const kv = [['Occurred', fieldCell(e, 'occurred_on', e.date, esc(e.date) + (coarse && e.date === r.occurred_on ? ' <span class="dim">(month only)</span>' : ''), 'Not stated')],
    ['Recorded in the log', esc(e.recorded) + (e.recordedLate ? ' <span class="chip wrapok">Recorded ' + e.recordedLate + ' ' + plural(e.recordedLate, 'day') + ' after it occurred</span>' : '')],
    ['Stage', esc(lab('stage', e.stage))], ['Status', st(e.status) + (e.late ? ' <span class="chip warn">Paid or due ' + e.late + ' days late</span>' : '') + '<br><span class="small dim">Derived from the log, not stored. ' + statusWhy(e) + '</span>'],
    ['Amount', moneyExact(e.amt) + (r.original_currency && r.original_currency !== M.cur.code ? ' <span class="dim">(originally ' + esc(r.original_currency) + ' ' + esc(num(r.original_amount / MU)) + ' at a rate of ' + esc(r.fx_rate) + ')</span>' : '')],
    ['Budget line', e.line ? esc(lab('line', e.line)) : 'Pooled, not yet assigned to a line'], ['Programme or sub-category', esc(e.sub || 'Not applicable')],
    ['Country', c ? esc(c.name) + (c.region ? ', ' + esc(lab('region', c.region)) : '') : esc(e.donor || 'Not applicable')], ['Region within country', fieldCell(e, 'admin1_region', e.admin1, esc(e.admin1 || ''), 'Not applicable')],
    ['Modality', e.modality ? esc(lab('modality', e.modality)) : 'Not applicable'], ['Counterparty category', esc(e.cat)], ['Counterparty name', fieldCell(e, 'counterparty_name', e.name, esc(e.name || '') + synth(), 'Not applicable')]];
  if (r.payment_due) kv.push(['Payment due', esc(r.payment_due)]);
  if (r.people_per_month != null) kv.push(['People reached', num(r.people_per_month) + ' per month' + (r.months_covered ? ' over ' + r.months_covered + ' ' + plural(r.months_covered, 'month') : '') + ' (aggregate, claimed)']);
  if (r.transfer_value != null) kv.push(['Value in recipients\' hands', moneyFull(r.transfer_value) + ' (' + pct(r.transfer_value, e.amt) + ')'], ['Cost of getting it there', moneyFull(e.amt - r.transfer_value) + ' (' + pct(e.amt - r.transfer_value, e.amt) + ')']);
  if (e.stage === 'loss') kv.push(['Loss reason', fieldCell(e, 'loss_reason', e.lossReason, esc(e.lossReason || ''), 'Not stated')]);
  if (e.corrects) kv.push(['Corrects', elink(e.corrects)]);
  if (r.replaces && M.BY[r.replaces]) kv.push(['Replaces', elink(M.BY[r.replaces]) + ' <span class="dim">(content withdrawn)</span>']);
  if (r.note) kv.push(['Note', esc(r.note)]);
  const shownDes = des.slice(0, 14);
  const funded = e.links.length > 1 || e.stage === 'allocation' ? '<p class="small dim">Drawn from ' + e.links.map(l => money(l.amt) + ' of ' + elink(l.p) + (l.p.donor ? ' (' + esc(l.p.donor) + (l.p.raw.tranche ? ', tranche ' + esc(l.p.raw.tranche) : '') + ')' : '')).join(' and ') + '. The link amounts add up to this entry\'s amount, so nothing is counted twice.</p>' : '';
  const reds = e.redactions.map(x => { const ru = x.code ? rule(x.code) : null, lf = x.lifted; return '<div class="note"><span class="chip lock">' + LOCK + ' ' + esc(x.field) + '</span> <strong class="inl">' + esc(x.code || '') + '</strong>' + (lf ? (lf.ok ? ' <span class="chip">Lifted</span>' : ' <span class="chip bad">Reveal does not match</span>') : '') + '<br>' + (ru ? esc(ru.reason) : '<span class="dim">This code is not in the published rule catalogue.</span>') +
    '<br><span class="small dim">' + (lf ? (lf.ok ? 'Revealed by ' + elink(lf.by) + ' on ' + esc(lf.by.recorded) + ' and checked against the commitment.' : 'A value published by ' + elink(lf.by) + ' does not match the commitment.') : 'Next review: ' + esc(x.review_date || (ru && ru.review) || 'Not stated')) + '</span>' +
    '<br><span class="small dim">' + (x.commitment ? 'Commitment to the withheld value, made ' + esc(e.recorded) + ': <span class="mono">' + esc(x.commitment) + '</span>' : 'No commitment: this rule covers data the ledger never holds, so there is no single value to reveal.') + '</span></div>'; }).join('');
  const evs = e.events.map(x => '<li><span class="stg">' + esc(kindLabel(x)) + ', recorded ' + esc(x.recorded) + '</span>' + elink(x) + '<span class="small dim">' + esc(eventLine(x)) + '</span></li>').join('');
  return back() + '<h1>' + esc(lab('stage', e.stage)) + ' <span class="mono">' + esc(e.id) + '</span></h1><p class="lede"><strong class="big">' + moneyFull(e.amt) + '</strong> &nbsp;' + st(e.status) + '</p>' +
    '<div class="grid2"><section><h2>Record</h2><dl class="kv">' + kv.map(x => '<dt>' + x[0] + '</dt><dd>' + x[1] + '</dd>').join('') + '</dl>' +
    '<h3>Since it was recorded</h3>' + (evs ? '<p class="small dim">This entry has not been edited. These later entries in the log are about it.</p><ol class="tl">' + evs + '</ol>' : emptyP('No later event in the log is about this entry.')) +
    '<h3>Withheld fields</h3>' + (reds ? '<p class="small dim">A withheld field is shown as withheld, with the rule that applies and when it is next reviewed.</p>' + reds : emptyP('Nothing is withheld on this entry.')) +
    '<h3>Corrections</h3>' + (cors.length ? cors.map(x => '<p>Amended by ' + elink(x) + ' on ' + esc(x.recorded) + ' (' + money(x.amt) + '). This entry is unchanged.</p>').join('') : emptyP('No later entry amends this one.')) + '</section>' +
    '<section><h2>Trace: where it came from, where it went</h2>' + funded + '<ol class="tl">' + anc.map(x => tlItem(x)).join('') + tlItem(e, true) + shownDes.map(x => tlItem(x)).join('') + '</ol>' +
    (des.length > shownDes.length ? '<p class="small">' + (des.length - shownDes.length) + ' more downstream entries. <a href="' + href('ledger', null, { under: e.id }) + '">Open all ' + des.length + ' in the ledger</a></p>' : '') + (!des.length ? emptyP('Nothing downstream yet. This money has not moved past this stage.') : '') + (!anc.length && e.stage !== 'pledge' ? emptyP('No upstream entry is linked to this one.') : '') +
    '<p class="small dim">Attribution method: pooled funds are attributed pro rata by tranche, and every link between entries carries the amount it accounts for. A trace shows which receipts funded an allocation; it does not claim a specific banknote travelled this path.</p></section></div>' +
    '<h2>Evidence</h2>' + (e.evidence.length ? evidenceTable(e.evidence) : '<div class="note"><strong>No evidence attached yet</strong>This entry rests on the assertion of ' + esc(ORG) + ' alone and is counted as such in the headline.</div>') +
    '<div class="grid2">' + integrityPanel(e) + flagPanel(e) + '</div>';
};
const viaText = v => v === 'webcrypto' ? 'WebCrypto (crypto.subtle)' : 'built-in JavaScript SHA-256 (WebCrypto not available here)';
ACT.verify = async function (el) {
  const e = M.BY[el.getAttribute('data-id')], tamEl = $('tamper'), tam = !!(tamEl && tamEl.checked), out = $('vres'), t0 = Date.now(); out.innerHTML = '<div class="result">Recomputing...</div>';
  try {
    const content = e.withdrawn ? null : (tam ? Object.assign({}, e.raw, { amount: e.raw.amount + MU }) : e.raw);
    const ch = content ? await core.sha256Async(core.canonical(content)) : null, chHex = ch ? ch.hex : e.contentHash;
    const r = await core.sha256Async(e.prev + chHex), okC = !ch || ch.hex === e.contentHash, okH = r.hex === e.hash, ok = okC && okH, d = e.dayRef, nx = M.E[e.seq + 1], pv = M.E[e.seq - 1];
    const okPrev = pv ? pv.hash === e.prev : e.prev === core.GENESIS;
    let rootLine = 'This entry is not yet covered by a signed root.', sigLine = '';
    if (d) {
      if (!d.levels) d.levels = core.merkleLevels(d.entries.map(x => x.hash));
      const proof = core.merkleProof(d.levels, e.leaf), root = await core.foldProof(r.hex, proof), rh = core.rootHash(M.ledgerId, d.raw) === d.rootHash;
      rootLine = root === d.root ? 'Match. A Merkle proof of ' + proof.length + ' ' + plural(proof.length, 'step') + ' leads to the entries root of signed root ' + esc(d.seq) + ' (' + esc(d.date) + ')' + (rh ? ', and that root\'s hash recomputes.' : ', but that root\'s own hash does NOT recompute.') : 'Mismatch. The proof does not lead to the entries root signed for ' + esc(d.date) + '.';
      sigLine = '<dt>Root signature</dt><dd>' + sigBadge(await sigCheck(d, d.raw.agency_signature, 'agency'), 'agency') + '</dd>';
    }
    const verdict = e.withdrawn ? (okH && okPrev ? OKI() + 'The chain link holds. The content is withdrawn, so only the link can be checked.' : BADI() + 'Mismatch. The published hashes of this withdrawn entry do not link into the chain.')
      : (ok ? OKI() + 'Match. The recomputed hashes equal the published hashes.' : BADI() + 'Mismatch. This content does not produce the published hash.');
    out.innerHTML = '<div class="result ' + (ok && okPrev ? 'ok' : 'bad') + '"><p class="verdict">' + verdict + '</p>' +
      '<dl class="kv">' + (ch ? '<dt>Content hash, recomputed</dt><dd class="mono">' + esc(ch.hex) + '</dd><dt>Content hash, published</dt><dd class="mono">' + esc(e.contentHash) + '</dd>' : '<dt>Content hash</dt><dd>Published value used as it stands. There is no content to recompute it from.</dd>') +
      '<dt>Entry hash, recomputed</dt><dd class="mono">' + esc(r.hex) + '</dd><dt>Entry hash, published</dt><dd class="mono">' + esc(e.hash) + '</dd><dt>Signed root</dt><dd>' + rootLine + '</dd>' + sigLine +
      '<dt>Chain</dt><dd>' + (okPrev ? (pv ? 'Commits to the entry before it, ' + esc(pv.id) + '. ' : 'First entry in the log. ') : 'Does NOT commit to the entry before it. The chain is broken here. ') + (nx ? 'Next entry ' + esc(nx.id) + (nx.prev === e.hash ? ' commits to the published hash' + (ok ? '.' : ', so it would break too.') : ' does NOT commit to the published hash. The chain is broken here.') : 'This is the latest entry in the log.') + '</dd><dt>Computed with</dt><dd>' + viaText(r.via) + ', ' + (Date.now() - t0) + ' ms</dd></dl>' +
      (tam ? '<p class="small">You added ' + moneyFull(MU) + ' to the amount before recomputing, so the hash no longer matches. Any edit to a published entry, however small, would show up like this to anyone who checks.</p>' : '') + '</div>';
  } catch (err) { out.innerHTML = '<div class="result bad"><p class="verdict">Could not compute a hash in this browser.</p><p class="small">' + esc(err && err.message ? err.message : '') + ' Try a current browser, or download the log and run the open-source verifier.</p></div>'; }
};
function nextLocalFlagId() { const last = M.FLAGS.length ? String(M.FLAGS[M.FLAGS.length - 1].id) : '', m = /^(.*?)(\d+)$/.exec(last); return m ? m[1] + String(+m[2] + 1).padStart(m[2].length, '0') : 'LOCAL-' + (M.FLAGS.length + 1); }
ACT.flag = async function (el) {
  const id = el.getAttribute('data-id'), e = M.BY[id], note = $('fnote').value.trim(), cat = $('fcat').value, res = $('fres'), m = submitMode(), s = CFG.flags.submit;
  if (note.length < 10) { $('ferr').textContent = 'Add a short description of what should be checked (at least 10 characters).'; $('fnote').focus(); return; }
  $('ferr').textContent = '';
  const catLabel = ((CFG.flags.categories || []).filter(x => x.key === cat)[0] || {}).label || cat;
  if (m === 'local') {
    const open = (CFG.flags.statuses || []).filter(x => x.state === 'open')[0];
    const f = M.makeFlag({ id: nextLocalFlagId(), entry_id: id, raised_at: M.asOf, category: cat, note: note, status: open ? open.key : 'open', local: true });
    M.FLAGS.push(f); $('fnote').value = ''; $('eflags').innerHTML = flagList(M.FLAGS.filter(x => x.entry === id));
    toast(f.id + ' is now in the register in this page' + (f.dueMs ? ', with a response due by ' + day(f.dueMs) : '') + '. It is not saved and has not been sent to anyone.');
  } else if (m === 'github-issues') {
    const body = 'Entry: ' + id + '\nEntry hash: ' + e.hash + '\nCategory: ' + catLabel + ' (' + cat + ')\n\nWhat should be checked:\n' + note + '\n\nLink: ' + location.href.split('#')[0] + '#/entry/' + encodeURIComponent(id);
    const url = 'https://github.com/' + s.repository + '/issues/new?title=' + encodeURIComponent('Flag on ' + id + ': ' + catLabel) + '&body=' + encodeURIComponent(body) + (Array.isArray(s.labels) && s.labels.length ? '&labels=' + encodeURIComponent(s.labels.join(',')) : '');
    let w = null; try { w = window.open(url, '_blank', 'noopener'); } catch (err) { /* blocked */ }
    res.innerHTML = '<div class="result"><p class="verdict">A prefilled issue ' + (w === null ? 'is ready' : 'has been opened in a new tab') + '.</p><p class="small">The flag is not raised until you submit the issue on ' + esc(s.repository) + '. <a href="' + esc(url) + '" target="_blank" rel="noopener">Open the prefilled issue</a></p></div>';
  } else if (m === 'endpoint') {
    el.disabled = true; res.innerHTML = '<div class="result">Sending...</div>';
    try {
      const r = await fetch(s.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ entry_id: id, entry_hash: e.hash, category: cat, note: note, raised_at: new Date().toISOString() }) });
      if (!r.ok) throw new Error('the service answered ' + r.status);
      let ref = ''; try { const j = await r.json(); if (j && (j.id || j.reference)) ref = ' Reference: ' + (j.id || j.reference) + '.'; } catch (err) { /* no body */ }
      $('fnote').value = ''; res.innerHTML = '<div class="result ok"><p class="verdict">' + OKI() + 'Flag sent.</p><p class="small">' + esc(ref) + ' It will appear in the register when the data is next published.</p></div>';
    } catch (err) { res.innerHTML = '<div class="result bad"><p class="verdict">' + BADI() + 'The flag could not be sent.</p><p class="small">' + esc(err && err.message ? cap(err.message) + '.' : '') + ' Your text is still in the box above. Nothing has been recorded.</p></div>'; }
    el.disabled = false;
  }
};

/* ================= 5. Country page ================= */
const chg = (b, l) => b == null || l == null ? 'Not published' : b ? ((l > b ? 'Up ' : l < b ? 'Down ' : 'No change ') + (l === b ? '' : Math.abs(100 * (l - b) / b).toFixed(1) + '%')) : (l ? 'New' : 'None recorded');
VIEWS.country = function (code) {
  if (!M.C.length) return '<h1>Countries</h1><div class="tblwrap"><p class="empty">The plan file lists no countries.</p></div>';
  const dc = CFG.site.default_country, c = (M.CB[code] && !M.CB[code].global) ? M.CB[code] : (M.CB[dc] && !M.CB[dc].global ? M.CB[dc] : M.C[0]), a = cAgg(M, c.code), n = M.C.length, prev = M.C[(c.i + n - 1) % n], next = M.C[(c.i + 1) % n], o = M.OUT[c.code] || null;
  const rowsDef = []; const rowFor = (line, mod) => { let x = rowsDef.filter(y => y.line === line && y.mod === mod)[0]; if (!x) { x = { line: line, mod: mod, plan: 0 }; rowsDef.push(x); } return x; };
  c.rows.forEach(r => { rowFor(r.line, r.modality).plan += r.amt; }); a.A.forEach(al => rowFor(al.line, al.modality));
  const mx = Math.max.apply(null, rowsDef.map(r => r.plan).concat([1]));
  const mrows = rowsDef.map(r => {
    const A = a.A.filter(x => x.line === r.line && x.modality === r.mod), tr = M.isTransfer(r.line), al = sum(A, x => x.amt), db = sum(A, x => x.disb), dv = tr ? sum(A, x => x.delivered) : null, vr = sum(A, x => x.b.verified);
    return '<tr>' + td('Modality', esc(tr ? lab('modality', r.mod) : lab('line', r.line))) + td('Plan', money(r.plan), 'r') + td('Allocated', money(al), 'r') + td('Paid', money(db), 'r') + td('Delivered', dv == null ? '<span class="dim">Not applicable</span>' : money(dv), 'r') + td('Verified', money(vr), 'r') + td('Plan, paid, delivered', tri(r.plan, db, dv, mx), 'barcell') + '</tr>';
  }).join('');
  const planCpm = c.cpy != null ? c.cpy / M.duration : null, cmx = Math.max(a.cpm || 0, planCpm || 0, M.medCpm) * 1.05, ratio = c.cpy != null && M.medCpy ? c.cpy / M.medCpy : null;
  const tags = c.tags.map(t => lab('tag', t)).join(', '), es = M.E.filter(e => e.country === c.code), ser = countrySeries(M, c.code), labs = monthLabels();
  const phases = o && Array.isArray(o.phases) ? o.phases : [], imx = Math.max.apply(null, phases.map(p => Math.max(p.baseline || 0, p.latest || 0)).concat([1]));
  const tgt = phases.filter(p => p.in_target), tb = sum(tgt, p => p.baseline || 0), tl = sum(tgt, p => p.latest || 0);
  const pipe = o && Array.isArray(o.pipeline) ? o.pipeline : [], pmx = Math.max.apply(null, pipe.map(p => p.value || 0).concat([1]));
  const fl = M.FLAGS.filter(f => M.BY[f.entry] && M.BY[f.entry].country === c.code), iss = es.filter(e => e.kind === 'transaction').filter(e => e.status === 'disputed' || e.status === 'writtenoff' || e.late);
  const pin = (CFG.labels && CFG.labels.people_in_need) || 'People in need (target)', tpop = (CFG.labels && CFG.labels.target_population) || 'Target population';
  const mN = Math.min(M.monthsElapsed, M.duration);
  return '<h1>' + esc(c.name) + '</h1><p class="lede">' + (c.region ? esc(lab('region', c.region)) + '. ' : '') + (tags ? 'Context recorded by the country office: ' + esc(tags) + '.' : 'No special access or supply context recorded.') + (c.planNote ? ' ' + esc(c.planNote) : '') + '</p>' +
    '<div class="controls"><div class="field" data-style="grid-column:span 2"><label for="csw">Switch country</label><select id="csw" data-chg="csw">' + countryOpts(c.code) + '</select></div>' + (n > 1 ? '<a class="btn" href="' + href('country', prev.code) + '">Previous: ' + esc(prev.name) + '</a><a class="btn" href="' + href('country', next.code) + '">Next: ' + esc(next.name) + '</a>' : '') + '</div>' +
    '<dl class="strip"><div><dt>' + esc(pin) + '</dt><dd>' + ppl(c.people) + '<small>' + num(c.people) + ' at baseline</small></dd></div><div><dt>Planned full cost</dt><dd>' + money(c.full) + '<small>' + (c.shared > 0 ? 'includes ' + money(c.shared) + ' attributed share of costs that are not spent in country' : 'as published in the plan') + '</small></dd></div>' +
    '<div><dt>Allocated so far</dt><dd>' + money(a.amt) + '<small>' + pct(a.amt, c.inCountry) + ' of the in-country plan</small></dd></div><div><dt>People reached, monthly average</dt><dd>' + ppl(a.reached) + '<small>' + pct(a.reached, c.people) + ' of target, claimed</small></dd></div>' +
    '<div><dt>Lost, disputed or late</dt><dd>' + money(a.wo + a.disputed + a.late) + '<small>' + money(a.wo) + ' lost, ' + money(a.disputed) + ' disputed, ' + money(a.late) + ' late</small></dd></div></dl>' +
    '<h2>Plan, paid and delivered by modality</h2>' + (rowsDef.length ? table('resp', [['Modality'], ['Plan (' + M.duration + ' months)', 1], ['Allocated', 1], ['Paid', 1], ['Delivered', 1], ['Verified', 1], ['Plan, paid, delivered']], mrows) : '<div class="tblwrap"><p class="empty">No plan rows or allocations for this country.</p></div>') +
    '<p class="small dim">Bars, top to bottom: ' + swIcon('planned') + ' plan, ' + swIconStyle(swStyle('solid', 'slate')) + ' paid, ' + swIconStyle(swStyle('ink')) + ' delivered. At month ' + mN + ' of ' + M.duration + ', spending in line with the plan would be about ' + Math.round(100 * mN / M.duration) + '% of plan. <a href="' + href('ledger', null, { country: c.code }) + '">Open ' + es.length + ' ' + plural(es.length, 'entry', 'entries') + ' for ' + esc(c.name) + '</a></p>' +
    '<h2>Cost per person</h2>' + table('', [['Measure, per person per month'], ['Value', 1], ['Compared']],
      '<tr><td>' + esc(c.name) + ', actual full cost per person reached</td><td class="r"><strong>' + (a.cpm ? moneyUnit(a.cpm) : 'No deliveries yet') + '</strong></td><td class="barcell">' + hbar(a.cpm || 0, cmx, 'k', M.medCpm || null) + '</td></tr>' +
      '<tr><td>' + esc(c.name) + ', plan</td><td class="r">' + (planCpm != null ? moneyUnit(planCpm) : 'n/a') + '</td><td class="barcell">' + hbar(planCpm || 0, cmx, '', M.medCpm || null) + '</td></tr>' +
      '<tr><td>Portfolio median, actual</td><td class="r">' + (M.medCpm ? moneyUnit(M.medCpm) : 'No deliveries yet') + '</td><td class="barcell">' + hbar(M.medCpm, cmx, '', M.medCpm || null) + '</td></tr>') +
    (ratio != null ? '<div class="note"><strong>Why this figure is ' + (ratio > 1.25 ? 'above' : ratio < .8 ? 'below' : 'near') + ' the median</strong>Planned cost per person over the appeal period is ' + moneyFull(Math.round(c.cpy)) + ', ' + ratio.toFixed(1) + ' times the portfolio median of ' + moneyFull(Math.round(M.medCpy)) + '. ' + esc(c.ctx || (tags ? 'Recorded factors: ' + tags + '.' : 'No unusual cost factors recorded.')) + ' Cost per person reflects ration size and months covered as much as efficiency. A low figure can mean people received less, not that delivery was cheaper.</div>' : '') +
    '<div class="grid2"><section><h2>Food security phase, baseline and latest</h2>' + (phases.length ? table('resp', [[esc((CFG.labels && CFG.labels.phase_scale) || 'Phase')], ['Baseline', 1], ['Latest', 1], ['Change'], ['Baseline over latest']], phases.map(p => '<tr>' + td('Phase', esc(p.label)) + td('Baseline', p.baseline == null ? 'n/a' : num(p.baseline), 'r') + td('Latest', p.latest == null ? 'n/a' : num(p.latest), 'r') + td('Change', chg(p.baseline, p.latest)) + td('Baseline over latest', hbar(p.baseline || 0, imx) + '<span data-style="display:block;height:3px"></span>' + hbar(p.latest || 0, imx, 'k'), 'barcell') + '</tr>').join('')) + (M.outNotes.phase_note ? '<p class="small dim">' + esc(M.outNotes.phase_note) + '</p>' : '') : '<div class="tblwrap"><p class="empty">No food-security phase figures are published for this country.</p></div>') + '</section>' +
    '<section><h2>Paid out per month</h2>' + (sum(ser.spend) > 0 ? colChart(ser.spend, labs, money, 'Paid out per month in ' + c.name) : '<div class="tblwrap"><p class="empty">No payments recorded for this country yet.</p></div>') + '</section></div>' +
    '<h2>Commodity pipeline</h2>' + (pipe.length ? table('resp', [['Stage'], ['Tonnes', 1], ['Value', 1], ['Share']], pipe.map(p => '<tr>' + td('Stage', '<span class="st">' + (V.status.has(p.status) ? swIcon(p.status) : '') + esc(p.label) + '</span>' + (p.note ? '<br><span class="small dim">' + esc(p.note) + '</span>' : '')) + td('Tonnes', p.tonnes == null ? 'n/a' : num(p.tonnes), 'r') + td('Value', p.value == null ? 'n/a' : money(p.value), 'r') + td('Share', hbar(p.value || 0, pmx, p.status === 'writtenoff' ? '' : 'k'), 'barcell') + '</tr>').join('')) + (M.outNotes.pipeline_note ? '<p class="small dim">' + esc(M.outNotes.pipeline_note) + '</p>' : '') : '<div class="tblwrap"><p class="empty">No pipeline figures are published for this country.</p></div>') +
    '<h2>Outcomes</h2><div class="grid2"><section><h3>People reached per month</h3>' + (sum(ser.reach) > 0 ? colChart(ser.reach, labs, ppl, 'People reached per month in ' + c.name, 'ink') : '<div class="tblwrap"><p class="empty">No deliveries with people reached are recorded for this country yet.</p></div>') + '</section><section><dl class="kv"><dt>Ration or transfer adequacy</dt><dd>' + (o && o.adequacy_pct != null ? '<strong>' + esc(o.adequacy_pct) + '%</strong> of the planned ration actually delivered' + (o.adequacy_pct < 75 ? '. People reached are receiving reduced rations.' : '') : '<span class="dim">Not published</span>') + '</dd><dt>Pipeline breaks</dt><dd>' + (o && o.pipeline_breaks != null ? '<strong>' + esc(o.pipeline_breaks) + '</strong> in ' + M.monthsElapsed + ' ' + plural(M.monthsElapsed, 'month') : '<span class="dim">Not published</span>') + '</dd><dt>' + esc(tpop) + '</dt><dd>' + (tgt.length ? chg(tb, tl) + ' since baseline' : '<span class="dim">Not published</span>') + '</dd></dl>' +
    '<div class="note"><strong>What can and cannot be attributed</strong>A change in these figures reflects many things besides this funding, including events on the ground and other assistance. They sit beside the spending; they are not a measure of what the spending caused.</div></section></div>' +
    '<h2>Open issues and disputes</h2>' + (fl.length ? flagList(fl) : emptyP('No public flags for this country.')) + (iss.length ? table('resp', [['Entry'], ['Stage'], ['Amount', 1], ['Issue']], iss.slice(0, 12).map(e => '<tr class="click" data-href="' + href('entry', e.id) + '">' + td('Entry', '<a class="mono" href="' + href('entry', e.id) + '">' + esc(e.id) + '</a>') + td('Stage', esc(lab('stage', e.stage))) + td('Amount', money(e.amt), 'r') + td('Issue', (e.late ? '<span class="chip warn">Late ' + e.late + ' d</span> ' : '') + (e.status === 'disputed' || e.status === 'writtenoff' ? st(e.status) : '') + (e.lossReason ? ' <span class="dim small">' + esc(e.lossReason) + '</span>' : '')) + '</tr>').join('')) + (iss.length > 12 ? '<p class="small"><a href="' + href('ledger', null, { country: c.code }) + '">' + (iss.length - 12) + ' more in the ledger</a></p>' : '') : emptyP('No late, disputed or written-off entries for this country.'));
};
CHG.csw = function (el) { go('country', el.value); };

/* ================= 6. Overhead ================= */
let OH_ALL = false;
VIEWS.overhead = function () {
  const OL = M.overheadLines, O = CFG.overhead || {};
  if (!OL.length) return '<h1>Overhead, stated plainly</h1><div class="tblwrap"><p class="empty">No budget line is marked as overhead in the configuration, so there is nothing to show here.</p></div>';
  const oh = M.allocs.filter(a => !a.transfer), tot = sum(M.allocs, a => a.disb), ohd = sum(oh, a => a.disb), rec = sum(M.receipts, r => r.amt), ohPlan = sum(OL, k => M.linePlan[k] || 0);
  const lrow = k => { const A = oh.filter(a => a.line === k); return '<tr>' + td('Line', esc(lab('line', k))) + td('Plan', money(M.linePlan[k] || 0), 'r') + td('Share of appeal', pct(M.linePlan[k] || 0, M.sought), 'r') + td('Allocated', money(sum(A, a => a.amt)), 'r') + td('Under contract', money(sum(A, a => a.committed)), 'r') + td('Paid', '<strong>' + money(sum(A, a => a.disb)) + '</strong>', 'r') + td('Audit sampled', money(sum(A, a => a.b.verified)), 'r') + '</tr>'; };
  const lineSection = k => {
    const planned = M.PLAN.filter(p => p.line === k && p.sub), subs = new Map();
    const get = s => { if (!subs.has(s)) subs.set(s, { name: s, plan: null, al: 0, c: 0, d: 0, note: '', hi: false }); return subs.get(s); };
    planned.forEach(p => { const s = get(p.sub); s.plan = (s.plan || 0) + p.amt; if (p.note) s.note = p.note; if (p.raw.highlight) s.hi = true; });
    M.E.forEach(e => { if (e.line !== k || !e.sub) return; const s = get(e.sub); if (e.stage === 'allocation') s.al += e.amt; if (e.stage === 'commitment') s.c += e.amt; if (e.stage === 'disbursement') s.d += e.amt; });
    const hasPlan = planned.length > 0, list = Array.from(subs.values()); if (!hasPlan) list.sort((x, y) => y.d - x.d);
    const paid = sum(list, s => s.d), smx = Math.max.apply(null, list.map(s => Math.max(s.plan || 0, s.c)).concat([1])), l = V.line.get(k);
    const name = s => (s.hi ? '<strong>' + esc(s.name) + '</strong>' : esc(s.name)) + (s.note ? '<br><span class="small dim">' + esc(s.note) + '</span>' : '');
    const body = !list.length ? '<div class="tblwrap"><p class="empty">No sub-categories are recorded on this line yet.</p></div>'
      : hasPlan ? table('resp', [['Sub-category'], ['Plan', 1], ['Allocated', 1], ['Under contract', 1], ['Paid', 1], ['Plan and paid']], list.map(s => '<tr>' + td('Sub-category', name(s)) + td('Plan', s.plan == null ? '<span class="dim">None</span>' : money(s.plan), 'r') + td('Allocated', money(s.al), 'r') + td('Under contract', money(s.c), 'r') + td('Paid', '<strong>' + money(s.d) + '</strong>', 'r') + td('Plan and paid', tri(s.plan || 0, s.d, null, smx), 'barcell') + '</tr>').join(''))
        : table('resp', [['Sub-category'], ['Under contract', 1], ['Paid', 1], ['Share of line paid', 1], ['Contract and paid']], list.map(s => '<tr>' + td('Sub-category', name(s)) + td('Under contract', money(s.c), 'r') + td('Paid', '<strong>' + money(s.d) + '</strong>', 'r') + td('Share of line paid', pct(s.d, paid), 'r') + td('Contract and paid', tri(s.c, s.d, null, smx), 'barcell') + '</tr>').join(''));
    return '<h2>' + esc(lab('line', k)) + ', ' + money(M.linePlan[k] || 0) + ', by sub-category</h2>' + body + (l && l.note ? '<p class="small dim">' + esc(l.note) + '</p>' : '');
  };
  const cr = M.C.map(c => { const a = cAgg(M, c.code); return { c: c, oh: a.ohDisb, all: a.disb, r: a.disb ? a.ohDisb / a.disb : 0 }; }).filter(x => x.all > 0).sort((x, y) => y.r - x.r), pr = sum(cr, x => x.all) ? sum(cr, x => x.oh) / sum(cr, x => x.all) : 0, rmx = Math.max.apply(null, cr.map(x => x.r).concat([.01]));
  const list = OH_ALL ? cr : cr.slice(0, 12), n = M.monthsElapsed, mo = new Array(n).fill(0), mt = new Array(n).fill(0);
  M.E.forEach(e => { if (e.stage !== 'disbursement' || e.ms == null) return; const m = M.mi(e); mt[m] += e.amt; if (e.line && !M.isTransfer(e.line)) mo[m] += e.amt; });
  const rules = Array.isArray(O.classification_rules) ? O.classification_rules : [], ir = /^\d+(\.\d+)?$/.test(String(O.indirect_rate == null ? '' : O.indirect_rate)) ? Number(O.indirect_rate) : null;
  return '<h1>Overhead, stated plainly</h1><p class="lede">' + money(ohPlan) + ' of the ' + money(M.sought) + ' appeal (' + pct(ohPlan, M.sought) + ') pays for running the operation rather than for assistance itself. ' + (O.intro ? esc(O.intro) + ' ' : '') + 'Here is what it is planned for and what has been paid.</p>' +
    '<dl class="strip"><div><dt>Overhead in the plan</dt><dd>' + money(ohPlan) + '<small>' + pct(ohPlan, M.sought) + ' of the appeal</small></dd></div><div><dt>Overhead paid to date</dt><dd>' + money(ohd) + '<small>' + pct(ohd, tot) + ' of all money paid out so far</small></dd></div><div><dt>Overhead per ' + esc(UNIT1) + ' received</dt><dd>' + share(ohd, rec, true) + '<small>paid so far, of ' + money(rec) + ' received</small></dd></div>' + (ir != null ? '<div><dt>Indirect support cost at ' + (100 * ir).toFixed(1) + '%</dt><dd>' + money(Math.round(rec * ir)) + '<small>standard rate applied to receipts, for comparison</small></dd></div>' : '') + '</dl>' +
    (O.commentary ? '<p class="small dim">' + esc(O.commentary) + '</p>' : '') +
    '<h2>' + (OL.length === 1 ? 'The overhead line' : 'The ' + OL.length + ' overhead lines') + '</h2>' + table('resp', [['Line'], ['Plan', 1], ['Share of appeal', 1], ['Allocated', 1], ['Under contract', 1], ['Paid', 1], ['Audit sampled', 1]], OL.map(lrow).join('')) +
    OL.slice().reverse().map(lineSection).join('') +
    '<h2>Overhead ratio by country</h2>' + (cr.length ? '<p class="small dim">Overhead paid as a share of all money paid in that country. The vertical mark is the portfolio figure, ' + (100 * pr).toFixed(1) + '%. A high ratio early on often means an office is staffed before assistance has arrived.</p>' + table('resp', [['Country'], ['Overhead paid', 1], ['All paid', 1], ['Ratio', 1], ['Against portfolio'], ['Context']],
      list.map(x => '<tr>' + td('Country', '<a href="' + href('country', x.c.code) + '">' + esc(x.c.name) + '</a>') + td('Overhead paid', money(x.oh), 'r') + td('All paid', money(x.all), 'r') + td('Ratio', '<strong>' + (100 * x.r).toFixed(1) + '%</strong>', 'r') + td('Against portfolio', hbar(x.r, rmx, '', pr), 'barcell') + td('Context', esc(x.c.tags.map(t => lab('tag', t)).join(', ') || 'none recorded'), 'small dim') + '</tr>').join('')) +
      (cr.length > 12 ? '<div class="rowact"><button class="btn" type="button" data-act="ohall" aria-expanded="' + OH_ALL + '">' + (OH_ALL ? 'Show the 12 highest only' : 'Show all ' + cr.length + ' countries') + '</button></div>' : '') : '<div class="tblwrap"><p class="empty">No payments are recorded in any country yet.</p></div>') +
    '<div class="grid2"><section><h2>Overhead share of money paid, by month</h2>' + (sum(mt) > 0 ? colChart(mo.map((v, i) => mt[i] ? 100 * v / mt[i] : 0), monthLabels(), v => v.toFixed(0) + '%', 'Overhead as a share of money paid each month') : '<div class="tblwrap"><p class="empty">No payments recorded yet.</p></div>') + '</section>' +
    '<section><h2>Classification rules</h2>' + (rules.length ? '<ol class="small rules">' + rules.map(r => '<li>' + esc(r) + '</li>').join('') + '</ol>' : emptyP('No classification rules are published in the configuration.')) + '</section></div>';
};
ACT.ohall = function () { OH_ALL = !OH_ALL; render(); };

/* ================= 7. Integrity and audit ================= */
let DAYS_ALL = false;
const lagDays = (d, w) => { const t = parseDate(w.signed_at); return isNaN(t) || isNaN(d.ms) ? 0 : Math.max(0, daysBetween(d.ms, t)); };
const fpr = k => { const f = core.keyFingerprint(k.public_key); return f ? f.replace(/(.{4})/g, '$1 ').trim() : 'not a valid key'; };
const realFiles = c => c.files.filter(f => f !== 'data/meta.json');
/* what this browser remembered from an earlier visit, and whether the ledger served now extends it */
function checkpointPanel() {
  const c = CP, p = c.prev;
  if (c.state === 'unavailable') return '<div class="note"><strong>No checkpoint is kept in this browser</strong>Browser storage is not available here, so this page cannot notice if the ledger is later rolled back or rewritten. Keep a checkpoint file with the standalone verifier instead.</div>';
  if (c.state === 'broken') return '<div class="note"><strong>No checkpoint was saved</strong>The ledger served now does not pass its own chain check, so it has not been remembered.</div>';
  if (c.state === 'rollback') return '<div class="result bad"><p class="verdict">' + BADI() + 'The ledger served now does not extend the one this browser saw before.</p><p>On an earlier visit this browser recorded ' + num(p.entry_count) + ' entries ending in hash <span class="mono">' + esc(String(p.head_hash).slice(0, 16)) + '</span>. An append-only ledger can only grow. What is served now differs:</p><ul class="rules">' + c.problems.slice(0, 8).map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' + (c.problems.length > 8 ? '<p class="small">' + (c.problems.length - 8) + ' more differences.</p>' : '') +
    '<p class="small">This means history was rewritten or truncated, or you are being shown a different copy. The remembered checkpoint has been kept. Compare with another source before relying on these figures.</p><div class="rowact"><button class="btn" type="button" data-act="cpreset">Forget the old checkpoint and accept what is served now</button></div></div>';
  if (c.state === 'first') return '<div class="note"><strong>Checkpoint saved in this browser</strong>This is the first time this browser has seen this ledger. It has remembered ' + num(M.E.length) + ' entries and the hash of each. On later visits it will warn you if the ledger served does not extend what it saw today.</div>';
  return '<div class="result ok"><p class="verdict">' + OKI() + 'The ledger extends what this browser saw before.</p><p class="small">' + (c.state === 'same' ? 'Nothing has been added since the last visit (' + num(p.entry_count) + ' entries).' : 'On the last visit there were ' + num(p.entry_count) + ' entries; there are now ' + num(M.E.length) + '. Every earlier entry still has the same id and hashes.') + ' Content withdrawals are allowed, since they keep the hashes.</p></div>';
}
function manifestPanel() {
  if (!M.lastDay || !M.lastDay.manifest) return emptyP('The latest signed root carries no manifest, so the other published files are not covered by a signature.');
  const bad = MANI.filter(x => !x.ok);
  return (bad.length ? '<div class="result bad"><p class="verdict">' + BADI() + 'Files served now do not match the latest signed root.</p><ul class="rules">' + bad.map(x => '<li><span class="mono">' + esc(x.path) + '</span> ' + esc(x.why) + '</li>').join('') + '</ul><p class="small">The plan, outcome figures, flags, attestations and rules are signed together with the entries. A mismatch means one was changed without a new signed root.</p></div>'
    : '<div class="result ok"><p class="verdict">' + OKI() + 'The files this page loaded match the latest signed root.</p><p class="small">' + MANI.length + ' items checked against the manifest signed on ' + esc(M.lastDay.date) + ': ' + MANI.map(x => esc(x.path)).join(', ') + '.</p></div>');
}
VIEWS.integrity = function () {
  const D = M.DAYS, I = CFG.integrity || {}, P = M.witnessPolicy, pend = D.filter(d => witnessState(M, d, d.wValid || 0) === 'pending').length, over = D.filter(d => witnessState(M, d, d.wValid || 0) === 'overdue').length, list = (DAYS_ALL ? D.slice() : D.slice(-14)).reverse(), la = M.lastAtt;
  const unknown = D.some(d => d.wUnknown), noWitnessKeys = !M.keys.some(k => k.role === 'witness'), mirrors = I.mirrors_expected != null && D.some(d => d.raw.mirrors_confirmed != null);
  const wit = d => (witnesses(d).length ? witnesses(d).map((w, i) => { const lg = lagDays(d, w); return esc(keyName(w.key_id)) + ' <span class="mono dim">' + esc(String(w.signature).slice(0, 12)) + '</span><br>' + sigSlot(d, 'w:' + i) + ' ' + (lg ? '<span class="small dim">Signed ' + lg + ' ' + plural(lg, 'day') + ' after the root</span>' : '<span class="small dim">Signed same day</span>'); }).join('<br>') + ' ' : '') + witnessText(d);
  const head = [['No.', 1], ['Date'], ['Entries', 1], ['Root hash'], ['Signature of ' + esc(ORG)], ['Witness co-signature']].concat(mirrors ? [['Public mirrors']] : []);
  const pubs = (Array.isArray(I.key_publication) ? I.key_publication : []).map(x => { const u = x && safeUrl(x.url); return x ? '<li>' + (u ? '<a href="' + esc(u) + '" rel="noopener">' + esc(x.label || u) + '</a>' : esc(x.label || '')) + '</li>' : ''; }).join('');
  const changes = M.fileChanges.filter(c => !c.first && realFiles(c).length).reverse(), revs = M.planInfo.revisions;
  return '<h1>Integrity and audit</h1><p class="lede">The log is append-only. Each entry is hashed together with the hash of the entry before it, so changing any past entry breaks every hash after it. Each day\'s entries are folded into one Merkle root. That root, its place in the sequence and the hashes of the other published files are signed by ' + esc(ORG) + ' and co-signed by an independent witness.</p>' +
    '<dl class="strip"><div><dt>Entries in the log</dt><dd>' + num(M.E.length) + '<small>' + num(M.TX.length) + ' transactions, ' + num(M.eventCount) + ' events, ' + num(M.withdrawnCount) + ' with content withdrawn</small></dd></div><div><dt>Signed roots</dt><dd>' + D.length + '<small>one for each day on which entries were recorded' + (M.uncovered ? '; ' + M.uncovered + ' latest ' + plural(M.uncovered, 'entry is', 'entries are') + ' not yet under a root' : '') + '</small></dd></div><div><dt>Witness co-signatures</dt><dd>' + (unknown ? 'Cannot be checked here' : D.length ? pend + ' pending, ' + over + ' overdue' : 'None') + '<small>' + (noWitnessKeys ? 'no witness key is published in the configuration' : P.required ? 'policy: ' + P.required + ' valid co-' + plural(P.required, 'signature') + ' within ' + P.withinDays + ' days of each root' : 'no witness policy is set') + '</small></dd></div><div><dt>Last independent attestation</dt>' + (la ? '<dd>' + daysBetween(la.ms, M.asOfMs) + ' days ago<small>' + esc(la.id) + ', ' + esc(day(la.ms)) + '</small></dd>' : '<dd>None<small>the register is empty</small></dd>') + '</div></dl>' +
    '<div class="note"><strong>How far to trust the checks on this page</strong>Everything this page checks, it checks with code and public keys that came from the same web server as the data. Whoever controls that server could change all three together. These checks catch accidents and partial tampering. The check that does not depend on this site is the standalone verifier, run on your own computer with keys you obtained elsewhere and a checkpoint you kept from an earlier date: <code>node tools/verify.mjs --trust keys.json --since checkpoint.json</code>. See <a href="' + href('data') + '">Open data</a>.</div>' +
    '<h2>Check the whole chain yourself</h2><p>This recomputes every content hash, every chain link, every Merkle root, every root hash and every signature in your browser from the published records, without using the figures shown on this site.</p>' + (M.E.length ? '<div class="rowact"><button class="btn pri" type="button" data-act="chain">Recompute all ' + M.E.length + ' entries</button></div><div id="cres" aria-live="polite"></div>' : emptyP('The log is empty, so there is nothing to recompute.')) +
    '<h2>Has the ledger been rolled back?</h2>' + checkpointPanel() +
    '<h2>Do the other files match what was signed?</h2>' + manifestPanel() +
    '<h3>Published files changed on</h3>' + (changes.length ? '<p class="small dim">Each signed root records the hash of the plan, outcomes, attestations, flags and rules as they stood that day. This list is every date on which one of them changed, read from those signed records. The daily reporting-date file is left out.</p>' + table('resp', [['Date'], ['Signed root', 1], ['What changed']], changes.slice(0, 40).map(c => '<tr>' + td('Date', esc(c.day.date), 'nowrap') + td('Signed root', esc(c.day.seq), 'r') + td('What changed', realFiles(c).map(f => '<span class="mono">' + esc(f) + '</span>').join(', ')) + '</tr>').join('')) + (changes.length > 40 ? '<p class="small dim">' + (changes.length - 40) + ' earlier changes are in data/roots.json.</p>' : '') : emptyP('No published file has changed since the first signed root.')) +
    '<h3>Plan revisions</h3>' + (revs.length ? table('resp', [['Version', 1], ['Date'], ['What changed'], ['File']], revs.map(r => { const u = safeUrl(r.file), cur = r.version === M.planInfo.version; return '<tr>' + td('Version', esc(r.version) + (cur ? ' <span class="chip">Current</span>' : ''), 'r') + td('Date', esc(r.date || ''), 'nowrap') + td('What changed', esc(r.note || '')) + td('File', cur ? '<a class="mono" href="data/plan.json">data/plan.json</a>' : u ? '<a class="mono" href="' + esc(u) + '">' + esc(u) + '</a>' : '<span class="dim">Not kept</span>') + '</tr>'; }).join('')) + '<p class="small dim">The plan is a baseline, not part of the log, so it can be revised. Each revision changes the plan hash in the next signed root, which is how the dates above are known. Figures on this site that compare with "the plan" use the current version.</p>' : emptyP('The plan file lists no revisions.')) +
    '<h2>Signed roots</h2>' + (D.length ? table('resp', head, list.map(d => '<tr>' + td('No.', esc(d.seq), 'r') + td('Date', esc(d.date), 'nowrap') + td('Entries', d.entries.length, 'r') + '<td data-l="Root hash" class="mono" title="' + esc(d.rootHash) + '">' + esc(d.rootHash.slice(0, 20)) + '...</td>' + td('Signature', (d.raw.agency_signature && d.raw.agency_signature.signature ? esc(keyName(d.raw.agency_signature.key_id)) + ' <span class="mono dim">' + esc(String(d.raw.agency_signature.signature).slice(0, 12)) + '</span><br>' : '') + sigSlot(d, 'a')) + td('Witness co-signature', wit(d)) + (mirrors ? td('Public mirrors', d.raw.mirrors_confirmed == null ? '<span class="dim">Not reported</span>' : esc(d.raw.mirrors_confirmed) + ' of ' + esc(I.mirrors_expected) + (d.raw.mirrors_confirmed < I.mirrors_expected ? ' <span class="chip warn">Not yet mirrored</span>' : '')) : '') + '</tr>').join('')) +
      (D.length > 14 ? '<div class="rowact"><button class="btn" type="button" data-act="daysall" aria-expanded="' + DAYS_ALL + '">' + (DAYS_ALL ? 'Show the latest 14 only' : 'Show all ' + D.length + ' signed roots') + '</button></div>' : '') : '<div class="tblwrap"><p class="empty">No signed root has been published. Entry hashes can still be recomputed, but nothing has been signed.</p></div>') +
    '<p class="small dim">Signatures are Ed25519 over the root message: ledger id, sequence number, date, first entry, entry count, entries root, manifest hash and the hash of the previous root. A signature is shown as valid only after this browser has checked it against a key in the configuration that was valid on the root\'s date. ' + (I.note ? esc(I.note) : '') + '</p>' +
    '<h3>Public keys and their fingerprints</h3>' + (M.keys.length ? table('resp', [['Holder'], ['Role'], ['Key id'], ['Fingerprint (SHA-256 of the key)'], ['Valid']], M.keys.map(k => '<tr>' + td('Holder', esc(k.name || k.id)) + td('Role', k.role === 'agency' ? 'Publisher' : 'Witness') + td('Key id', esc(k.id), 'mono') + '<td data-l="Fingerprint" class="mono" title="' + esc(k.public_key || '') + '">' + esc(fpr(k)) + '</td>' + td('Valid', 'from ' + esc(k.valid_from || 'not stated') + (k.valid_to ? ' to ' + esc(k.valid_to) : ', no end date') + (k.revoked_at ? '<br><span class="chip bad">Revoked ' + esc(k.revoked_at) + '</span>' : '')) + '</tr>').join('')) +
      '<div class="note"><strong>Compare these fingerprints with ones published somewhere else</strong>These keys were delivered by the same server as the data they sign. On their own they show only that the data is consistent with itself. Compare each fingerprint with the one the key holder publishes through a channel this site does not control.' + (pubs ? ' Places where the holders publish them:<ul class="rules">' + pubs + '</ul>' : ' This site\'s configuration does not list any such place.') + '</div>' : emptyP('No public keys are published in the configuration, so signatures cannot be checked.')) +
    '<h2>Attestation register</h2><p class="small dim">Who checked what, on what sample, what they found, and what ' + esc(ORG) + ' said in reply. Adverse findings stay on the register.</p>' + (M.ATT.length ? table('resp', [['ID'], ['Date'], ['Attestor'], ['Scope and sample'], ['Finding'], ['Management response'], ['Signed root']],
      M.ATT.slice().reverse().map(x => { const a = x.raw, rd = a.signed_root ? M.DAYS.filter(d => d.rootHash === a.signed_root)[0] : null; return '<tr>' + td('ID', esc(a.id), 'mono') + td('Date', esc(a.date || ''), 'nowrap') + td('Attestor', esc(a.attestor || '') + synth()) + td('Scope and sample', esc(a.scope || '') + '<br><span class="small dim">' + esc(a.sample_size || '') + '</span>') + td('Finding', esc(a.finding || '')) + td('Management response', (a.response_overdue ? '<span class="chip warn">Overdue</span> ' : '') + esc(a.management_response || '')) + td('Signed root', a.signed_root ? '<span class="mono" title="' + esc(a.signed_root) + '">' + esc(String(a.signed_root).slice(0, 12)) + '...</span><br><span class="small dim">' + (rd ? 'root ' + esc(rd.seq) + ' of ' + esc(rd.date) : 'not among the published roots') + '</span>' : '<span class="dim">None</span>') + '</tr>'; }).join('')) : '<div class="tblwrap"><p class="empty">No independent attestation has been published yet. Until one is, the figures on this site rest on the record of ' + esc(ORG) + ' alone.</p></div>') +
    '<div class="note"><strong>What this does and does not prove</strong>A matching chain proves nobody changed the record after it was published. It cannot prove an entry was true when it was written. That depends on evidence, third-party monitoring and the attestations above, which is why "' + esc(lab('status', 'claimed')) + '" and "' + esc(lab('status', 'verified')) + '" are kept apart everywhere on this site.</div>';
};
ACT.daysall = function () { DAYS_ALL = !DAYS_ALL; render(); };
ACT.cpreset = function () { try { window.localStorage.removeItem(cpKey()); } catch (err) { /* nothing to remove */ } checkpointStep(); renderAlerts(); render(); toast('The old checkpoint was forgotten. This browser now remembers the ledger as served today.'); };
ACT.chain = async function (el) {
  const out = $('cres'), t0 = Date.now(), E = M.E; el.disabled = true; out.innerHTML = '<div class="result">Recomputing...</div>'; let bad = null, why = '';
  try {
    for (let i = 0; i < E.length; i++) {
      const e = E[i], r = core.checkEntry(e.env, i ? E[i - 1].hash : core.GENESIS);
      if (r) { bad = e; why = r; break; }
      if (i % 200 === 199) await new Promise(res => setTimeout(res, 0));
    }
    let roots = 0, prevRoot = core.GENESIS; const blank = () => ({ valid: 0, invalid: 0, unsupported: 0, nokey: 0, keydate: 0, missing: 0, malformed: 0 }), sig = blank(), ws = blank();
    if (!bad) for (const d of M.DAYS) {
      const okRoot = core.merkleRoot(d.entries.map(e => e.hash)) === d.root && core.rootHash(M.ledgerId, d.raw) === d.rootHash && d.raw.prev_root_hash === prevRoot && (!d.manifest || core.manifestHash(d.manifest) === d.raw.manifest_hash);
      if (okRoot) roots++; prevRoot = d.rootHash;
      sig[await sigCheck(d, d.raw.agency_signature, 'agency')]++;
      if (!witnesses(d).length) ws.missing++; for (const w of witnesses(d)) ws[await sigCheck(d, w, 'witness')]++;
    }
    let lifts = 0, liftBad = 0; M.TX.forEach(e => e.redactions.forEach(r => { if (r.lifted) { lifts++; if (!r.lifted.ok) liftBad++; } }));
    const sline = (o, who) => { const p = []; if (o.valid) p.push(o.valid + ' valid'); if (o.invalid + o.malformed) p.push((o.invalid + o.malformed) + ' INVALID'); if (o.keydate) p.push(o.keydate + ' SIGNED WITH A KEY NOT VALID ON THAT DATE'); if (o.unsupported) p.push(o.unsupported + ' present but cannot be checked in this browser'); if (o.nokey) p.push(o.nokey + ' present with no matching public key'); if (o.missing) p.push(o.missing + (who ? ' not yet co-signed' : ' missing')); return p.join(', ') || 'none'; };
    const D = M.DAYS.length, over = M.DAYS.filter(d => witnessState(M, d, d.wValid || 0) === 'overdue').length, maniBad = MANI.filter(x => !x.ok).length;
    const allGood = !bad && roots === D && sig.invalid + sig.malformed + sig.keydate + sig.missing + ws.invalid + ws.malformed + ws.keydate === 0 && !liftBad && !over && !maniBad && CP.state !== 'rollback';
    out.innerHTML = bad ? '<div class="result bad"><p class="verdict">' + BADI() + 'Chain broken at ' + esc(bad.id) + ': ' + esc(why) + '.</p></div>'
      : '<div class="result ' + (allGood ? 'ok' : 'bad') + '"><p class="verdict">' + (allGood ? OKI() + 'Chain intact.' : BADI() + 'Entry hashes link, but something else does not check out. See below.') + ' All ' + E.length + ' entry hashes recompute and link to the entry before.</p><dl class="kv"><dt>Signed roots</dt><dd>' + roots + ' of ' + D + ' recompute from their entries and link to the root before' + (M.uncovered ? '; ' + M.uncovered + ' ' + plural(M.uncovered, 'entry is', 'entries are') + ' not yet under a root' : '') + '</dd><dt>Signatures of ' + esc(ORG) + '</dt><dd>' + sline(sig) + '</dd><dt>Witness co-signatures</dt><dd>' + sline(ws, true) + (over ? '. ' + over + ' ' + plural(over, 'root is', 'roots are') + ' OVERDUE under the witness policy' : '') + '</dd>' +
        '<dt>Withdrawn content</dt><dd>' + M.withdrawnCount + ' ' + plural(M.withdrawnCount, 'entry', 'entries') + '. Their hashes still link; their content cannot be rechecked.</dd><dt>Lifted redactions</dt><dd>' + lifts + ' revealed, ' + (liftBad ? liftBad + ' DO NOT MATCH their commitment' : 'all match their commitment') + '</dd><dt>Other published files</dt><dd>' + (maniBad ? maniBad + ' DO NOT MATCH the latest signed root' : MANI.length ? 'match the latest signed root' : 'not covered by a manifest') + '</dd><dt>Earlier visit</dt><dd>' + (CP.state === 'rollback' ? 'The ledger DOES NOT EXTEND what this browser saw before' : CP.state === 'unavailable' ? 'No checkpoint is kept in this browser' : 'Consistent with the checkpoint in this browser') + '</dd>' +
        '<dt>Head hash</dt><dd class="mono">' + esc(E[E.length - 1].hash) + '</dd><dt>Computed in</dt><dd>' + (Date.now() - t0) + ' ms</dd></dl><p class="small dim">Keys came from this site\'s own configuration, so this shows the record is consistent with itself. The standalone verifier with pinned keys also checks schemas, references, link amounts and ordering.</p></div>';
  } catch (err) { out.innerHTML = '<div class="result bad"><p class="verdict">Could not complete the check in this browser.</p><p class="small">' + esc(err && err.message ? err.message : '') + '</p></div>'; }
  el.disabled = false;
};
/* ================= 7b. Flags and disputes ================= */
VIEWS.flags = function () {
  const FL = M.FLAGS, open = FL.filter(f => f.open), over = open.filter(f => f.overdue), closed = FL.filter(f => f.closed && f.closedMs != null && f.raisedMs != null), up = closed.filter(f => f.upheld).length, med = median(closed.map(f => daysBetween(f.raisedMs, f.closedMs)));
  const list = FL.slice().sort((a, b) => (b.raisedMs || 0) - (a.raisedMs || 0) || (a.id < b.id ? 1 : -1)), m = submitMode();
  return '<h1>Flags and disputes</h1><p class="lede">Anyone can flag any entry. Flags are public and numbered' + (M.targetDays ? ', and ' + esc(ORG) + ' has ' + M.targetDays + ' working days to respond' : '') + '. A flag does not change the entry. When a flag becomes a formal dispute, that is recorded as an event in the log, and the entry is shown as disputed until a closing event is recorded.</p>' +
    '<dl class="strip"><div><dt>Flags raised</dt><dd>' + FL.length + '</dd></div><div><dt>Open</dt><dd>' + open.length + '<small>' + over.length + ' past the response target</small></dd></div><div><dt>Median days to close</dt><dd>' + (closed.length ? med : 'n/a') + '<small>calendar days, closed flags only</small></dd></div><div><dt>Upheld</dt><dd>' + up + ' of ' + closed.length + ' closed</dd></div></dl>' +
    '<h2>Dispute register</h2>' + (list.length ? table('resp', [['Flag'], ['Entry'], ['Raised'], ['Concern'], ['Status'], ['Response due'], ['Response and outcome']],
      list.map(f => { const e = M.BY[f.entry]; return '<tr>' + td('Flag', esc(f.id), 'mono') + td('Entry', (e ? '<a class="mono" href="' + href('entry', f.entry) + '">' + esc(f.entry) + '</a><br><span class="small dim">' + esc(kindLabel(e)) + (cname(e.country) ? ', ' + esc(cname(e.country)) : '') + (e.kind === 'transaction' ? ', ' + money(e.amt) : '') + '</span>' : '<span class="mono">' + esc(f.entry) + '</span><br><span class="small dim">not in the log</span>')) + td('Raised', esc(day(f.raisedMs)), 'nowrap') + td('Concern', esc(f.categoryLabel) + '<br><span class="small dim">' + esc(f.note) + '</span>') + td('Status', flagStatus(f)) + td('Response due', esc(day(f.dueMs)), 'nowrap') + td('Response and outcome', f.response ? esc(f.response) + (f.closedMs != null ? '<br><span class="small dim">Closed ' + esc(day(f.closedMs)) + '</span>' : '') : '<span class="dim">No response yet</span>') + '</tr>'; }).join('')) : '<div class="tblwrap"><p class="empty">No flags have been raised. The register is empty.</p></div>') +
    '<h2>Raise a flag</h2><p>' + (m === 'none' ? 'This site is not configured to accept new flags.' : 'Open any entry from the <a href="' + href('ledger') + '">ledger</a> and use "Flag this entry".') + '</p><p class="small dim">' + flagIntro() + '</p>' +
    '<div class="rowact"><a class="btn" href="' + href('ledger', null, { status: 'disputed' }) + '">See all disputed entries</a></div>';
};

/* ================= 8. Open data ================= */
let SCHEMA_ROWS = null;
VIEWS.data = function () {
  const L = CFG.links || {}, OD = CFG.open_data || {}, repo = safeUrl(L.repository), api = CFG.api && safeUrl(CFG.api.base_url), rules = Array.isArray(CFG.redaction_rules) ? CFG.redaction_rules : [], cl = Array.isArray(OD.changelog) ? OD.changelog : [];
  const sample = M.TX.filter(e => e.stage === 'delivery' && e.status === 'claimed')[0] || M.TX[0];
  const lic = x => x && x.name ? (safeUrl(x.url) ? '<a href="' + esc(safeUrl(x.url)) + '" rel="noopener">' + esc(x.name) + '</a>' : esc(x.name)) : '<span class="dim">Not stated</span>';
  const files = [['data/entries.json', 'The full ledger, oldest entry first'], ['data/roots.json', 'Signed roots: Merkle root, manifest of the other files, signatures'], ['data/plan.json', 'Plan baseline, current version: budget lines, countries, plan rows'], ['data/attestations.json', 'Attestation register'], ['data/flags.json', 'Public flag register'], ['data/outcomes.json', 'Outcome figures by country'], ['data/meta.json', 'Reporting date and dataset label'], ['config.json', 'Vocabularies, rules, public keys and site settings']];
  return '<h1>Open data and code</h1><p class="lede">Open source means the pipeline as well as the output: the schema, the classification and redaction rules and the verifier are public, so anyone can rebuild every figure on this site from the raw log. This site is itself built only from the files below.</p>' +
    '<h2>Download the data</h2>' + table('resp', [['File'], ['Contents'], ['Schema']], files.map((f, i) => '<tr>' + td('File', '<a class="mono" href="' + f[0] + '" download>' + f[0] + '</a>') + td('Contents', f[1]) + td('Schema', (() => { const s = 'schema/' + f[0].replace(/^data\//, '').replace(/\.json$/, '') + '.schema.json'; return '<a class="mono" href="' + s + '">' + s + '</a>'; })()) + '</tr>').join('')) +
    '<div class="rowact"><button class="btn" type="button" data-act="fullcsv">Download the full ledger as CSV</button><a class="btn" href="data/entries.json" download>Download the full ledger as JSON</a></div>' +
    '<p class="small dim">' + num(M.E.length) + ' entries as of ' + esc(M.asOf) + (M.meta.generated_at ? ', files produced ' + esc(M.meta.generated_at) : '') + '. The CSV is built in your browser from the same JSON file; list fields are joined with spaces. Amounts in both files are whole numbers of the smallest currency unit (' + esc(M.cur.code) + ', ' + M.cur.exp + ' decimal places).</p>' +
    '<h2>Verify it yourself</h2><p>The verifier has no dependencies. With the site files in a folder and a current Node.js installed, run:</p><pre>node tools/verify.mjs</pre><p>Run like that, it takes the public keys from the same folder as the data, so it can only show that the record is consistent with itself, and it says so. The check that does not depend on the publisher uses keys you obtained elsewhere and a checkpoint you saved earlier:</p><pre>node tools/verify.mjs --write-checkpoint my-checkpoint.json\nnode tools/verify.mjs --trust my-keys.json --since my-checkpoint.json</pre><p class="small dim">It checks schemas, canonical form, every content hash and chain link, references, link amounts, commitments of lifted redactions, each Merkle root, the root chain, key validity, every signature, the witness policy and the manifest of the other files, and exits with a non-zero code on any failure. The format is specified in <a class="mono" href="SPEC.md">SPEC.md</a>, with test vectors in <a class="mono" href="spec/test-vectors.json">spec/test-vectors.json</a>. Files: <a class="mono" href="tools/verify.mjs">tools/verify.mjs</a>, <a class="mono" href="assets/core.js">assets/core.js</a> (the hashing rules, shared with this site)' + (repo ? ', <a href="' + esc(repo) + '" rel="noopener">source repository</a>' : '') + '.</p>' +
    (api && sample ? '<h2>Example API call</h2><pre>GET ' + esc(api.replace(/\/$/, '')) + '/entries?' + (sample.country ? 'country=' + esc(encodeURIComponent(sample.country)) + '&amp;' : '') + 'stage=' + esc(sample.stage) + '&amp;status=' + esc(sample.status) + '&amp;limit=1\nAccept: application/json</pre><pre>' + esc(JSON.stringify({ as_of: M.asOf, root_hash: M.lastDay ? M.lastDay.rootHash : null, count: 1, entries: [sample.env] }, null, 1)) + '</pre>' : '') +
    '<h2>Entry schema</h2><div id="schemaOut"><p class="dim small">Loading the schema file...</p></div>' +
    '<h2>Redaction rules, applied by code</h2>' + (rules.length ? table('resp', [['Data'], ['Reason code'], ['Field'], ['Rule'], ['Review']], rules.map(s => '<tr>' + td('Data', esc(s.data || '')) + td('Reason code', esc(s.code), 'mono') + td('Field', esc(s.field || ''), 'mono') + td('Rule', esc(s.reason || '')) + td('Review', esc(s.review || '')) + '</tr>').join('')) : '<div class="tblwrap"><p class="empty">No redaction rules are published in the configuration.</p></div>') + (CFG.redaction_review_note ? '<p class="small dim">' + esc(CFG.redaction_review_note) + '</p>' : '') +
    '<div class="grid2"><section><h2>Licence and repository</h2><dl class="kv"><dt>Code</dt><dd>' + lic(L.code_licence) + '</dd><dt>Data</dt><dd>' + lic(L.data_licence) + '</dd><dt>Repository</dt><dd>' + (repo ? '<a href="' + esc(repo) + '" rel="noopener">' + esc(repo) + '</a>' : '<span class="dim">Not stated</span>') + '</dd>' + (OD.repository_contents ? '<dt>Repository contents</dt><dd>' + esc(OD.repository_contents) + '</dd>' : '') + (OD.update_frequency ? '<dt>Update frequency</dt><dd>' + esc(OD.update_frequency) + '</dd>' : '') + '</dl></section>' +
    '<section><h2>Changelog of schema and rules</h2>' + (cl.length ? '<dl class="kv">' + cl.map(x => '<dt>' + esc(x.date) + '</dt><dd>' + esc(x.text) + '</dd>').join('') + '</dl>' : emptyP('No changes have been recorded.')) + '</section></div>';
};
AFTER.data = async function () {
  const show = () => { const o = $('schemaOut'); if (!o) return; o.innerHTML = SCHEMA_ROWS && SCHEMA_ROWS.length ? table('resp', [['Field'], ['Type'], ['Notes']], SCHEMA_ROWS.map(s => '<tr>' + td('Field', esc(s[0]) + (s[3] ? '' : ' <span class="dim small">(optional)</span>'), 'mono') + td('Type', esc(s[1])) + td('Notes', esc(s[2])) + '</tr>').join('')) + '<p class="small dim">Read from <a class="mono" href="schema/entries.schema.json">schema/entries.schema.json</a>. An entry is an envelope of hashes around its content; content is a transaction or an event. Fields marked optional appear only where they apply. Amounts are whole numbers of the smallest unit of ' + esc(M.cur.code) + '.</p>' : '<div class="tblwrap"><p class="empty">The schema file schema/entries.schema.json could not be loaded.</p></div>'; };
  if (SCHEMA_ROWS) return show();
  try {
    const r = await fetch('schema/entries.schema.json'); if (!r.ok) throw new Error(String(r.status));
    const s = await r.json(), defs = s.$defs || {}, rows = [];
    [['entry', ''], ['transaction', 'content.'], ['event', 'content.']].forEach(g => { const it = defs[g[0]] || {}, req = it.required || []; Object.keys(it.properties || {}).forEach(k => { const p = it.properties[k]; if (g[0] === 'entry' && k === 'content') return; rows.push([g[1] + k + (g[0] === 'event' ? ' (event)' : ''), p.enum ? 'one of: ' + p.enum.join(', ') : p.const != null ? 'always ' + p.const : Array.isArray(p.type) ? p.type.join(' or ') : (p.type || (p.$ref ? 'object' : '')), p.description || '', req.indexOf(k) >= 0]); }); });
    SCHEMA_ROWS = rows;
  } catch (err) { SCHEMA_ROWS = []; }
  show(); if (!SCHEMA_ROWS.length) SCHEMA_ROWS = null;
};

/* ================= start ================= */
function state(title, html, alert) { $('view').innerHTML = '<div class="state" role="' + (alert ? 'alert' : 'status') + '"><h1>' + title + '</h1>' + html + '</div>'; }
async function getJSON(path) {
  let r;
  try { r = await fetch(path); } catch (err) { throw new DataError(path, 'The file could not be fetched (' + (err && err.message ? err.message : 'network error') + ').'); }
  if (!r.ok) throw new DataError(path, 'The server answered ' + r.status + (r.status === 404 ? ' (not found)' : '') + '.');
  let bytes; try { bytes = new Uint8Array(await r.arrayBuffer()); } catch (err) { throw new DataError(path, 'The file could not be read.'); }
  BYTES[path] = bytes;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch (err) { throw new DataError(path, 'The file is not valid UTF-8 JSON (' + err.message + ').'); }
}
/* the bytes this page loaded, compared with the manifest in the latest signed root */
const BYTES = {};
let MANI = [];
function manifestStep() {
  MANI = []; const m = M.lastDay && M.lastDay.manifest; if (!m) return;
  core.MANIFEST_FILES.forEach(p => { const want = m.files && m.files[p], got = BYTES[p] ? core.sha256(BYTES[p]) : null; MANI.push({ path: p, ok: !!want && want === got, why: !want ? 'is not listed in the signed manifest.' : 'has changed since the root of ' + M.lastDay.date + ' was signed.' }); });
  let rules = null; try { rules = core.configRulesHash(CFG); } catch (err) { /* not canonical */ }
  MANI.push({ path: 'config.json (rules)', ok: rules === m.config_rules, why: 'rule sections have changed since the root of ' + M.lastDay.date + ' was signed.' });
}
/* remember what was served, and notice when a later visit is served something that does not extend it */
const cpKey = () => 'ledger-checkpoint:' + M.ledgerId;
let CP = { state: 'unavailable', problems: [], prev: null };
function checkpointStep() {
  CP = { state: 'unavailable', problems: [], prev: null };
  let store; try { store = window.localStorage; store.getItem(cpKey()); } catch (err) { return; }
  const envs = M.E.map(e => e.env), roots = M.DAYS.map(d => d.raw);
  let prev = null; try { prev = JSON.parse(store.getItem(cpKey()) || 'null'); } catch (err) { prev = null; }
  if (prev && typeof prev === 'object') {
    CP.prev = prev; CP.problems = core.compareCheckpoint(prev, M.ledgerId, envs, roots);
    if (CP.problems.length) { CP.state = 'rollback'; return; }
    CP.state = prev.entry_count === envs.length ? 'same' : 'extends';
  } else CP.state = 'first';
  if (!M.chain.ok) { if (CP.state === 'first') CP.state = 'broken'; return; }
  try { store.setItem(cpKey(), JSON.stringify(core.makeCheckpoint(M.ledgerId, envs, roots, true))); } catch (err) { if (CP.state === 'first') CP.state = 'unavailable'; }
}
function renderAlerts() {
  const a = $('alerts'); if (!a) return; const out = [], bad = MANI.filter(x => !x.ok);
  if (!M.chain.ok) out.push('<strong>The hash chain of this ledger is broken' + (M.chain.bad ? ' at ' + esc(M.chain.bad) : '') + '.</strong> ' + esc(M.chain.why || '') + ' Figures on this site cannot be relied on.');
  if (CP.state === 'rollback') out.push('<strong>Warning: the ledger served now does not extend the one this browser saw before.</strong> History may have been rewritten or truncated. <a href="' + href('integrity') + '">See the details under Integrity</a>');
  if (bad.length) out.push('<strong>Warning: ' + bad.length + ' published ' + plural(bad.length, 'file does', 'files do') + ' not match the latest signed root</strong> (' + bad.map(x => esc(x.path)).join(', ') + '). <a href="' + href('integrity') + '">See the details under Integrity</a>');
  let liftBad = 0; M.TX.forEach(e => e.redactions.forEach(r => { if (r.lifted && !r.lifted.ok) liftBad++; }));
  if (liftBad) out.push('<strong>Warning: ' + liftBad + ' revealed ' + plural(liftBad, 'value does', 'values do') + ' not match the commitment made when it was withheld.</strong> <a href="' + href('ledger', null, { stage: 'redaction_lifted' }) + '">See the lifted redactions in the ledger</a>');
  a.innerHTML = out.map(x => '<p class="alert">' + BADI() + '<span>' + x + '</span></p>').join(''); a.hidden = !out.length;
}
async function witnessStep() {
  for (const d of M.DAYS) { const seen = new Set(); let un = false; for (const w of witnesses(d)) { const r = await sigCheck(d, w, 'witness'); if (r === 'valid') seen.add(w.key_id); if (r === 'unsupported') un = true; } d.wValid = seen.size; d.wUnknown = un; }
}
/* styles reach elements through the CSSOM, never through style attributes, so a strict content security policy holds */
function applyStyles(root) { if (root.nodeType !== 1) return; if (root.hasAttribute('data-style')) root.style.cssText = root.getAttribute('data-style'); root.querySelectorAll('[data-style]').forEach(n => { n.style.cssText = n.getAttribute('data-style'); }); }
new MutationObserver(list => list.forEach(m => m.addedNodes.forEach(applyStyles))).observe(document.documentElement, { childList: true, subtree: true });
async function start() {
  if (window.__bootBlocked) return;
  try {
    if (!core.SHA_SELFTEST) throw new DataError('assets/core.js', 'The SHA-256 self-test failed in this browser, so integrity checks cannot be trusted here.');
    const names = Object.keys(FILES), got = await Promise.all(names.map(k => getJSON(FILES[k]))), raw = {};
    names.forEach((k, i) => { raw[k] = got[i]; });
    M = buildModel(raw); CFG = M.cfg; V = M.V; ORG = (CFG.labels && CFG.labels.publisher) || ORG;
    setupFormat(); setupDefs(); setupKeys(); setupChrome(); manifestStep(); checkpointStep(); await witnessStep(); renderAlerts(); wire(); render(); window.__appStarted = true;
  } catch (err) {
    const file = err instanceof DataError ? err.file : null;
    if (!file) console.error(err);
    state('The public record could not be loaded', file ? '<p>There is a problem with <code>' + esc(file) + '</code>:</p><p><strong>' + esc(err.message) + '</strong></p><p class="dim small">Nothing is shown rather than showing figures that might be wrong. If you publish this site, run <code>node tools/verify.mjs</code> to check the files.</p>' : '<p>An unexpected error stopped the site from starting.</p><p><strong>' + esc(err && err.message ? err.message : String(err)) + '</strong></p>', true);
  }
}
start();
