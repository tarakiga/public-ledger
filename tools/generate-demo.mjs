#!/usr/bin/env node
/*
 * Demo data generator for ledger format v2 (SPEC.md).
 * Writes config.json (demo), data/*.json and data/history/plan.v1.json.
 *
 * The plan baseline uses figures published on 3 November 2021. Everything
 * else (receipts, contracts, payments, deliveries, verifications, suppliers,
 * disputes, flags, attestations) is synthetic, produced by a seeded random
 * generator.
 *
 * Every output file is byte-identical on every run. That includes the
 * signatures: the signing keys are DEMO KEYS derived from a seed published in
 * tools/lib/demo-keys.mjs, so their private halves are public and they prove
 * nothing. Salts for redaction commitments also come from the seeded
 * generator; a real publisher draws them from a secure random source and
 * keeps them secret until a redaction is lifted.
 *
 * Usage: node tools/generate-demo.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sha256, GENESIS, sealEntries, commitment, merkleRoot, configRulesHash, keyFingerprint, MANIFEST_FILES } from '../assets/core.js';
import { buildModel, cAgg, countrySeries, sum as msum } from '../assets/model.js';
import { buildRoot, jsonLines, jsonPretty } from './lib/build.mjs';
import { demoKeys } from './lib/demo-keys.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ================= utilities ================= */
function rng(seed) { let a = seed >>> 0; return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const R = rng(20211103);
const rnd = (a, b) => a + (b - a) * R();
const ri = (a, b) => Math.floor(rnd(a, b + 1));
const pick = a => a[Math.floor(R() * a.length)];
const sum = (a, f) => a.reduce((s, x) => s + (f ? f(x) : x), 0);
function fixSum(arr, key, total) { const d = total - sum(arr, x => x[key]); let m = arr[0]; arr.forEach(x => { if (x[key] > m[key]) m = x; }); m[key] += d; }
/* money is held as integer thousands of the base currency while generating, and written in its minor units (exponent 2) */
const U = 100000;
const T0 = Date.UTC(2022, 0, 1), ASOF = 150;
function dstr(d) { return new Date(T0 + d * 864e5).toISOString().slice(0, 10); }
function addWD(d, n) { while (n > 0) { d++; const w = new Date(T0 + d * 864e5).getUTCDay(); if (w !== 0 && w !== 6) n--; } return d; }

/* ================= plan baseline (published figures) ================= */
const LINES = { food: { n: 'Food and its delivery', plan: 3500000 }, cash: { n: 'Cash and food vouchers', plan: 2000000 }, country: { n: 'Country-specific costs', plan: 700000 }, global: { n: 'Global and regional operations', plan: 400000 } };
const REG = { SECA: 'South East & Central Asia', MENA: 'Middle East & Northern Africa', WCA: 'West & Central Africa', SA: 'Southern Africa', EA: 'Eastern Africa', LAC: 'Latin America & Caribbean', GLB: 'Global / not country-specific' };
const MOD = { food: 'In-kind food', cash: 'Cash', voucher: 'Vouchers', ops: 'Operations' };
const STG = { pledge: 'Pledge', receipt: 'Receipt', allocation: 'Allocation', commitment: 'Commitment', disbursement: 'Disbursement', delivery: 'Delivery', loss: 'Loss or write-off', verification: 'Verification' };
const SO = { pledge: 0, receipt: 1, allocation: 2, commitment: 3, disbursement: 4, delivery: 5, loss: 6, verification: 7 };
const TAGS = { conflict: 'active conflict', landlocked: 'landlocked', access: 'access constraints', island: 'island supply chain', drought: 'drought', economic: 'economic crisis', flood: 'seasonal flooding', insecurity: 'urban insecurity', 'import': 'import dependent' };
const TOP = [
  ['COD', 'DR Congo', 'SA', 6729000, 117.6, 113.9, 0, ['conflict', 'access'], 'Lowest planned cost per person in the top ten. The plan covers a very large caseload with partial rations and shorter assistance periods, so less is spent per person, not because delivery is cheap.'],
  ['AFG', 'Afghanistan', 'SECA', 5500000, 381.3, 88.1, 0, ['conflict', 'landlocked'], 'Landlocked, with winter pre-positioning needed before mountain roads close.'],
  ['YEM', 'Yemen', 'MENA', 5105000, 792.9, 439.9, 47000, ['conflict', 'access', 'import'], 'Highest planned cost per person. Almost all food is imported through contested ports, rations are close to full for twelve months, and fuel and escorts add to every tonne moved.'],
  ['ETH', 'Ethiopia', 'EA', 4733000, 559.8, 43.7, 401000, ['conflict', 'landlocked', 'access'], 'Landlocked. Access to the north depends on negotiated convoys and airlift.'],
  ['SDN', 'Sudan', 'EA', 2697000, 300.3, 152.8, 0, ['conflict', 'economic'], 'Currency instability raises the cost of local purchase and cash transfers.'],
  ['SSD', 'South Sudan', 'EA', 2521000, 519.0, 118.2, 108000, ['conflict', 'landlocked', 'access', 'flood'], 'Landlocked with seasonal flooding. A large share of food moves by river barge and airdrop, the most expensive delivery modes.'],
  ['VEN', 'Venezuela', 'LAC', 2300000, 65.3, 0, 0, ['economic'], 'Plan is food only (school-based meals), which keeps cost per person low.'],
  ['HTI', 'Haiti', 'LAC', 1338000, 14.9, 17.3, 0, ['island', 'insecurity'], 'Small planned budget relative to caseload. Short assistance periods.'],
  ['SYR', 'Syria', 'MENA', 1273000, 383.9, 125.7, 0, ['conflict', 'access'], 'Cross-line and cross-border delivery with high security and fuel costs.'],
  ['PAK', 'Pakistan', 'SECA', 991000, 25.1, 17.0, 0, ['drought'], 'Short, targeted lean-season assistance.']];
const OTH = [
  ['HND', 'Honduras', 'LAC', 5, 1, .7, ['drought']], ['GTM', 'Guatemala', 'LAC', 5, .9, .7, ['drought']], ['SLV', 'El Salvador', 'LAC', 2, .9, .8, []], ['NIC', 'Nicaragua', 'LAC', 2, 1, .6, ['drought']],
  ['SOM', 'Somalia', 'EA', 9, 1.5, .7, ['conflict', 'drought', 'access']], ['KEN', 'Kenya', 'EA', 5, .9, .6, ['drought']], ['UGA', 'Uganda', 'EA', 2, .8, .5, ['landlocked']], ['BDI', 'Burundi', 'EA', 1.5, .9, .3, ['landlocked']], ['DJI', 'Djibouti', 'EA', .5, 1.1, .5, []],
  ['MDG', 'Madagascar', 'SA', 6, 1.3, .3, ['drought', 'island']], ['MOZ', 'Mozambique', 'SA', 6, 1.2, .4, ['conflict', 'access']], ['ZWE', 'Zimbabwe', 'SA', 7, .9, .6, ['landlocked', 'economic']], ['MWI', 'Malawi', 'SA', 3, .8, .6, ['landlocked']], ['ZMB', 'Zambia', 'SA', 3, .8, .6, ['landlocked']], ['AGO', 'Angola', 'SA', 4, 1, .4, ['drought']], ['TZA', 'Tanzania', 'SA', 2, .8, .5, []], ['LSO', 'Lesotho', 'SA', 1, .9, .7, ['landlocked']], ['SWZ', 'Eswatini', 'SA', .8, .9, .7, ['landlocked']], ['NAM', 'Namibia', 'SA', .8, 1, .6, ['drought']],
  ['NGA', 'Nigeria', 'WCA', 9, 1.2, .6, ['conflict', 'access']], ['BFA', 'Burkina Faso', 'WCA', 5, 1.4, .5, ['conflict', 'landlocked', 'access']], ['NER', 'Niger', 'WCA', 4, 1.2, .5, ['conflict', 'landlocked']], ['MLI', 'Mali', 'WCA', 3.5, 1.4, .5, ['conflict', 'landlocked', 'access']], ['TCD', 'Chad', 'WCA', 3, 1.3, .4, ['landlocked', 'access']], ['CMR', 'Cameroon', 'WCA', 3, 1.1, .5, ['conflict']], ['CAF', 'Central African Republic', 'WCA', 3.5, 1.6, .3, ['conflict', 'landlocked', 'access']], ['SLE', 'Sierra Leone', 'WCA', 1.5, .8, .6, []], ['LBR', 'Liberia', 'WCA', 1, .9, .5, []], ['MRT', 'Mauritania', 'WCA', 1, 1, .6, ['drought']], ['GIN', 'Guinea', 'WCA', 1, .8, .5, []], ['SEN', 'Senegal', 'WCA', 1, .8, .7, ['drought']], ['TGO', 'Togo', 'WCA', .5, .8, .6, []], ['BEN', 'Benin', 'WCA', .5, .8, .6, []]];
const C = [], CB = {};
TOP.forEach(t => C.push({ code: t[0], name: t[1], region: t[2], people: t[3], ff: Math.round(t[4] * 1000), cf: Math.round(t[5] * 1000), p5: t[6], tags: t[7], ctx: t[8], top: true }));
(function () {
  /* 33 other countries: invented split. Region people totals are forced by the published regional table. */
  const REGP = { LAC: 1493000, EA: 1764000, SA: 2734000, WCA: 2850000 };
  const oth = OTH.map(o => ({ code: o[0], name: o[1], region: o[2], w: o[3], k: o[4], cs: o[5], tags: o[6], p5: o[0] === 'MDG' ? 28000 : 0, top: false, ctx: '' }));
  Object.keys(REGP).forEach(r => { const l = oth.filter(o => o.region === r), tw = sum(l, o => o.w); l.forEach(o => { o.people = Math.round(o.w / tw * REGP[r] / 1000) * 1000; }); fixSum(l, 'people', REGP[r]); });
  const FO = 4226300 - sum(C, c => c.ff), CO = 2370000 - sum(C, c => c.cf);
  const fw = sum(oth, o => o.people * o.k * (1 - o.cs)), cw = sum(oth, o => o.people * o.k * o.cs);
  oth.forEach(o => { o.ff = Math.round(o.people * o.k * (1 - o.cs) / fw * FO); o.cf = Math.round(o.people * o.k * o.cs / cw * CO); });
  fixSum(oth, 'ff', FO); fixSum(oth, 'cf', CO); oth.forEach(o => C.push(o));
})();
C.forEach((c, i) => { c.i = i; CB[c.code] = c; c.pFood = Math.round(c.ff * 3500000 / 4226300); c.pCash = Math.round(c.cf * 2000000 / 2370000); });
fixSum(C, 'pFood', 3500000); fixSum(C, 'pCash', 2000000);
C.forEach(c => {
  const oh = c.ff + c.cf - c.pFood - c.pCash; c.pCountry = Math.round(oh * 7 / 11); c.pGlob = oh - c.pCountry;
  c.vs = c.cf === 0 ? 0 : (c.top ? (c.cf > 80000 ? .35 : 0) : (c.i % 3 === 0 ? 1 : 0)); c.pVou = Math.round(c.pCash * c.vs); c.pCashC = c.pCash - c.pVou;
  c.insecure = c.tags.indexOf('conflict') >= 0; c.full = c.ff + c.cf; c.cpy = c.full * 1000 / c.people;
});
CB.GLB = { code: 'GLB', name: 'Global (not country-specific)', region: 'GLB', tags: [] };
const UNALLOC = 700000 - sum(C, c => c.pCountry);
const SELF = 'Public Ledger (this system)';
const GSUB = [['Supply lines and aviation', 118000, 'Aviation and supply chain services'], ['Management and administration', 92000, 'Staff costs by grade band'], ['Freight contracting', 46000, 'Freight broker'], ['Hunger monitoring and assessment', 38000, 'Assessment and data services'], ['IT and data systems', 31400, 'IT and telecoms vendor'], ['Independent audit and evaluation', 24000, 'External auditor'], ['Risk management', 21000, 'Risk and compliance services'], ['Regional bureaux', 20000, 'Staff costs by grade band'], [SELF, 9600, 'Software, hosting and independent witness fees']];
const CSUBS = [['Security', 'Security services provider', 'sec'], ['Offices and premises', 'Premises and utilities', null], ['Monitoring of distributions and results', 'Third-party monitor', 'mon'], ['Programme design and assessment', 'Assessment and design services', null], ['Local IT and communications', 'IT and telecoms vendor', null]];
const PLAN = [];
C.forEach(c => {
  PLAN.push({ country: c.code, budget_line: 'food', modality: 'food', amount: c.pFood * U });
  if (c.pCashC) PLAN.push({ country: c.code, budget_line: 'cash', modality: 'cash', amount: c.pCashC * U });
  if (c.pVou) PLAN.push({ country: c.code, budget_line: 'cash', modality: 'voucher', amount: c.pVou * U });
  PLAN.push({ country: c.code, budget_line: 'country', modality: 'ops', amount: c.pCountry * U });
});
PLAN.push({ country: 'GLB', budget_line: 'country', modality: 'ops', amount: UNALLOC * U, note: 'Rounding difference in the published plan' });
GSUB.forEach(g => PLAN.push(Object.assign({ country: 'GLB', budget_line: 'global', modality: 'ops', programme: g[0], amount: g[1] * U }, g[0] === SELF ? { highlight: true, note: 'The cost of publishing this record is itself overhead and is shown here.' } : {})));

/* ================= synthetic ledger (everything below the plan is invented) ================= */
const SUP = { com: ['Harrowgate Grain Trading', 'Meridian Pulses Ltd', 'Solvane Agri Exports', 'Kestrel Milling Co', 'Orrin & Vale Commodities', 'Tamsin Oilseed Works'], tr: ['Bluewater Freight Lines', 'Caldera Haulage', 'Northgate Air Cargo', 'Riverbend Barge Operators', 'Ashdown Trucking Cooperative'], fsp: ['Lumen Mobile Money', 'Castellan Agency Banking', 'Pioneer Remit'], vou: ['Greenmarket Retailers Association', 'Savanna Traders Voucher Network'], mon: ['Fieldmark Monitoring', 'Three Rivers Assurance', 'Tallis Verification Group'], sec: ['Halcyon Site Security', 'Wardline Protective Services'] };
const E = [];
function mk(o) {
  o.parents = o.parents || []; o.kids = []; o.evidence = []; o.redactions = [];
  if (o.parents.length && o.stage !== 'receipt') { const p = o.parents[0]; ['line', 'modality', 'country', 'region', 'ds', 'sub'].forEach(k => { if (o[k] === undefined) o[k] = p[k]; }); }
  E.push(o); o.parents.forEach(p => p.kids.push(o)); return o;
}
const allocs = [];
C.forEach(c => {
  const a = rnd(.3, .56) * (c.top ? 1.08 : 1);
  [['food', 'food', c.pFood], ['cash', 'cash', c.pCashC], ['cash', 'voucher', c.pVou], ['country', 'ops', c.pCountry]].forEach(x => {
    if (!x[2]) return;
    allocs.push(mk({ stage: 'allocation', day: ri(10, 70), amt: Math.round(x[2] * a * rnd(.88, 1.12)), line: x[0], modality: x[1], country: c.code, region: c.region, cat: 'Internal allocation', status: 'planned' }));
  });
});
GSUB.forEach(g => allocs.push(mk({ stage: 'allocation', day: ri(8, 40), amt: Math.round(g[1] * rnd(.4, .52)), line: 'global', modality: 'ops', country: 'GLB', region: 'GLB', sub: g[0], cat: 'Internal allocation', status: 'planned' })));
const DON = ['Donor A', 'Donor B', 'Donor C', 'Donor D', 'Donor E', 'Donor F', 'Donor G', 'Donor H'], DW = [.26, .19, .14, .11, .09, .08, .07, .06];
const receipts = [];
(function () {
  const T = sum(allocs, a => a.amt), RT = Math.round(T / .94);
  DON.forEach((d, i) => {
    const rec = Math.round(RT * DW[i]), ratio = i === 5 ? 1 : rnd(.5, .78);
    const pl = mk({ stage: 'pledge', day: ri(0, 6), amt: i === 5 ? rec : Math.ceil(rec / ratio / 1000) * 1000, donor: d, cat: 'Donor (anonymised)', status: 'planned', ds: { [d]: 1 } });
    const n = i < 4 ? 3 : 2; let left = rec;
    for (let k = 0; k < n; k++) {
      const amt = k === n - 1 ? left : Math.round(rec * rnd(.3, .45)); left -= amt;
      receipts.push(mk({ stage: 'receipt', day: Math.max(pl.day + 1, ri(4 + k * 22, 14 + k * 24)), amt: amt, donor: d, parents: [pl], cat: 'Donor (anonymised)', status: 'planned', ds: { [d]: 1 }, tranche: k + 1, cap: Math.round(amt * .945), used: 0 }));
    }
  });
  mk({ stage: 'pledge', day: 41, amt: 150000, donor: 'Donor I', cat: 'Donor (anonymised)', status: 'planned', ds: { 'Donor I': 1 }, note: 'No cash has been received against this pledge at the reporting date.' });
  receipts.sort((a, b) => a.day - b.day); let p = 0;
  allocs.slice().sort((a, b) => a.day - b.day).forEach(a => {
    let need = a.amt; a.from = []; a.ds = {};
    while (need > 0) {
      const r = receipts[p]; if (!r) { a.amt -= need; break; }
      const take = Math.min(need, r.cap);
      if (take > 0) { a.from.push({ r: r, amt: take }); a.parents.push(r); r.kids.push(a); r.cap -= take; r.used += take; need -= take; a.ds[r.donor] = (a.ds[r.donor] || 0) + take; a.day = Math.max(a.day, r.day + 2); }
      if (r.cap === 0) p++;
    }
    Object.keys(a.ds).forEach(k => { a.ds[k] = a.ds[k] / a.amt; });
  });
})();
const LOSS = ['Spoilage in storage', 'Looting of warehouse stock', 'Suspected diversion', 'Transit damage', 'Failed transfers not recovered from provider'];
function commit(a, amt, cat, name, sub) { const day = a.day + ri(4, 22); if (day > ASOF - 3 || amt <= 0) return null; return mk({ stage: 'commitment', day: day, amt: amt, parents: [a], cat: cat, name: name || null, sub: sub || a.sub, status: 'planned' }); }
allocs.forEach(a => {
  const c = CB[a.country], cs = [], tot = Math.round(a.amt * rnd(.62, .96));
  if (a.line === 'food') { if (c.top) { const x = Math.round(tot * rnd(.55, .65)); cs.push(commit(a, x, 'Commodity supplier', pick(SUP.com))); cs.push(commit(a, tot - x, 'Transport and logistics', pick(SUP.tr))); } else cs.push(commit(a, tot, 'Commodity supplier', pick(SUP.com))); }
  else if (a.modality === 'cash') cs.push(commit(a, tot, 'Financial service provider', pick(SUP.fsp)));
  else if (a.modality === 'voucher') cs.push(commit(a, tot, 'Voucher retailer network', pick(SUP.vou)));
  else if (a.line === 'country') {
    const st = Math.round(tot * rnd(.36, .5)); cs.push(commit(a, st, 'Staff costs by grade band', null, 'Programme staff'));
    let rest = tot - st; const s1 = CSUBS[c.i % 5];
    if (c.top) { const x = Math.round(rest * .5); cs.push(commit(a, x, 'Security services provider', pick(SUP.sec), 'Security')); rest -= x; const s2 = CSUBS[1 + c.i % 4]; cs.push(commit(a, rest, s2[1], s2[2] ? pick(SUP[s2[2]]) : null, s2[0])); }
    else cs.push(commit(a, rest, s1[1], s1[2] ? pick(SUP[s1[2]]) : null, s1[0]));
  }
  else { const g = GSUB.filter(x => x[0] === a.sub)[0]; cs.push(commit(a, tot, g[2], null, a.sub)); }
  cs.forEach(k => {
    if (!k) return; const transfer = a.line === 'food' || a.line === 'cash';
    const late = R() < .15 ? ri(9, 38) : 0; const day = k.day + ri(5, 26) + late;
    k.due = day - late; /* the contract's payment date; lateness is derived from it */
    if (day > ASOF) return;
    const d = mk({ stage: 'disbursement', day: day, amt: Math.round(k.amt * rnd(.5, .95)), parents: [k], cat: k.cat, name: k.name, status: transfer ? 'transit' : 'claimed' });
    if (!transfer) { if (R() < .28 && d.day + 12 <= ASOF) { mk({ stage: 'verification', day: d.day + ri(8, 12), amt: d.amt, parents: [d], cat: 'External auditor', name: 'Three Rivers Assurance', status: 'verified', overhead: true }); d.status = 'verified'; } return; }
    let lamt = 0;
    if (R() < (a.line === 'food' ? .13 : .05)) {
      const ld = d.day + ri(3, 15); if (ld <= ASOF) {
        lamt = Math.max(1, Math.round(d.amt * rnd(.008, .05)));
        mk({ stage: 'delivery', day: ld, amt: lamt, parents: [d], cat: 'Loss or write-off', name: null, status: 'writtenoff', loss: true, lossReason: a.line === 'food' ? pick(LOSS.slice(0, 4)) : LOSS[4] });
      }
    }
    const dd = d.day + (a.line === 'food' ? ri(10, 34) : ri(4, 16)); if (dd > ASOF) return;
    const amt = Math.min(Math.round(d.amt * rnd(.55, .97)), d.amt - lamt);
    let tvs = a.line === 'food' ? .66 + rnd(-.03, .03) : (a.modality === 'cash' ? rnd(.93, .96) : rnd(.9, .93));
    if (a.line === 'food') ['landlocked', 'conflict', 'access'].forEach(t => { if (c.tags.indexOf(t) >= 0) tvs -= .055; });
    const cpm = c.full / (c.people * 12), pm = amt / (cpm * rnd(.9, 1.4)), months = Math.max(1, Math.min(5, Math.round((dd - a.day) / 30)));
    const del = mk({ stage: 'delivery', day: dd, amt: amt, parents: [d], cat: a.line === 'food' ? 'Distribution to households' : 'Transfers credited to households', name: null, status: 'claimed', tv: Math.round(amt * tvs), pm: pm, months: months, people: Math.round(pm / months), admin1: 'Admin-1 area ' + ri(1, 9) });
    d.status = 'claimed';
    if (R() < .08) { del.status = 'disputed'; d.status = 'disputed'; return; }
    const vd = dd + ri(6, 25);
    if (vd <= ASOF && R() < .6) {
      const full = R() < .7, vamt = full ? amt : Math.round(amt * rnd(.5, .9));
      mk({ stage: 'verification', day: vd, amt: vamt, parents: [del], cat: 'Independent monitor', name: pick(SUP.mon), status: 'verified', partial: !full });
      if (full) { del.status = 'verified'; d.status = 'verified'; }
    }
  });
});
(function () { /* corrections are new entries that reference the old one */
  const cm = E.filter(e => e.stage === 'commitment'); [7, 33, 61, 90].forEach(i => {
    const o = cm[i]; if (!o) return; const day = Math.min(ASOF, o.day + ri(6, 20));
    mk({ stage: 'commitment', day: day, amt: -Math.round(o.amt * rnd(.01, .03)), parents: o.parents.slice(), corrects: o, cat: o.cat, name: o.name, sub: o.sub, status: 'planned', note: 'Correction. Contract value amended after final tonnage or scope was confirmed. The original entry is unchanged.' });
  });
})();
E.forEach((e, i) => { e._i = i; });
E.sort((a, b) => a.day - b.day || SO[a.stage] - SO[b.stage] || a._i - b._i);
E.forEach(e => { e.date = dstr(e.day); e.cur = 'USD'; e.fx = '1'; e.namePub = e.name || null; e.admin1pub = e.admin1 || null; e.pubDate = e.date; e.salts = {}; });
receipts.forEach((r, i) => { if (i % 4 === 1) { r.cur = 'EUR'; r.fx = '1.09'; } else if (i % 5 === 2) { r.cur = 'GBP'; r.fx = '1.31'; } });

/* ---- redactions and evidence ---- */
/* A second seeded stream for everything format v2 added, so the money in the demo stays as it was. */
const R2 = rng(20220531);
const ri2 = (a, b) => Math.floor(a + (b - a + 1) * R2());
/* DEMO ONLY: salts come from the seeded stream so the output is reproducible. Real salts are 32 bytes from a secure random source. */
function saltHex() { let s = ''; for (let i = 0; i < 8; i++) s += ('00000000' + Math.floor(R2() * 4294967296).toString(16)).slice(-8); return s; }
let evN = 0;
function evDoc(e, type, by, withheld, date) { const id = 'EV-' + String(++evN).padStart(5, '0'); return { id: id, type: type, issued_by: by || null, date: date || e.pubDate, document_hash: sha256(id + '|' + type + '|' + e._i), public_url: null, withheld_reason: withheld || null }; }
function ev(e, type, by, withheld) { e.evidence.push(evDoc(e, type, by, withheld)); }
/* value given: the withheld value is committed to with a salt, so it can be revealed and checked later. */
function red(e, field, code, review, value) {
  const r = { field: field, code: code, review_date: review || null, commitment: null };
  if (value !== undefined) { const salt = saltHex(); e.salts[field] = { salt: salt, value: value }; r.commitment = commitment(salt, field, value); }
  e.redactions.push(r);
}
const MS = [0, 31, 59, 90, 120, 151]; /* day number of the first of each month */
const nextMonth = day => MS.filter(m => m > day)[0];
E.forEach(e => {
  const c = CB[e.country], ins = !!(c && c.insecure);
  /* timing rule: a distribution in an insecure area is published with the month only, and not before the month is over */
  e.tim = ins && e.stage === 'delivery' && !e.loss;
  if (e.tim) e.pubDate = e.date.slice(0, 7);
  if (e.name && ins && R() < .45) { e.namePub = null; red(e, 'counterparty_name', 'SEC-02', dstr(ASOF + ri(20, 90)), e.name); }
  else if (e.name && Math.abs(e.amt) < 1000) { e.namePub = null; red(e, 'counterparty_name', 'THR-01', null, e.name); }
  if (e.cat.indexOf('Staff') === 0) red(e, 'staff_names', 'STF-01');
  if (e.stage === 'delivery' && !e.loss) {
    red(e, 'recipients', 'REC-00');
    red(e, 'distribution_point_coordinates', 'LOC-00');
    if (ins) { e.admin1pub = null; red(e, 'admin1_region', 'LOC-01', dstr(ASOF + ri(30, 90)), e.admin1); }
    if (e.tim) red(e, 'occurred_on', 'TIM-01', dstr(e.day + 30), e.date);
  }
  if (e.lossReason === 'Suspected diversion') { e.underInv = true; red(e, 'loss_reason', 'INV-01', dstr(ASOF + 45), e.lossReason); }
  const wh = () => R() < .12 ? (ins ? 'Contains location detail (LOC-01)' : 'Contains commercial terms, summary published (COM-01)') : null;
  if (e.stage !== 'pledge' && e.stage !== 'receipt' && R() < .07) { e.noEv = true; return; } /* evidence not attached when the entry was recorded */
  if (e.stage === 'pledge') ev(e, 'Pledge letter', e.donor);
  else if (e.stage === 'receipt') ev(e, 'Bank credit advice', 'Receiving bank');
  else if (e.stage === 'allocation') ev(e, 'Allocation memo', 'Agency finance office');
  else if (e.stage === 'commitment') { ev(e, e.corrects ? 'Contract amendment summary' : 'Contract summary', 'Agency procurement', wh()); if (R() < .5) ev(e, 'Tender evaluation summary', 'Agency procurement', wh()); }
  else if (e.stage === 'disbursement') { ev(e, 'Payment advice', 'Paying bank'); if (e.line === 'food') ev(e, 'Waybill', e.namePub || 'Transporter (name withheld)', wh()); }
  else if (e.stage === 'delivery') { if (e.loss) ev(e, 'Loss report', 'Country office'); else { ev(e, 'Distribution report', 'Country office'); if (e.line === 'cash') ev(e, 'Provider reconciliation statement', 'Financial service provider', wh()); } }
  else { ev(e, e.overhead ? 'Audit sample working paper' : 'Monitor report', e.name); ev(e, 'Sign-off', e.name); }
});

/* ---- when each entry entered the log ----
 * Normally the day it occurred. Under the timing rule, the first day of the
 * following month. Nothing is recorded before the entries it refers to.
 * Entries that are not yet publishable at the reporting date are not in the log at all. */
function recOf(e) {
  if (e.rec != null) return e.rec;
  let r = e.ownRec != null ? e.ownRec : (e.tim ? nextMonth(e.day) : e.day);
  e.parents.forEach(p => { r = Math.max(r, recOf(p)); });
  if (e.corrects) r = Math.max(r, recOf(e.corrects));
  return (e.rec = r);
}
E.forEach(recOf);
const HELD = E.filter(e => e.rec > ASOF).length;
for (let i = E.length - 1; i >= 0; i--) if (E[i].rec > ASOF) E.splice(i, 1);
let seqN = 100000;
function tx(o) { o.kids = []; o.evidence = o.evidence || []; o.redactions = o.redactions || []; o.salts = o.salts || {}; o._i = seqN++; o.date = dstr(o.day); o.pubDate = o.pubDate || o.date; o.cur = 'USD'; o.fx = '1'; o.namePub = o.namePub === undefined ? (o.name || null) : o.namePub; o.admin1pub = null; recOf(o); return o; }
const NEW = [];
function evt(type, subject, day, extra) { const o = { kind: 'event', event: type, subject: subject, day: Math.max(day, subject.rec), extra: extra, _i: seqN++ }; o.rec = o.day; NEW.push(o); return o; }

/* ---- flags (public challenge), and the dispute events they lead to ---- */
const FLAGS = []; let flagN = 0;
const FCAT = [['amount', 'Amount looks wrong'], ['delivery', 'Delivery not confirmed locally'], ['counterparty', 'Counterparty concern'], ['redaction', 'Redaction challenged'], ['duplicate', 'Possible duplicate'], ['other', 'Other']];
const FSTAT = { 'Open': 'open', 'Responded': 'responded', 'Closed: upheld': 'closed_upheld', 'Closed: not upheld': 'closed_not_upheld' };
function addFlag(entry, day, cat, note, status, response, closed) {
  day = Math.min(ASOF, Math.max(day, entry.rec));
  const f = { id: 'FLG-' + String(++flagN).padStart(4, '0'), entry: entry, day: day, category: FCAT[cat][0], note: note, status: FSTAT[status || 'Open'], response: response || null, closed: closed == null ? null : Math.min(ASOF, Math.max(closed, day)), responded: status === 'Responded' ? Math.min(ASOF, day + 4) : null };
  FLAGS.push(f); return f;
}
/* the register as it stood at the end of a given day */
function flagsAt(day) {
  return FLAGS.filter(f => f.day <= day).map(f => {
    const closed = f.closed != null && f.closed <= day, resp = f.responded != null && f.responded <= day, text = typeof f.response === 'function' ? f.response() : f.response;
    return { id: f.id, entry_id: f.entry.id, raised_at: dstr(f.day), category: f.category, note: f.note, status: closed ? f.status : (resp ? 'responded' : 'open'), response: closed || resp ? text : null, closed_at: closed ? dstr(f.closed) : null, response_due: dstr(addWD(f.day, 10)) };
  });
}
(function () {
  const cor = E.filter(e => e.corrects);
  if (cor[0]) addFlag(cor[0].corrects, cor[0].corrects.day + 2, 0, 'Contract value is higher than the tonnage in the tender summary implies.', 'Closed: upheld', () => 'Agreed. Contract value amended by correction entry ' + cor[0].id + '.', cor[0].rec);
  const sec = E.filter(e => e.redactions.some(r => r.code === 'SEC-02'))[3];
  if (sec) { sec.keepRedacted = true; addFlag(sec, Math.min(ASOF - 25, sec.day + 5), 3, 'The counterparty is a publicly listed company. Why is its name withheld?', 'Closed: not upheld', 'Redaction panel reviewed. Naming would identify a local subcontractor operating in a contested area. Review date kept.', Math.min(ASOF - 12, sec.day + 16)); }
  let doneNot = false, doneUp = false;
  E.filter(e => e.status === 'disputed' && e.stage === 'delivery').forEach((e, i) => {
    const day = Math.min(ASOF, Math.max(e.rec, Math.min(ASOF - 1, e.day + ri(2, 9)))), old = day + 24 <= ASOF;
    let f, close = null;
    if (i % 3 === 1) f = addFlag(e, day, 1, 'Community committee reports fewer households served than the distribution report states.', 'Responded', 'Country office has asked the third-party monitor for a re-count. The dispute on this entry stays open until the monitor reports.');
    else if (old && !doneNot && i % 3 === 0) {
      doneNot = true; close = { day: day + 17, outcome: 'not_upheld', note: 'Monitor re-count matched the distribution report within 1%.' };
      f = addFlag(e, day, 1, 'Reported household count does not match the district register.', 'Closed: not upheld', () => 'The third-party monitor re-counted and matched the distribution report within 1%. The dispute was closed by entry ' + close.ev.id + '.', close.day);
    } else if (old && !doneUp && i % 3 === 2) {
      doneUp = true; close = { day: day + 21, outcome: 'upheld', note: 'Monitor re-count found 10% fewer households served than reported.' };
      const fix = tx({ stage: 'delivery', day: close.day, amt: -Math.round(e.amt * .1), parents: e.parents.slice(), corrects: e, line: e.line, modality: e.modality, country: e.country, region: e.region, sub: e.sub, cat: e.cat, name: null, tv: -Math.round(e.tv * .1), pm: -e.pm * .1, note: 'Correction. The monitor re-count found fewer households served than reported. The original entry is unchanged.' });
      fix.evidence.push(evDoc(fix, 'Monitor re-count report', pick(SUP.mon)));
      NEW.push(fix); close.fix = fix;
      f = addFlag(e, day, 1, 'Local partner says the distribution reached fewer people than reported.', 'Closed: upheld', () => 'Agreed. The monitor re-count found 10% fewer households served. The delivery was reduced by correction entry ' + fix.id + ' and the dispute was closed by entry ' + close.ev.id + '.', close.day);
    } else f = addFlag(e, day, 1, i % 3 ? 'Local partner says the distribution did not take place on the reported date.' : 'Reported household count does not match the district register.');
    const op = evt('dispute_opened', e, f.day, () => ({ reason: f.note, flag: f.id }));
    if (close) close.ev = evt('dispute_closed', e, close.day, () => Object.assign({ dispute: op.id, outcome: close.outcome, note: close.note }, close.fix ? { correction: close.fix.id } : {}));
  });
  const wo = E.filter(e => e.loss)[1];
  if (wo) addFlag(wo, Math.min(ASOF - 2, wo.day + 3), 5, 'Is the lost stock insured, and is recovery being pursued?');
  const dup = E.filter(e => e.stage === 'disbursement' && e.line === 'cash')[4];
  if (dup) addFlag(dup, Math.min(ASOF - 30, dup.day + 4), 4, 'Looks like the same amount paid twice to the same provider category in one week.', 'Closed: not upheld', 'Two separate transfer cycles. Both payment advices are attached as evidence.', Math.min(ASOF - 21, dup.day + 12));
})();

/* ---- other events: evidence added later, redactions lifted, one withdrawal ---- */
const LATE_DOC = { allocation: ['Allocation memo', 'Agency finance office'], commitment: ['Contract summary', 'Agency procurement'], disbursement: ['Payment advice', 'Paying bank'], delivery: ['Distribution report', 'Country office'], verification: ['Monitor report', 'Independent monitor'] };
E.filter(e => e.noEv).forEach(e => {
  if (R2() >= .65) return;
  const day = e.rec + ri2(4, 14); if (day > ASOF) return;
  const d = e.loss ? ['Loss report', 'Country office'] : LATE_DOC[e.stage];
  const doc = evDoc(e, d[0], d[1], null, dstr(day));
  evt('evidence_added', e, day, () => ({ evidence: [doc] }));
});
/* timing rule: the exact date is revealed 30 days after the distribution */
E.filter(e => e.tim).forEach(e => { const day = Math.max(e.day + 30, e.rec); if (day <= ASOF) evt('redaction_lifted', e, day, () => ({ field: 'occurred_on', value: e.salts.occurred_on.value, salt: e.salts.occurred_on.salt })); });
/* three supplier names released after the redaction panel's finding (ATT-004) */
const LIFT_DAYS = [124, 133, 149];
E.filter(e => e.salts.counterparty_name && !e.keepRedacted && e.rec < 110 && e.redactions.some(r => r.code === 'SEC-02')).filter((e, i) => i % 6 === 1).slice(0, 3)
  .forEach((e, i) => evt('redaction_lifted', e, LIFT_DAYS[i], () => ({ field: 'counterparty_name', value: e.salts.counterparty_name.value, salt: e.salts.counterparty_name.salt })));
/* one entry whose content had to be taken down, and its replacement */
const WD = E.filter(e => e.stage === 'verification' && !e.overhead && e.rec < 100 && e.rec === e.day)[5];
if (WD) {
  WD.note = 'Household spot checks were carried out with a community volunteer, who was named in this note.';
  const day = WD.rec + 9;
  const repl = tx({ stage: 'verification', day: WD.day, ownRec: day, amt: WD.amt, parents: WD.parents.slice(), line: WD.line, modality: WD.modality, country: WD.country, region: WD.region, sub: WD.sub, cat: WD.cat, name: WD.name, namePub: WD.namePub, replaces: WD, evidence: WD.evidence.slice(), redactions: WD.redactions.slice(), salts: WD.salts, note: 'Re-issued. Replaces a withdrawn entry. The amount and the evidence are the same.' });
  NEW.push(repl);
  WD.withdrawnBy = evt('content_withdrawn', WD, day, () => ({ reason: 'The published note named a private individual. The content was taken down and the entry re-issued without the name.', replaced_by: repl.id }));
}
NEW.forEach(o => E.push(o));

/* ---- final log order: by the day recorded, then by stage ---- */
const ORD = e => e.kind === 'event' ? 9 : SO[e.loss ? 'loss' : e.stage];
E.sort((a, b) => a.rec - b.rec || ORD(a) - ORD(b) || a._i - b._i);
E.forEach((e, i) => { e.pos = i; e.id = 'PL-' + String(i + 1).padStart(5, '0'); });
E.forEach(e => {
  const refs = e.kind === 'event' ? [e.subject] : e.parents.concat(e.corrects ? [e.corrects] : [], e.replaces ? [e.replaces] : []);
  refs.forEach(p => { if (!(p.pos < e.pos)) throw new Error('Generator bug: ' + e.id + ' refers to an entry that is not earlier in the log.'); });
});

/* ================= published entries ================= */
function content(e) {
  if (e.kind === 'event') return Object.assign({ kind: 'event', id: e.id, event: e.event, subject: e.subject.id, occurred_on: dstr(e.day), recorded_at: dstr(e.rec) }, e.extra());
  const amt = e.amt * U;
  const o = {
    kind: 'transaction', id: e.id, stage: e.loss ? 'loss' : e.stage, occurred_on: e.pubDate, recorded_at: dstr(e.rec),
    parents: e.from ? e.from.map(f => ({ id: f.r.id, amount: f.amt * U })) : e.parents.map(p => ({ id: p.id, amount: amt })),
    amount: amt, original_currency: e.cur, original_amount: Math.round(amt / Number(e.fx)), fx_rate: e.fx,
    budget_line: e.line || null, country: e.country || null, admin1_region: e.admin1pub || null,
    programme: e.sub || null, modality: e.modality || null, counterparty_category: e.cat, counterparty_name: e.namePub || null,
    evidence: e.evidence, redactions: e.redactions, corrects: e.corrects ? e.corrects.id : null
  };
  if (e.replaces) o.replaces = e.replaces.id;
  if (e.donor) o.donor = e.donor;
  if (e.tranche) o.tranche = e.tranche;
  if (e.due != null) o.payment_due = dstr(e.due);
  if (e.lossReason && !e.underInv) o.loss_reason = e.lossReason;
  if (e.tv != null) { o.transfer_value = e.tv * U; o.person_months = Math.round(e.pm); if (e.months) { o.months_covered = e.months; o.people_per_month = e.people; } }
  if (e.note) o.note = e.note;
  return o;
}
const entries = sealEntries(E.map(e => ({ content: content(e) })));
E.forEach((e, i) => { e.hash = entries[i].hash; });
const HEAD = entries[entries.length - 1].hash;
if (WD) { const x = entries[WD.pos]; delete x.content; x.withdrawn = { by: WD.withdrawnBy.id, on: dstr(WD.withdrawnBy.rec) }; }

/* ================= config (demo) ================= */
const KEYS = await demoKeys();
const ROTATE = 75; /* the agency changes its signing key on this day */
const LEDGER_ID = 'public-ledger-demo-2022';
const keyList = rotated => [
  { id: 'agency-2022a', role: 'agency', name: 'DEMO agency key A (private half is public)', public_key: KEYS['agency-2022a'].pub, valid_from: '2021-12-01', valid_to: rotated ? dstr(ROTATE - 1) : null, revoked_at: null }
].concat(rotated ? [{ id: 'agency-2022b', role: 'agency', name: 'DEMO agency key B (private half is public)', public_key: KEYS['agency-2022b'].pub, valid_from: dstr(ROTATE), valid_to: null, revoked_at: null }] : [], [
  { id: 'witness-a', role: 'witness', name: 'DEMO witness A (private half is public)', public_key: KEYS['witness-a'].pub, valid_from: '2021-12-01', valid_to: null, revoked_at: null },
  { id: 'witness-b', role: 'witness', name: 'DEMO witness B (private half is public)', public_key: KEYS['witness-b'].pub, valid_from: '2021-12-01', valid_to: null, revoked_at: null }
]);
const kv = o => Object.keys(o).map(k => ({ key: k, label: o[k] }));
const config = {
  schema_version: '2.0',
  ledger: { id: LEDGER_ID, format: 'v2' },
  site: {
    name: 'Public Ledger',
    slug: 'public-ledger',
    tagline: 'Famine relief appeal, {sought}. Public record at month {month} of {months}.',
    notice: 'Illustrative data. Demonstration only, not affiliated with WFP or the UN.',
    footer: [
      'Illustrative data. Demonstration only, not affiliated with WFP or the UN. Plan baseline uses figures published on 3 November 2021; every receipt, contract, payment, delivery, verification, supplier, dispute and flag shown here is synthetic, produced by the demo generator in this repository.',
      'A tamper-evident log proves a record was not changed after publication. It does not prove the record was true. That is what the verification stage and independent monitoring are for.'
    ],
    logo: null,
    data_note: 'The plan baseline is the appeal as published; everything else on this site is synthetic.',
    synthetic_name_note: 'invented name',
    default_country: 'YEM'
  },
  locale: 'en-GB',
  number_locale: 'en-US',
  currency: { code: 'USD', exponent: 2, minor_unit: { name: 'cents', symbol: 'c' } },
  theme: { light: { accent: '#0a6457', focus: '#0a6457' }, dark: { accent: '#5fcab5', focus: '#5fcab5' } },
  appeal: {
    title: 'Famine relief appeal',
    start: dstr(0),
    duration_months: 12,
    summary: '{sought} was sought to keep {people_long} people in {countries} countries from famine for one year.'
  },
  labels: {
    publisher: 'the agency',
    people_in_need: 'People in IPC phase 4 and 5 (target)',
    phase_scale: 'IPC phase',
    target_population: 'Phase 4 and 5 population',
    funnel: { sought: 'Sought', pledged: 'Pledged', received: 'Received', allocated: 'Allocated', committed: 'Committed', disbursed: 'Disbursed', delivered: 'Delivered', verified: 'Verified' }
  },
  vocabularies: {
    budget_lines: [
      { key: 'food', label: LINES.food.n, kind: 'transfer', reach_label: 'Reached people as food', reach_note: 'value of commodities handed over' },
      { key: 'cash', label: LINES.cash.n, kind: 'transfer', reach_label: 'Reached people as cash or vouchers', reach_note: 'value credited to households' },
      { key: 'country', label: LINES.country.n, kind: 'overhead', split_label: 'Country management', split_note: 'country-specific costs paid', note: 'The plan for this line is published per country, not per sub-category. Staff costs are published by grade band and headcount, never by name. US$' + (UNALLOC / 1000).toFixed(1) + 'M of the line is a rounding difference in the published plan and is not assigned to any country.' },
      { key: 'global', label: LINES.global.n, kind: 'overhead', split_label: 'Global administration', split_note: 'global and regional operations paid', note: 'Sub-category plan figures are illustrative; the published plan gives only the line total.' }
    ],
    regions: kv(REG),
    modalities: kv(MOD),
    stages: kv(STG),
    events: kv({ evidence_added: 'Evidence added', dispute_opened: 'Dispute opened', dispute_closed: 'Dispute closed', redaction_lifted: 'Redaction lifted', content_withdrawn: 'Content withdrawn' }),
    statuses: [
      { key: 'pledged', label: 'Pledged', group: 'upstream', glyph: 'ring', tone: 'ink3', description: 'Promised by a donor. No cash yet.' },
      { key: 'received', label: 'Received', group: 'upstream', glyph: 'ring-dot', tone: 'slate', description: 'Cash received by the agency.' },
      { key: 'allocated', label: 'Allocated', group: 'upstream', glyph: 'square', tone: 'slate', amount_status: 'planned', description: 'Assigned to a country, budget line and modality.' },
      { key: 'committed', label: 'Committed', group: 'upstream', glyph: 'square-dot', tone: 'slate', amount_status: 'planned', description: 'Under contract or purchase order.' },
      { key: 'planned', label: 'Planned', group: 'delivery', glyph: 'dashed-ring', tone: 'ink3', fill: 'outline', description: 'Allocated but not yet paid out.' },
      { key: 'transit', label: 'In transit', group: 'delivery', glyph: 'half', tone: 'slate', fill: 'hatch', description: 'Paid, not yet delivered.' },
      { key: 'claimed', label: 'Delivered (claimed)', group: 'delivery', glyph: 'disc', tone: 'slate', fill: 'solid', description: 'Delivery reported by the agency, not yet covered in full by independent verification.' },
      { key: 'verified', label: 'Verified', group: 'delivery', glyph: 'check', tone: 'accent', fill: 'solid', description: 'Covered in full by verification entries from an independent party.' },
      { key: 'disputed', label: 'Disputed', group: 'delivery', glyph: 'warning', tone: 'amber', fill: 'cross', description: 'A dispute on the entry is open.' },
      { key: 'writtenoff', label: 'Lost or written off', group: 'delivery', glyph: 'cross-box', tone: 'red', fill: 'dots', description: 'Paid and will never reach a person.' }
    ],
    context_tags: kv(TAGS)
  },
  redaction_rules: [
    { code: 'REC-00', field: 'recipients', data: 'Recipients', committed: false, reason: 'Recipient data is never individual. Aggregated to district with a minimum cell size.', review: 'Standing rule' },
    { code: 'LOC-00', field: 'distribution_point_coordinates', data: 'Locations', committed: false, reason: 'Warehouse and distribution point coordinates are never published.', review: 'Standing rule' },
    { code: 'LOC-01', field: 'admin1_region', data: 'Locations', committed: true, reason: 'Location coarsened to country level in a conflict area.', review: 'Review date on each entry' },
    { code: 'TIM-01', field: 'occurred_on', data: 'Timing', committed: true, reason: 'A distribution in an insecure area is published with the month only, and not before the month is over. The exact date is committed to and revealed 30 days after the distribution.', review: 'Lifted 30 days after the event' },
    { code: 'SEC-02', field: 'counterparty_name', data: 'Suppliers', committed: true, reason: 'Naming this counterparty would create a security risk for its staff. Category and amount stay public.', review: 'Review date on each entry' },
    { code: 'THR-01', field: 'counterparty_name', data: 'Suppliers', committed: true, reason: 'Below the supplier naming threshold (US$1M per contract).', review: 'Standing rule' },
    { code: 'STF-01', field: 'staff_names', data: 'Staff', committed: false, reason: 'Staff costs are published by grade band and headcount, never by name.', review: 'Standing rule' },
    { code: 'INV-01', field: 'loss_reason', data: 'Investigations', committed: true, reason: 'Under investigation. Amount is shown; the reason is committed to and released on closure.', review: 'Review date on each entry' },
    { code: 'COM-01', field: 'evidence', data: 'Evidence', committed: false, reason: 'Commercial terms withheld from documents; a summary and the document hash are published.', review: 'Standing rule' }
  ],
  redaction_review_note: 'Every redaction carries a reason code and a review date. Where a single value is withheld, the entry carries a commitment to it, so the value revealed later can be checked against what was held back at the time. An independent panel reviews a sample each quarter; its findings are on the attestation register.',
  overhead: {
    intro: 'It covers offices, staff, security, monitoring, supply lines, administration and audit.',
    commentary: 'Overhead is running ahead of delivery as a share of money paid, because offices and staff are paid monthly while food takes weeks to arrive. That gap is shown, not smoothed.',
    indirect_rate: '0.065',
    classification_rules: [
      'A cost sits in "Food and its delivery" only if it buys commodities or moves, stores or hands them over. Shipping, warehousing and escorts are in that line and are reported separately from the value that reaches people.',
      'Transfer fees charged by financial providers sit in "Cash and food vouchers" and are counted as delivery cost, never as money reaching people.',
      'Country office staff are country-specific costs even when they run distributions. No staff cost is reclassified as programme delivery.',
      'Monitoring of distributions is a country-specific cost. External audit and evaluation are global costs.',
      'The standard indirect support cost rate is 6.5% of contributions. It is shown against the global line, not netted off receipts.',
      'The cost of running Public Ledger, including independent witness fees, is global overhead and has its own row.',
      'Any change to these rules changes the signed manifest from that day on, and is a dated changelog entry. Earlier figures are never restated silently.'
    ]
  },
  flags: {
    response_target_working_days: 10,
    categories: FCAT.map(c => ({ key: c[0], label: c[1] })),
    statuses: [
      { key: 'open', label: 'Open', state: 'open' },
      { key: 'responded', label: 'Responded', state: 'responded' },
      { key: 'closed_upheld', label: 'Closed: upheld', state: 'closed', upheld: true },
      { key: 'closed_not_upheld', label: 'Closed: not upheld', state: 'closed' }
    ],
    submit: { mode: 'local', repository: null, labels: ['public-flag'], url: null }
  },
  integrity: {
    signature_algorithm: 'Ed25519',
    witness_policy: { required: 1, within_days: 3 },
    mirrors_expected: 3,
    key_publication: [],
    note: 'DEMO KEYS. Every signing key in this demo is derived from a seed printed in tools/lib/demo-keys.mjs, so the private halves are public and anyone can sign with them. They prove nothing. A real ledger uses keys held by the publisher and by independent witnesses. Who the witnesses are (an audit institution, a university consortium, donor appointees) is an open decision.'
  },
  keys: keyList(true),
  links: {
    repository: null,
    code_licence: { name: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' },
    data_licence: { name: 'CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' },
    contact: null
  },
  api: { base_url: null },
  open_data: {
    repository_contents: 'Format specification, schemas, transformation code, classification rules, redaction rules, verifier and tests',
    update_frequency: 'Daily. Not real time.',
    changelog: [
      { date: dstr(124), text: 'Redaction review: 3 supplier names released after panel finding ATT-004. Each release is an entry in the log and is checked against the commitment made when the name was withheld.' },
      { date: dstr(90), text: 'Plan revision 2: reallocation within the food line. The earlier plan file stays published.' },
      { date: dstr(ROTATE), text: 'Agency signing key rotated. Roots dated before this day are signed with key A, later roots with key B.' },
      { date: dstr(0), text: 'Ledger format v2, classification rules and redaction rules published.' }
    ]
  }
};
const configBefore = Object.assign({}, config, { keys: keyList(false) });

/* ================= plan (two versions) ================= */
const SHIFT = Math.min(6000, CB.KEN.pFood - 1);
function makePlan(version) {
  const adj = code => version < 2 ? 0 : (code === 'SOM' ? SHIFT : code === 'KEN' ? -SHIFT : 0);
  const revs = [{ version: 1, date: '2021-11-03', note: 'Appeal plan as published.', file: version > 1 ? 'data/history/plan.v1.json' : null }];
  if (version > 1) revs.push({ version: 2, date: dstr(90), note: 'Moved ' + (SHIFT / 1000) + ' million of the food line from Kenya to Somalia after the March assessment. Line totals and the amount sought are unchanged.', file: null });
  return {
    version: version, revisions: revs,
    source: 'Appeal plan as published on 3 November 2021. Figures for the ten largest country plans are as published; the split across the other 33 countries is invented.',
    budget_lines: Object.keys(LINES).map(k => ({ key: k, plan_amount: LINES[k].plan * U })),
    countries: C.map(c => ({
      code: c.code, name: c.name, region: c.region, people_in_need: c.people, plan_full_cost: (c.full + adj(c.code)) * U, context_tags: c.tags, context_note: c.ctx || null,
      plan_note: c.top ? null : 'This country is not in the published top ten, so its plan figures are an invented split of the "33 other countries" line. The cash and voucher split is illustrative.'
    })).concat([{ code: 'GLB', name: CB.GLB.name, region: 'GLB', kind: 'global' }]),
    rows: PLAN.map(p => { const a = p.budget_line === 'food' ? adj(p.country) : 0; return a ? Object.assign({}, p, { amount: p.amount + a * U, note: 'Changed in plan revision 2.' }) : p; })
  };
}
const plan1 = makePlan(1), plan = makePlan(2);

/* ================= days, and the files as they stood on each day ================= */
const days = [];
E.forEach((e, i) => { let d = days[days.length - 1]; if (!d || d.day !== e.rec) { d = { day: e.rec, first: i, es: [] }; days.push(d); } d.es.push(e); });
const skeleton = days.map((d, i) => ({ seq: i + 1, date: dstr(d.day), first_index: d.first, entry_count: d.es.length, entries_root: merkleRoot(d.es.map(e => e.hash)) }));
const metaAt = (asOfDay, count) => ({ format: 'v2', ledger_id: LEDGER_ID, dataset: 'Synthetic demo dataset (seed 20211103)', synthetic: true, as_of: dstr(asOfDay), entry_count: count, head_hash: count ? entries[count - 1].hash : GENESIS });
function hf(code, salt) { return parseInt(sha256(code + salt).slice(0, 6), 16) / 0xffffff; } /* deterministic 0..1 per country */
/* outcomes are computed from the published records, as they stood at the end of asOfDay */
function outcomesAt(asOfDay, planObj) {
  const nd = days.filter(d => d.day <= asOfDay).length, ne = nd ? days[nd - 1].first + days[nd - 1].es.length : 0;
  const M = buildModel({ config, meta: metaAt(Math.max(0, asOfDay), ne), plan: planObj, entries: entries.slice(0, ne), roots: skeleton.slice(0, nd), attestations: [], flags: [], outcomes: null });
  return {
    as_of: dstr(Math.max(0, asOfDay)),
    phase_note: 'Baseline phase 4 and 5 figures are from the published plan where given. Phase 3 and all latest figures are illustrative.',
    pipeline_note: 'Tonnage is an illustrative conversion (60% of food line value is commodity, at $560 per tonne). The split between sea, port and warehouse is illustrative.',
    countries: C.map(c => {
      const a = cAgg(M, c.code), s = countrySeries(M, c.code);
      const f3 = 1.4 + 1.6 * hf(c.code, 'p3'), b3 = Math.round(c.people * f3 / 1000) * 1000, b4 = c.people - c.p5, b5 = c.p5;
      const l3 = Math.round(b3 * (.95 + .17 * hf(c.code, 'l3')) / 1000) * 1000, l4 = Math.round(b4 * (.8 + .3 * hf(c.code, 'l4')) / 1000) * 1000, l5 = Math.round(b5 * (.55 + .8 * hf(c.code, 'l5')) / 1000) * 1000;
      const fa = a.A.filter(x => x.line === 'food'), tn = v => Math.round(v / 100 * .6 / 560), proc = msum(fa, x => x.committed - x.disb), tr = msum(fa, x => x.b.transit), sea = c.tags.indexOf('landlocked') >= 0 ? .3 : .42, port = .2;
      const row = (label, note, v, status) => ({ label: label, note: note, tonnes: tn(v), value: Math.round(v), status: status });
      return {
        country: c.code,
        phases: [{ label: 'Phase 3, crisis', baseline: b3, latest: l3, in_target: false }, { label: 'Phase 4, emergency', baseline: b4, latest: l4, in_target: true }, { label: 'Phase 5, catastrophe', baseline: b5, latest: l5, in_target: true }],
        adequacy_pct: Math.round(52 + 46 * hf(c.code, 'adq')),
        pipeline_breaks: s.reach.filter((v, i) => i > 0 && s.reach[i - 1] > 0 && v < s.reach[i - 1] * .7).length + (a.late > 0 ? 1 : 0),
        pipeline: [row('In procurement', 'under contract, not yet paid', proc, 'planned'), row('At sea or in transit to the country', null, tr * sea, 'transit'), row('In port or at the border', null, tr * port, 'transit'), row('In warehouse', null, tr * (1 - sea - port), 'transit'), row('Distributed', 'handed over, claimed', msum(fa, x => x.delivered), 'claimed'), row('Lost', 'spoilage, looting, diversion, damage', msum(fa, x => x.wo), 'writtenoff')]
      };
    })
  };
}
const ATT_SRC = [
  { id: 'ATT-001', day: 44, attestor: 'Three Rivers Assurance', scope: 'Receipts, all donors, January', sample: 'All receipts to date against bank statements', finding: 'No exceptions.', response: 'None required.' },
  { id: 'ATT-002', day: 78, attestor: 'Fieldmark Monitoring', scope: 'Food deliveries, Eastern Africa', sample: '12 distributions, 3 countries, household spot checks', finding: '2 of 12 distributions served fewer households than reported (variance 6% and 11%).', response: 'Accepted. A dispute was opened on both entries pending a re-count.' },
  { id: 'ATT-003', day: 103, attestor: 'Tallis Verification Group', scope: 'Cash transfers, West and Central Africa', sample: '1,900 recipient call-backs across 5 provider cycles', finding: '94% of sampled recipients confirmed the full amount. 4% reported agent fees not in the fee schedule.', response: 'Provider notified. Fee complaint line opened. Follow-up sample due next quarter.' },
  { id: 'ATT-004', day: 121, attestor: 'Redaction review panel (independent)', scope: 'Quarterly sample of redactions', sample: '60 redacted fields', finding: '7 of 60 redactions no longer justified and should be lifted. 53 upheld.', response: 'Response overdue. 3 of 7 lifted so far; each lift is an entry in the log.', overdue: true },
  { id: 'ATT-005', day: 138, attestor: 'Three Rivers Assurance', scope: 'Log integrity, full chain', sample: 'Entire log recomputed from genesis', finding: 'Chain and all daily roots recompute. One daily root was co-signed by the witness 3 days after it was published, the last day the policy allows.', response: 'Accepted. Witness policy kept at one co-signature within 3 days.' }
];
const roots = [];
/* an attestation names the last root published before it was issued */
function attAt(day) {
  return ATT_SRC.filter(a => a.day <= day).map(a => {
    let k = 0; days.forEach((d, i) => { if (d.day < a.day) k = i; });
    return { id: a.id, date: dstr(a.day), attestor: a.attestor, scope: a.scope, sample_size: a.sample, finding: a.finding, management_response: a.response, response_overdue: !!a.overdue, signed_root: roots[k].root_hash };
  });
}

/* ================= daily roots: signed, chained, each carrying the manifest of that day ================= */
const cache = new Map();
const memo = (key, f) => { if (!cache.has(key)) cache.set(key, f()); return cache.get(key); };
const plan1Text = jsonPretty(plan1), planText = jsonPretty(plan);
const rulesBefore = configRulesHash(configBefore), rulesNow = configRulesHash(config);
const final = {};
for (let i = 0; i < days.length; i++) {
  const d = days[i], last = i === days.length - 1, upto = last ? ASOF : d.day, count = d.first + d.es.length;
  /* outcomes are republished on the first root of each month, and with the latest root */
  const oDay = last ? ASOF : Math.max.apply(null, MS.filter(m => m <= d.day).map(m => m - 1));
  const text = {
    'data/meta.json': jsonPretty(metaAt(upto, count)),
    'data/plan.json': d.day >= 90 ? planText : plan1Text,
    'data/outcomes.json': memo('o:' + oDay, () => jsonPretty(outcomesAt(oDay, oDay >= 89 ? plan : plan1))),
    'data/attestations.json': memo('a:' + ATT_SRC.filter(a => a.day <= upto).length, () => jsonPretty(attAt(upto))),
    'data/flags.json': jsonPretty(flagsAt(upto))
  };
  const manifest = { files: {}, config_rules: d.day >= ROTATE ? rulesNow : rulesBefore };
  MANIFEST_FILES.forEach(p => { manifest.files[p] = memo('s:' + p + ':' + text[p], () => sha256(text[p])); });
  const agencyId = d.day >= ROTATE ? 'agency-2022b' : 'agency-2022a';
  /* some witness co-signatures arrive late; the latest root's is still pending, inside the policy window */
  const lag = i % 17 === 5 ? 3 : (i % 6 === 2 ? 1 : 0), who = i % 2 ? 'witness-b' : 'witness-a';
  const pending = d.day + lag > ASOF || (last && ASOF - d.day <= 3);
  roots.push(await buildRoot(LEDGER_ID, roots[i - 1] || null, dstr(d.day), d.first, d.es.map(e => e.hash), manifest, {
    agency: { key_id: agencyId, key: KEYS[agencyId], signed_at: dstr(d.day) },
    witnesses: pending ? [] : [{ key_id: who, key: KEYS[who], signed_at: dstr(d.day + lag) }]
  }, { mirrors_confirmed: last ? 1 : 3 }));
  if (last) Object.assign(final, text);
}

/* ================= write ================= */
mkdirSync(join(ROOT, 'data', 'history'), { recursive: true });
const out = [
  ['config.json', jsonPretty(config)], ['data/meta.json', final['data/meta.json']], ['data/plan.json', final['data/plan.json']], ['data/history/plan.v1.json', plan1Text], ['data/entries.json', jsonLines(entries)],
  ['data/roots.json', jsonLines(roots)], ['data/attestations.json', final['data/attestations.json']], ['data/flags.json', final['data/flags.json']], ['data/outcomes.json', final['data/outcomes.json']]
];
out.forEach(f => writeFileSync(join(ROOT, f[0]), f[1]));
const nEv = E.filter(e => e.kind === 'event').length;
console.log('Demo dataset written (' + entries.length + ' entries: ' + (entries.length - nEv) + ' transactions and ' + nEv + ' events, ' + (WD ? 1 : 0) + ' withdrawn; ' + roots.length + ' signed roots, ' + FLAGS.length + ' flags, ' + ATT_SRC.length + ' attestations).');
console.log(HELD + ' entries are held back under the timing rule and are not in the log at the reporting date.');
out.forEach(f => console.log('  ' + f[0].padEnd(28) + String(f[1].length).padStart(8) + ' bytes  sha256 ' + sha256(f[1]).slice(0, 16)));
console.log('Head entry hash: ' + HEAD);
console.log('Head root hash:  ' + roots[roots.length - 1].root_hash);
console.log('DEMO KEYS (private halves are public, see tools/lib/demo-keys.mjs). Fingerprints:');
config.keys.forEach(k => console.log('  ' + k.id.padEnd(14) + keyFingerprint(k.public_key)));
