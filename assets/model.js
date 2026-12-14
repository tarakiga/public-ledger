/*
 * Data model for ledger format v2 (SPEC.md). Takes the parsed config and data
 * files, checks the fields the views cannot work without, rebuilds links
 * between entries, derives every status from the log and computes the
 * roll-ups every view reads from. No DOM access, so the same code runs in the
 * browser, in the generator and in tests.
 *
 * Amounts are integers in minor units of the ledger's base currency. Roll-ups
 * apportion by parent-link amount, so an entry with several parents is never
 * counted in full more than once.
 */
import { GENESIS, checkEntry, commitment } from './core.js';

export class DataError extends Error {
  constructor(file, message) { super(message); this.file = file; }
}

export const STAGES = ['pledge', 'receipt', 'allocation', 'commitment', 'disbursement', 'delivery', 'loss', 'verification'];
export const EVENTS = ['evidence_added', 'dispute_opened', 'dispute_closed', 'redaction_lifted', 'content_withdrawn'];
/* The six states an amount of money can be in from payment onwards, and the four before it. Keys are fixed; labels come from config. */
export const AMOUNT_STATUSES = ['planned', 'transit', 'claimed', 'verified', 'disputed', 'writtenoff'];
export const UPSTREAM_STATUS = { pledge: 'pledged', receipt: 'received', allocation: 'allocated', commitment: 'committed' };
export const NO_DONOR = '~none';
export const UNPLEDGED = '~unpledged';
export const UNALLOCATED = '~unallocated';
const DAY = 864e5;

export const sum = (a, f) => a.reduce((s, x) => s + (f ? f(x) : x), 0);
export function median(a) {
  if (!a.length) return 0;
  const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* "YYYY-MM-DD..." or "YYYY-MM" (a coarsened date) to UTC milliseconds, else NaN. */
export function parseDate(s) {
  const m = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(String(s == null ? '' : s));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, m[3] ? +m[3] : 1);
}
export const isoDate = ms => new Date(ms).toISOString().slice(0, 10);

function need(cond, file, msg) { if (!cond) throw new DataError(file, msg); }
const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
const isInt = x => Number.isSafeInteger(x);

function vocab(list, file, name) {
  need(Array.isArray(list), file, 'vocabularies.' + name + ' must be a list of {key, label}.');
  const m = new Map();
  list.forEach((x, i) => {
    need(isObj(x) && typeof x.key === 'string' && x.key, file, 'vocabularies.' + name + '[' + i + '] has no key.');
    m.set(x.key, x);
  });
  return m;
}

export function buildModel(raw) {
  const cfg = raw.config, CF = 'config.json';
  need(isObj(cfg), CF, 'The file must contain a JSON object.');
  need(isObj(cfg.site) && typeof cfg.site.name === 'string' && cfg.site.name, CF, 'site.name is missing.');
  need(isObj(cfg.ledger) && typeof cfg.ledger.id === 'string' && cfg.ledger.id, CF, 'ledger.id is missing.');
  need(cfg.ledger.format === 'v2', CF, 'ledger.format must be "v2". This site reads ledger format v2 only.');
  need(isObj(cfg.currency) && typeof cfg.currency.code === 'string' && isInt(cfg.currency.exponent) && cfg.currency.exponent >= 0 && cfg.currency.exponent <= 6, CF, 'currency needs a code and a whole-number exponent (the number of decimal places of its minor unit).');
  need(isObj(cfg.appeal), CF, 'appeal is missing.');
  need(isObj(cfg.vocabularies), CF, 'vocabularies is missing.');
  const T0 = parseDate(cfg.appeal.start);
  need(!isNaN(T0), CF, 'appeal.start must be a date in the form YYYY-MM-DD.');
  const duration = +cfg.appeal.duration_months;
  need(duration > 0, CF, 'appeal.duration_months must be a positive number.');
  const cur = { code: cfg.currency.code, exp: cfg.currency.exponent, unit: Math.pow(10, cfg.currency.exponent) };

  const V = {
    line: vocab(cfg.vocabularies.budget_lines, CF, 'budget_lines'),
    region: vocab(cfg.vocabularies.regions, CF, 'regions'),
    modality: vocab(cfg.vocabularies.modalities, CF, 'modalities'),
    stage: vocab(cfg.vocabularies.stages, CF, 'stages'),
    status: vocab(cfg.vocabularies.statuses, CF, 'statuses'),
    event: vocab(cfg.vocabularies.events || [], CF, 'events'),
    tag: vocab(cfg.vocabularies.context_tags || [], CF, 'context_tags')
  };
  STAGES.forEach(k => need(V.stage.has(k), CF, 'vocabularies.stages has no entry with key "' + k + '".'));
  AMOUNT_STATUSES.concat(Object.keys(UPSTREAM_STATUS).map(k => UPSTREAM_STATUS[k])).forEach(k => need(V.status.has(k), CF, 'vocabularies.statuses has no entry with key "' + k + '".'));
  const label = (kind, key) => { const x = V[kind].get(key); return x ? (x.label || key) : (key == null ? '' : String(key).replace(/_/g, ' ')); };
  const isTransfer = key => { const x = V.line.get(key); return !!x && x.kind === 'transfer'; };
  const keys = Array.isArray(cfg.keys) ? cfg.keys.filter(k => isObj(k) && k.id) : [];

  /* ---- plan ---- */
  const PF = 'data/plan.json', plan = raw.plan;
  need(isObj(plan), PF, 'The file must contain a JSON object.');
  need(Array.isArray(plan.countries), PF, 'countries must be a list.');
  need(Array.isArray(plan.rows), PF, 'rows must be a list.');
  const CB = {}, C = [];
  plan.countries.forEach((c, i) => {
    need(isObj(c) && typeof c.code === 'string' && c.code, PF, 'countries[' + i + '] has no code.');
    const o = { raw: c, code: c.code, name: c.name || c.code, region: c.region || null, people: +c.people_in_need || 0, tags: Array.isArray(c.context_tags) ? c.context_tags : [], ctx: c.context_note || '', planNote: c.plan_note || '', global: c.kind === 'global', rows: [] };
    CB[o.code] = o;
    if (!o.global) { o.i = C.length; C.push(o); }
  });
  const PLAN = plan.rows.map((r, i) => {
    need(isObj(r) && isInt(r.amount), PF, 'rows[' + i + '].amount must be a whole number of minor units.');
    const c = CB[r.country];
    const o = { raw: r, country: r.country || null, region: c ? c.region : null, line: r.budget_line || null, modality: r.modality || null, sub: r.programme || null, amt: r.amount, note: r.note || '' };
    if (c) c.rows.push(o);
    return o;
  });
  const linePlan = {};
  V.line.forEach((x, k) => { linePlan[k] = sum(PLAN, p => p.line === k ? p.amt : 0); });
  (Array.isArray(plan.budget_lines) ? plan.budget_lines : []).forEach(b => { if (b && isInt(b.plan_amount)) linePlan[b.key] = b.plan_amount; });
  const sought = sum(Object.keys(linePlan), k => linePlan[k]);
  C.forEach(c => {
    c.inCountry = sum(c.rows, r => r.amt);
    c.full = isInt(c.raw.plan_full_cost) ? c.raw.plan_full_cost : c.inCountry;
    c.shared = Math.max(0, c.full - c.inCountry);
    c.cpy = c.people ? c.full / c.people : null;
  });
  const planInfo = { version: plan.version == null ? null : plan.version, revisions: (Array.isArray(plan.revisions) ? plan.revisions : []).filter(isObj) };

  /* ---- entries: envelope {id, prev_hash, content_hash, hash, content | withdrawn} ---- */
  const EF = 'data/entries.json';
  need(Array.isArray(raw.entries), EF, 'The file must contain a JSON list of entries.');
  const BY = {};
  const chain = { ok: true, checked: 0, bad: null, why: '' };
  let prevHash = GENESIS;
  const E = raw.entries.map((r, i) => {
    need(isObj(r), EF, 'Entry ' + (i + 1) + ' is not an object.');
    need(typeof r.id === 'string' && r.id, EF, 'Entry ' + (i + 1) + ' has no id.');
    need(!BY[r.id], EF, 'Entry id ' + r.id + ' appears more than once.');
    need(typeof r.hash === 'string' && typeof r.prev_hash === 'string' && typeof r.content_hash === 'string', EF, 'Entry ' + r.id + ' needs prev_hash, content_hash and hash.');
    if (chain.ok) { const why = checkEntry(r, prevHash); if (why) { chain.ok = false; chain.bad = r.id; chain.why = why; } else chain.checked++; }
    prevHash = r.hash;
    const withdrawn = !isObj(r.content), c = withdrawn ? {} : r.content;
    need(withdrawn ? isObj(r.withdrawn) : true, EF, 'Entry ' + r.id + ' has neither content nor a withdrawal marker.');
    const kind = withdrawn ? 'withdrawn' : c.kind;
    need(withdrawn || kind === 'transaction' || kind === 'event', EF, 'Entry ' + r.id + ' has an unknown kind "' + kind + '".');
    if (kind === 'transaction') {
      need(STAGES.indexOf(c.stage) >= 0, EF, 'Entry ' + r.id + ' has an unknown stage "' + c.stage + '".');
      need(isInt(c.amount), EF, 'Entry ' + r.id + ' needs amount as a whole number of minor units.');
      need(Array.isArray(c.parents), EF, 'Entry ' + r.id + ' has no parents list.');
    }
    if (kind === 'event') {
      need(EVENTS.indexOf(c.event) >= 0, EF, 'Entry ' + r.id + ' has an unknown event type "' + c.event + '".');
      need(typeof c.subject === 'string', EF, 'Event ' + r.id + ' has no subject.');
    }
    const cc = CB[c.country];
    const e = { env: r, raw: c, id: r.id, seq: i, kind: kind, withdrawn: withdrawn, withdrawnBy: null, stage: kind === 'transaction' ? c.stage : null, event: kind === 'event' ? c.event : null, subject: null,
      amt: kind === 'transaction' ? c.amount : 0, line: c.budget_line || null, modality: c.modality || null, country: c.country || null, region: cc ? cc.region : null, sub: c.programme || null,
      cat: c.counterparty_category || '', name: c.counterparty_name || null, donor: c.donor || null, date: c.occurred_on || '', recorded: c.recorded_at || '', admin1: c.admin1_region || null, lossReason: c.loss_reason || null,
      links: [], parents: [], kids: [], events: [], disputes: [], evidence: [], redactions: [], late: 0, recordedLate: 0, corrects: null, corrections: [], status: null,
      hash: r.hash, prev: r.prev_hash, contentHash: r.content_hash, dayRef: null, leaf: -1, attr: null, ds: null };
    BY[e.id] = e;
    return e;
  });
  E.forEach(e => {
    if (e.kind === 'withdrawn') { e.withdrawnBy = BY[e.env.withdrawn.by] || null; return; }
    if (e.kind === 'event') {
      const s = BY[e.raw.subject];
      need(s && s.seq < e.seq, EF, 'Event ' + e.id + ' is about ' + e.raw.subject + ', which is not an earlier entry.');
      e.subject = s; s.events.push(e);
      e.country = s.country; e.region = s.region; e.line = s.line; e.modality = s.modality;
      return;
    }
    e.raw.parents.forEach(l => {
      need(isObj(l) && typeof l.id === 'string' && isInt(l.amount), EF, 'Entry ' + e.id + ' has a parent link without an id and a whole-number amount.');
      const p = BY[l.id];
      need(p && p.seq < e.seq, EF, 'Entry ' + e.id + ' names parent ' + l.id + ', which is not an earlier entry.');
      e.links.push({ p: p, amt: l.amount });
      if (e.parents.indexOf(p) < 0) { e.parents.push(p); p.kids.push(e); }
    });
    if (e.raw.corrects) {
      const o = BY[e.raw.corrects];
      need(o && o.seq < e.seq, EF, 'Entry ' + e.id + ' corrects ' + e.raw.corrects + ', which is not an earlier entry.');
      e.corrects = o; o.corrections.push(e);
    }
  });

  /* ---- events change how earlier entries read; the entries themselves never change ---- */
  E.forEach(e => {
    if (e.kind !== 'transaction') return;
    (Array.isArray(e.raw.evidence) ? e.raw.evidence : []).forEach(d => e.evidence.push({ doc: d, by: null }));
    e.redactions = (Array.isArray(e.raw.redactions) ? e.raw.redactions : []).map(r => ({ raw: r, field: r.field, code: r.code, review_date: r.review_date || null, commitment: r.commitment || null, lifted: null }));
  });
  E.forEach(ev => {
    if (ev.kind !== 'event' || !ev.subject) return;
    const s = ev.subject, c = ev.raw;
    if (ev.event === 'evidence_added') (Array.isArray(c.evidence) ? c.evidence : []).forEach(d => s.evidence.push({ doc: d, by: ev }));
    else if (ev.event === 'dispute_opened') s.disputes.push({ open: ev, close: null });
    else if (ev.event === 'dispute_closed') { const d = s.disputes.filter(x => x.open.id === c.dispute)[0] || s.disputes.filter(x => !x.close)[0]; if (d) d.close = ev; }
    else if (ev.event === 'redaction_lifted') {
      const r = s.redactions.filter(x => x.field === c.field && !x.lifted)[0] || s.redactions.filter(x => x.field === c.field)[0];
      let ok = false;
      if (r && r.commitment && typeof c.salt === 'string') { try { ok = commitment(c.salt, c.field, c.value) === r.commitment; } catch (err) { ok = false; } }
      const lift = { by: ev, value: c.value, ok: ok, known: !!r };
      if (r) r.lifted = lift; else s.redactions.push({ raw: {}, field: c.field, code: null, review_date: null, commitment: null, lifted: lift });
      if (ok) {
        if (c.field === 'counterparty_name') s.name = c.value; else if (c.field === 'admin1_region') s.admin1 = c.value;
        else if (c.field === 'loss_reason') s.lossReason = c.value; else if (c.field === 'occurred_on') s.date = String(c.value);
      }
    }
  });

  /* ---- signed roots: each covers the next entry_count entries in log order ---- */
  const RF = 'data/roots.json';
  need(Array.isArray(raw.roots), RF, 'The file must contain a JSON list.');
  let p = 0;
  const DAYS = raw.roots.map((r, i) => {
    need(isObj(r) && typeof r.entries_root === 'string' && typeof r.date === 'string', RF, 'Root ' + (i + 1) + ' needs a date and an entries_root.');
    need(isInt(r.entry_count) && r.entry_count >= 0, RF, 'Root ' + (i + 1) + ' (' + r.date + ') needs a whole-number entry_count.');
    need(r.first_index === p, RF, 'Root ' + (i + 1) + ' (' + r.date + ') should start at entry index ' + p + ' but says ' + r.first_index + '.');
    need(p + r.entry_count <= E.length, RF, 'Roots cover more entries than data/entries.json contains (at ' + r.date + ').');
    const d = { raw: r, seq: r.seq, date: r.date, ms: parseDate(r.date), root: r.entries_root, rootHash: r.root_hash || '', manifest: isObj(r.manifest) ? r.manifest : null, entries: E.slice(p, p + r.entry_count), index: i, levels: null };
    d.entries.forEach((e, k) => { e.dayRef = d; e.leaf = k; if (!e.recorded) e.recorded = d.date; });
    p += r.entry_count;
    return d;
  });
  const uncovered = E.length - p;
  /* what changed between consecutive manifests: a signed trace of every revision to the other files */
  const fileChanges = [];
  DAYS.forEach((d, i) => {
    if (!d.manifest) return;
    const prev = i ? DAYS[i - 1].manifest : null, now = Object.assign({}, d.manifest.files || {}, { 'config.json (rules)': d.manifest.config_rules });
    const was = prev ? Object.assign({}, prev.files || {}, { 'config.json (rules)': prev.config_rules }) : {};
    const changed = Object.keys(now).filter(k => now[k] !== was[k]).concat(Object.keys(was).filter(k => !(k in now)));
    if (changed.length) fileChanges.push({ day: d, files: changed, first: !prev });
  });

  /* ---- time ---- */
  const MF = 'data/meta.json', meta = raw.meta;
  need(isObj(meta), MF, 'The file must contain a JSON object.');
  E.forEach(e => {
    const t = parseDate(e.date), r = parseDate(e.recorded);
    e.rms = isNaN(r) ? null : r;
    e.ms = !isNaN(t) ? t : e.rms;
    e.recordedLate = !isNaN(t) && !isNaN(r) && /^\d{4}-\d{2}-\d{2}/.test(e.date) ? Math.max(0, Math.round((r - t) / DAY)) : 0;
  });
  let asOfMs = parseDate(meta.as_of);
  if (isNaN(asOfMs)) asOfMs = E.reduce((m, e) => e.rms != null && e.rms > m ? e.rms : m, T0);
  const dayOf = ms => Math.round((ms - T0) / DAY);
  const d0 = new Date(T0);
  const monthIdx = ms => { const d = new Date(ms); return (d.getUTCFullYear() - d0.getUTCFullYear()) * 12 + d.getUTCMonth() - d0.getUTCMonth(); };
  const monthsElapsed = Math.max(1, monthIdx(asOfMs) + 1);
  const monthStarts = [];
  for (let i = 0; i < monthsElapsed; i++) monthStarts.push(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth() + i, 1));
  const mi = e => e.ms == null ? -1 : Math.max(0, Math.min(monthsElapsed - 1, monthIdx(e.ms)));
  const addWorkingDays = (ms, n) => { let t = ms; while (n > 0) { t += DAY; const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) n--; } return t; };

  /* ---- attribution: how much of each entry belongs to which allocation, and so to which donors ---- */
  const TX = E.filter(e => e.kind === 'transaction');
  const receipts = TX.filter(e => e.stage === 'receipt'), pledges = TX.filter(e => e.stage === 'pledge'), allocs = TX.filter(e => e.stage === 'allocation');
  receipts.forEach(r => { r.used = 0; });
  const addTo = (m, k, v) => { m.set(k, (m.get(k) || 0) + v); };
  TX.forEach(e => {
    const attr = new Map(), ds = {};
    if (e.stage === 'pledge' || e.stage === 'receipt') ds[e.donor || NO_DONOR] = 1;
    else if (e.stage === 'allocation') {
      attr.set(e, e.amt);
      const ls = e.links.filter(l => l.amt > 0), t = sum(ls, l => l.amt);
      ls.forEach(l => { if (l.p.stage === 'receipt') l.p.used += l.amt; const pd = l.p.ds || { [NO_DONOR]: 1 }; Object.keys(pd).forEach(k => { ds[k] = (ds[k] || 0) + pd[k] * l.amt / t; }); });
      if (!t) ds[NO_DONOR] = 1;
    } else {
      e.links.forEach(l => {
        const pa = l.p.attr; if (!pa) return;
        let t = 0; pa.forEach(v => { t += v; });
        if (t) pa.forEach((v, a) => addTo(attr, a, l.amt * v / t));
      });
      let t = 0; attr.forEach(v => { t += Math.abs(v); });
      if (t) attr.forEach((v, a) => Object.keys(a.ds).forEach(k => { ds[k] = (ds[k] || 0) + a.ds[k] * Math.abs(v) / t; }));
      else ds[NO_DONOR] = 1;
    }
    e.attr = attr; e.ds = ds;
  });
  E.forEach(e => { if (e.kind === 'event' && e.subject) e.ds = e.subject.ds; });

  /* ---- status, derived from the log (SPEC.md section 6) ---- */
  const verifiedAmt = e => Math.min(Math.abs(e.amt), sum(e.kids, k => k.stage === 'verification' ? sum(k.links, l => l.p === e ? l.amt : 0) : 0));
  const openDispute = e => e.disputes.some(d => !d.close);
  const due = e => { let m = NaN; e.parents.forEach(p => { const t = parseDate(p.raw.payment_due); if (!isNaN(t) && (isNaN(m) || t > m)) m = t; }); return m; };
  TX.forEach(e => { e.verifiedAmt = verifiedAmt(e); });
  /* deliveries and the rest first, then disbursements, whose status follows what they paid for */
  TX.forEach(e => {
    if (e.stage === 'disbursement') return;
    if (openDispute(e)) e.status = 'disputed';
    else if (UPSTREAM_STATUS[e.stage]) e.status = UPSTREAM_STATUS[e.stage];
    else if (e.stage === 'loss') e.status = 'writtenoff';
    else if (e.stage === 'verification') e.status = 'verified';
    else e.status = e.amt > 0 && e.verifiedAmt >= e.amt ? 'verified' : 'claimed';
  });
  TX.forEach(e => {
    if (e.stage !== 'disbursement') return;
    if (openDispute(e)) { e.status = 'disputed'; return; }
    if (isTransfer(e.line)) {
      const dl = e.kids.filter(k => k.stage === 'delivery');
      e.status = !dl.length ? 'transit' : dl.some(k => k.status === 'disputed') ? 'disputed' : dl.every(k => k.status === 'verified') ? 'verified' : 'claimed';
    } else e.status = e.amt > 0 && e.verifiedAmt >= e.amt ? 'verified' : 'claimed';
  });
  TX.forEach(e => {
    if (e.stage === 'commitment') { const t = parseDate(e.raw.payment_due); if (!isNaN(t) && t < asOfMs && !e.kids.some(k => k.stage === 'disbursement')) e.late = Math.round((asOfMs - t) / DAY); }
    else if (e.stage === 'disbursement') { const t = due(e); if (!isNaN(t) && e.ms != null && e.ms > t) e.late = Math.round((e.ms - t) / DAY); }
  });

  /* ---- per-allocation roll-up: every chart reads from this, which reads from the entries ---- */
  allocs.forEach(a => { a.transfer = isTransfer(a.line); a.committed = 0; a.disb = 0; a.delivered = 0; a.wo = 0; a.tv = 0; a.pm = 0; a.lateAmt = 0; a.vr = 0; a.dp = 0; });
  TX.forEach(e => {
    if (!e.attr || e.stage === 'allocation') return;
    const frac = e.amt ? 1 / e.amt : 0;
    e.attr.forEach((v, a) => {
      const f = v * frac; /* the share of this entry that belongs to allocation a */
      if (e.stage === 'commitment') { a.committed += v; if (e.late) a.lateAmt += v; }
      else if (e.stage === 'disbursement') {
        a.disb += v; if (e.late) a.lateAmt += v;
        if (!a.transfer) { if (e.status === 'disputed') a.dp += v; else a.vr += e.verifiedAmt * f; }
      } else if (e.stage === 'loss') a.wo += v;
      else if (e.stage === 'delivery') {
        a.delivered += v;
        if (isInt(e.raw.transfer_value)) a.tv += e.raw.transfer_value * f;
        if (isInt(e.raw.person_months)) a.pm += e.raw.person_months * f;
        if (a.transfer) { if (e.status === 'disputed') a.dp += v; else a.vr += e.verifiedAmt * f; }
      }
    });
  });
  allocs.forEach(a => {
    a.b = a.transfer ? { planned: a.amt - a.disb, transit: a.disb - a.delivered - a.wo, claimed: a.delivered - a.dp - a.vr, verified: a.vr, disputed: a.dp, writtenoff: a.wo }
      : { planned: a.amt - a.disb, transit: 0, claimed: a.disb - a.dp - a.vr, verified: a.vr, disputed: a.dp, writtenoff: 0 };
  });

  /* ---- flags, attestations, outcomes ---- */
  const FF = 'data/flags.json', AF = 'data/attestations.json', OF = 'data/outcomes.json';
  need(Array.isArray(raw.flags), FF, 'The file must contain a JSON list (an empty list is fine).');
  need(Array.isArray(raw.attestations), AF, 'The file must contain a JSON list (an empty list is fine).');
  const fcfg = isObj(cfg.flags) ? cfg.flags : {};
  const targetDays = Number.isFinite(+fcfg.response_target_working_days) && +fcfg.response_target_working_days > 0 ? +fcfg.response_target_working_days : null;
  const fstat = new Map((Array.isArray(fcfg.statuses) ? fcfg.statuses : []).filter(x => x && x.key).map(x => [x.key, x]));
  const fcat = new Map((Array.isArray(fcfg.categories) ? fcfg.categories : []).filter(x => x && x.key).map(x => [x.key, x]));
  function makeFlag(r) {
    const raised = parseDate(r.raised_at), st = fstat.get(r.status) || { key: r.status, label: r.status || '', state: r.closed_at ? 'closed' : 'open' };
    let dueMs = parseDate(r.response_due);
    if (isNaN(dueMs)) dueMs = !isNaN(raised) && targetDays ? addWorkingDays(raised, targetDays) : null;
    const closed = parseDate(r.closed_at);
    const f = { raw: r, id: r.id, entry: r.entry_id, raisedMs: isNaN(raised) ? null : raised, category: r.category, categoryLabel: fcat.has(r.category) ? fcat.get(r.category).label : (r.category || ''), note: r.note || '', status: r.status, st: st, response: r.response || '', closedMs: isNaN(closed) ? null : closed, dueMs: dueMs, local: !!r.local };
    f.open = st.state === 'open'; f.closed = st.state === 'closed'; f.upheld = !!st.upheld;
    f.overdue = f.open && f.dueMs != null && f.dueMs < asOfMs;
    return f;
  }
  const FLAGS = raw.flags.map((r, i) => { need(isObj(r) && r.id, FF, 'Flag ' + (i + 1) + ' has no id.'); return makeFlag(r); });
  const ATT = raw.attestations.map((r, i) => { need(isObj(r) && r.id, AF, 'Attestation ' + (i + 1) + ' has no id.'); const ms = parseDate(r.date); return { raw: r, id: r.id, ms: isNaN(ms) ? null : ms }; });
  const lastAtt = ATT.filter(a => a.ms != null).sort((a, b) => a.ms - b.ms).pop() || null;
  const out = raw.outcomes;
  need(out == null || isObj(out) || Array.isArray(out), OF, 'The file must contain a JSON object with a countries list.');
  const outList = Array.isArray(out) ? out : (out && Array.isArray(out.countries) ? out.countries : []);
  const OUT = {};
  outList.forEach(o => { if (isObj(o) && o.country) OUT[o.country] = o; });
  const outNotes = isObj(out) && !Array.isArray(out) ? out : {};

  const donors = Array.from(new Set(pledges.concat(receipts).map(e => e.donor || NO_DONOR)));
  donors.sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));

  const ipol = isObj(cfg.integrity) && isObj(cfg.integrity.witness_policy) ? cfg.integrity.witness_policy : {};
  const witnessPolicy = { required: isInt(ipol.required) && ipol.required >= 0 ? ipol.required : 0, withinDays: isInt(ipol.within_days) && ipol.within_days >= 0 ? ipol.within_days : 0 };

  const M = { cfg, meta, V, label, isTransfer, cur, keys, ledgerId: cfg.ledger.id, C, CB, PLAN, planInfo, linePlan, sought, E, TX, BY, DAYS, uncovered, fileChanges, chain, receipts, pledges, allocs, FLAGS, ATT, lastAtt, OUT, outNotes, donors,
    T0, asOfMs, asOf: isoDate(asOfMs), dayOf, monthsElapsed, monthStarts, duration, mi, addWorkingDays, makeFlag, targetDays, witnessPolicy,
    lastDay: DAYS.length ? DAYS[DAYS.length - 1] : null,
    withdrawnCount: E.filter(e => e.withdrawn).length, eventCount: E.filter(e => e.kind === 'event').length };
  M.lineKeys = Array.from(V.line.keys());
  M.transferLines = M.lineKeys.filter(isTransfer);
  M.overheadLines = M.lineKeys.filter(k => !isTransfer(k));
  const cpms = C.map(c => cAgg(M, c.code).cpm).filter(x => x);
  M.medCpm = median(cpms);
  M.medCpy = median(C.map(c => c.cpy).filter(x => x));
  return M;
}

/* A root's witness state under the policy in config: "met", "pending" (inside the window) or "overdue". validCount is the number of checked, valid co-signatures. */
export function witnessState(M, day, validCount) {
  if (validCount >= M.witnessPolicy.required) return 'met';
  const age = isNaN(day.ms) ? 0 : Math.round((M.asOfMs - day.ms) / DAY);
  return age > M.witnessPolicy.withinDays ? 'overdue' : 'pending';
}

/* ---------- filters ---------- */
export const FILTER_KEYS = ['donor', 'line', 'region', 'country', 'modality', 'status', 'stage', 'q', 'under'];
export const dimOn = F => !!(F.line || F.region || F.country || F.modality);
export function mDim(o, F) {
  return (!F.line || o.line === F.line) && (!F.region || o.region === F.region) && (!F.country || o.country === F.country) && (!F.modality || o.modality === F.modality);
}
function isUnder(e, id, seen) {
  if (e.id === id) return true;
  seen = seen || {};
  if (seen[e.id]) return false;
  seen[e.id] = 1;
  if (e.subject) return isUnder(e.subject, id, seen);
  return e.parents.some(p => isUnder(p, id, seen));
}
/* An entry matches a status filter if it has that status, or has an upstream
   status that config maps onto it (amount_status). */
export function statusMatch(M, e, s) {
  if (!e.status) return false;
  if (e.status === s) return true;
  const v = M.V.status.get(e.status);
  return !!v && v.amount_status === s;
}
export function mEntry(M, e, F) {
  if (!mDim(e, F)) return false;
  if (F.donor && !(e.ds && e.ds[F.donor])) return false;
  if (F.status && !statusMatch(M, e, F.status)) return false;
  if (F.stage && e.stage !== F.stage && e.event !== F.stage && !(F.stage === 'withdrawn' && e.withdrawn)) return false;
  if (F.under && !isUnder(e, F.under)) return false;
  if (F.q) {
    const c = M.CB[e.country];
    const hay = [e.id, e.date, e.recorded, e.stage ? M.label('stage', e.stage) : '', e.event ? M.label('event', e.event) : '', c ? c.name : '', e.line ? M.label('line', e.line) : '', e.cat, e.name || '', e.sub || '', e.donor || '', e.status ? M.label('status', e.status) : '', e.subject ? e.subject.id : '', e.hash].join(' ').toLowerCase();
    if (hay.indexOf(F.q.toLowerCase()) < 0) return false;
  }
  return true;
}

/* ---------- aggregates ---------- */
export function agg(M, F) {
  const A = M.allocs.filter(a => mDim(a, F) && (!F.donor || a.ds[F.donor])), w = a => F.donor ? a.ds[F.donor] : 1, s = f => sum(A, a => f(a) * w(a)), o = { A: A };
  o.alloc = s(a => a.amt); o.committed = s(a => a.committed); o.disb = s(a => a.disb); o.delivered = s(a => a.delivered); o.wo = s(a => a.wo); o.late = s(a => a.lateAmt);
  AMOUNT_STATUSES.forEach(k => { o[k] = s(a => a.b[k]); });
  o.verDel = s(a => a.transfer ? a.b.verified : 0); o.ohDisb = s(a => a.transfer ? 0 : a.disb); o.trDisb = o.disb - o.ohDisb;
  o.tvByLine = {}; o.disbByLine = {};
  M.lineKeys.forEach(k => { o.tvByLine[k] = s(a => a.line === k ? a.tv : 0); o.disbByLine[k] = s(a => a.line === k ? a.disb : 0); });
  o.tv = s(a => a.tv); o.delCost = o.delivered - o.tv;
  o.plan = F.donor ? null : sum(M.PLAN.filter(p => mDim(p, F)), p => p.amt);
  if (dimOn(F)) { o.pledged = null; o.received = null; }
  else {
    o.pledged = sum(M.pledges, e => !F.donor || e.donor === F.donor ? e.amt : 0);
    o.received = sum(M.receipts, e => !F.donor || e.donor === F.donor ? e.amt : 0);
  }
  const cs = M.C.filter(c => (!F.region || c.region === F.region) && (!F.country || c.code === F.country));
  o.target = sum(cs, c => c.people); o.countries = cs.length; o.reached = 0; o.active = 0;
  cs.forEach(c => { const pm = sum(A, a => a.country === c.code ? a.pm * w(a) : 0); if (pm > 0) o.active++; o.reached += Math.min(c.people, pm / M.monthsElapsed); });
  return o;
}

export function cAgg(M, code) {
  const A = M.allocs.filter(a => a.country === code), o = { A: A }, c = M.CB[code];
  o.amt = sum(A, a => a.amt); o.committed = sum(A, a => a.committed); o.disb = sum(A, a => a.disb); o.delivered = sum(A, a => a.delivered);
  o.wo = sum(A, a => a.wo); o.pm = sum(A, a => a.pm); o.tv = sum(A, a => a.tv); o.late = sum(A, a => a.lateAmt); o.disputed = sum(A, a => a.b.disputed);
  o.ohDisb = sum(A, a => a.transfer ? 0 : a.disb);
  o.reached = Math.min(c ? c.people : 0, o.pm / M.monthsElapsed);
  o.cpm = o.pm ? o.delivered / o.pm : null;
  return o;
}

/* Per-month series for one country: money paid out and people reached, by the date things occurred. */
export function countrySeries(M, code) {
  const n = M.monthsElapsed, spend = new Array(n).fill(0), reach = new Array(n).fill(0), c = M.CB[code];
  M.TX.forEach(e => {
    if (e.country !== code || e.ms == null) return;
    const m = M.mi(e);
    if (e.stage === 'disbursement') spend[m] += e.amt;
    if (e.stage === 'delivery' && e.raw.person_months) {
      const months = Math.max(1, +e.raw.months_covered || 1), ppl = +e.raw.people_per_month || e.raw.person_months / months;
      for (let k = 0; k < months; k++) if (m - k >= 0) reach[m - k] += ppl;
    }
  });
  for (let i = 0; i < n; i++) reach[i] = Math.max(0, Math.min(c ? c.people : reach[i], reach[i]));
  return { spend, reach };
}

/* Rows for the money-flow diagram and table. */
export function tuples(M, F, mode) {
  const t = [];
  if (mode === 'plan') {
    const tot = M.sought, sh = M.pledges.filter(p => p.amt > 0).map(p => [p.donor || NO_DONOR, tot ? p.amt / tot : 0]);
    const un = tot ? 1 - sum(M.pledges, p => p.amt) / tot : 1;
    if (un > 0) sh.push([UNPLEDGED, un]);
    M.PLAN.forEach(p => sh.forEach(s => t.push({ donor: s[0], line: p.line, region: p.region, country: p.country, modality: p.modality, status: 'planned', amt: p.amt * s[1] })));
  } else {
    M.allocs.forEach(a => Object.keys(a.ds).forEach(d => AMOUNT_STATUSES.forEach(s => { if (a.b[s] > 0) t.push({ donor: d, line: a.line, region: a.region, country: a.country, modality: a.modality, status: s, amt: a.b[s] * a.ds[d] }); })));
    M.receipts.forEach(r => { const un = r.amt - r.used; if (un > 0.5) t.push({ donor: r.donor || NO_DONOR, line: UNALLOCATED, amt: un }); });
  }
  return t.filter(x => (!F.donor || x.donor === F.donor) && (x.line === UNALLOCATED ? (!dimOn(F) && !F.status) : (mDim(x, F) && (!F.status || x.status === F.status))));
}

export function ancestors(e) {
  const out = [], seen = {};
  (function up(x) { x.parents.forEach(p => { if (!seen[p.id]) { seen[p.id] = 1; out.push(p); up(p); } }); })(e);
  return out.sort((a, b) => a.seq - b.seq);
}
export function descendants(e) {
  const out = [], seen = {};
  (function dn(x) { x.kids.forEach(k => { if (!seen[k.id]) { seen[k.id] = 1; out.push(k); dn(k); } }); })(e);
  return out.sort((a, b) => a.seq - b.seq);
}
