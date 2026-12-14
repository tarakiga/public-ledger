/*
 * The verifier, as a function. tools/verify.mjs is the command-line wrapper;
 * tools/test.mjs calls this directly with altered ledgers.
 *
 * It trusts nothing but its inputs and, when given, keys and a checkpoint
 * from outside. Every rule checked here is stated in SPEC.md. All hashing and
 * signature code is in assets/core.js.
 */
import {
  GENESIS, MANIFEST_FILES, sha256, canonical, checkEntry, commitment, merkleRoot, manifestHash, configRulesHash,
  rootHash, rootMessage, checkRootSignature, ed25519Supported, keyFingerprint, makeCheckpoint, compareCheckpoint
} from '../../assets/core.js';

export const STAGES = ['pledge', 'receipt', 'allocation', 'commitment', 'disbursement', 'delivery', 'loss', 'verification'];
export const EVENTS = ['evidence_added', 'dispute_opened', 'dispute_closed', 'redaction_lifted', 'content_withdrawn'];
const DATE = /^\d{4}-\d{2}-\d{2}$/, MONTH = /^\d{4}-\d{2}$/;
const DAY = 864e5;
const dayNum = s => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY);
const isObj = x => x && typeof x === 'object' && !Array.isArray(x);

/* ---------- a small JSON Schema checker (the subset the schemas in schema/ use) ---------- */
function typeOf(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v; }
export function validateSchema(v, s, root, path, out) {
  if (out.length > 20) return;
  if (s.$ref) { const d = root.$defs && root.$defs[s.$ref.replace('#/$defs/', '')]; if (!d) { out.push(path + ': unresolved $ref ' + s.$ref); return; } return validateSchema(v, d, root, path, out); }
  if (s.oneOf) {
    let best = null;
    for (const b of s.oneOf) { const o = []; validateSchema(v, b, root, path, o); if (!o.length) { best = o; break; } if (!best || o.length < best.length) best = o; }
    best.forEach(m => out.push(m));
  }
  if (s.type) {
    const ts = Array.isArray(s.type) ? s.type : [s.type], t = typeOf(v);
    if (!ts.some(x => x === t || (x === 'number' && t === 'integer'))) { out.push(path + ': expected ' + ts.join(' or ') + ', found ' + t); return; }
  }
  if ('const' in s && v !== s.const) out.push(path + ': must be "' + s.const + '"');
  if (s.enum && s.enum.indexOf(v) < 0) out.push(path + ': "' + v + '" is not one of ' + s.enum.join(', '));
  if (s.pattern && typeof v === 'string' && !new RegExp(s.pattern).test(v)) out.push(path + ': "' + (v.length > 40 ? v.slice(0, 40) + '...' : v) + '" does not match ' + s.pattern);
  if (typeof s.minimum === 'number' && typeof v === 'number' && v < s.minimum) out.push(path + ': ' + v + ' is below the minimum ' + s.minimum);
  if (typeof s.minLength === 'number' && typeof v === 'string' && v.length < s.minLength) out.push(path + ': string is shorter than ' + s.minLength);
  if (Array.isArray(v) && s.items) v.forEach((x, i) => validateSchema(x, s.items, root, path + '[' + i + ']', out));
  if (isObj(v)) {
    (s.required || []).forEach(k => { if (!(k in v)) out.push(path + ': missing required field "' + k + '"'); });
    if (s.properties) Object.keys(s.properties).forEach(k => { if (k in v) validateSchema(v[k], s.properties[k], root, path + '.' + k, out); });
    if (s.additionalProperties === false) Object.keys(v).forEach(k => { if (!s.properties || !(k in s.properties)) out.push(path + ': unexpected field "' + k + '"'); });
  }
}

/*
 * Which keys may vouch for this ledger, and where they came from.
 *   trust  { keys: [...], witness_policy? }  from outside: only these keys count
 *   pins   { id: base64 }                    from outside: replaces the public key of that id; for a role
 *                                            with at least one pinned key, only pinned keys count
 *   neither                                  keys come from config.json, next to the data
 */
export function resolveKeys(config, trust, pins, fail) {
  const cfgKeys = Array.isArray(config.keys) ? config.keys.filter(isObj) : [];
  const pinIds = Object.keys(pins || {});
  if (trust) {
    const keys = (Array.isArray(trust) ? trust : trust.keys || []).filter(isObj);
    keys.forEach(k => { const c = cfgKeys.filter(x => x.id === k.id)[0]; if (c && c.public_key !== k.public_key) fail('trust', 'config.json lists a different public key for "' + k.id + '" than the trust file. The key in the published files was replaced.'); });
    const extra = cfgKeys.filter(c => !keys.some(k => k.id === c.id)).map(c => c.id);
    return { keys, source: 'trust', outside: keys.length, fromConfig: 0, ignored: extra };
  }
  if (pinIds.length) {
    const pinned = [];
    pinIds.forEach(id => {
      const c = cfgKeys.filter(x => x.id === id)[0];
      if (!c) { fail('trust', 'Pinned key "' + id + '" is not in config.json, so its role and validity dates are unknown. Use --trust with a full key list.'); return; }
      if (c.public_key !== pins[id]) fail('trust', 'config.json lists a different public key for "' + id + '" than the pinned one. The key in the published files was replaced.');
      pinned.push(Object.assign({}, c, { public_key: pins[id] }));
    });
    const roles = new Set(pinned.map(k => k.role));
    const rest = cfgKeys.filter(c => !roles.has(c.role)), ignored = cfgKeys.filter(c => roles.has(c.role) && pinIds.indexOf(c.id) < 0).map(c => c.id);
    return { keys: pinned.concat(rest), source: 'pins', outside: pinned.length, fromConfig: rest.length, ignored, pinnedRoles: Array.from(roles) };
  }
  return { keys: cfgKeys, source: 'config', outside: 0, fromConfig: cfgKeys.length, ignored: [] };
}

/*
 * input:
 *   config, meta, entries, roots         parsed JSON
 *   files      { path: bytes }           raw bytes (Uint8Array or string) of every path in MANIFEST_FILES
 *   parsed     { plan, flags, attestations, outcomes }  optional, for cross-reference checks
 *   readFile   path => bytes or null     optional, to check earlier versions listed in plan.revisions
 *   schemas    { name: schema }          optional
 * opts:
 *   trust, pins                          keys from outside (see resolveKeys)
 *   since                                a checkpoint this log must extend
 *   now        "YYYY-MM-DD"              clock for the witness window; default is meta.as_of
 * returns { ok, problems: [{kind, message}], warnings, notes, stats, keys }
 */
export async function verifyLedger(input, opts) {
  opts = opts || {};
  const problems = [], warnings = [], notes = [], count = {};
  const fail = (kind, message) => { count[kind] = (count[kind] || 0) + 1; problems.push({ kind, message }); };
  const warn = m => warnings.push(m);
  const { config, meta, entries, roots } = input, parsed = input.parsed || {};
  const stats = { entries: 0, transactions: 0, events: 0, withdrawn: 0, withdrawnIds: [], hashesOk: 0, linksOk: 0, roots: 0, rootsOk: 0, agencyOk: 0, witnessOk: 0, witnessPending: 0, witnessOverdue: 0, lifted: 0, lateRecorded: 0, schemas: 0, manifestOk: false, keySource: 'config' };

  if (!isObj(config) || !isObj(meta) || !Array.isArray(entries) || !Array.isArray(roots)) { fail('schema', 'config.json and data/meta.json must be objects; data/entries.json and data/roots.json must be lists.'); return { ok: false, problems, warnings, notes, stats, count }; }
  const ledgerId = isObj(config.ledger) ? config.ledger.id : null;
  if (typeof ledgerId !== 'string' || !ledgerId) fail('schema', 'config.json has no ledger.id.');
  if (!isObj(config.ledger) || config.ledger.format !== 'v2') fail('schema', 'config.json ledger.format must be "v2".');

  /* ---- 1. schemas ---- */
  if (input.schemas) {
    const all = Object.assign({ config, meta, entries, roots }, parsed);
    Object.keys(input.schemas).forEach(k => {
      if (all[k] === undefined) return;
      const out = [];
      validateSchema(all[k], input.schemas[k], input.schemas[k], k, out);
      out.forEach(m => fail('schema', m));
      stats.schemas++;
    });
  }

  /* ---- 2. entries: canonical form, content hash, chain ---- */
  const vocab = name => new Set(((config.vocabularies && config.vocabularies[name]) || []).map(x => x && x.key));
  const lineKeys = vocab('budget_lines'), modKeys = vocab('modalities');
  const countryCodes = new Set(((parsed.plan && parsed.plan.countries) || []).map(c => c && c.code));
  const rules = new Map((Array.isArray(config.redaction_rules) ? config.redaction_rules : []).filter(isObj).map(r => [r.code, r]));
  const ids = new Map();
  let prev = GENESIS, prevRec = '';
  entries.forEach((e, i) => {
    const where = 'entry ' + (i + 1) + ' (' + (e && e.id) + ')';
    stats.entries++;
    if (!isObj(e)) { fail('schema', where + ' is not an object.'); return; }
    if (isObj(e.content)) { try { canonical(e.content); } catch (err) { fail('canonical', where + ': ' + err.message); } }
    const why = checkEntry(e, prev);
    if (why) fail(/prev_hash is not/.test(why) ? 'chain' : /Not canonical/.test(why) ? 'canonical' : 'hash', where + ': ' + why + '.');
    else stats.hashesOk++;
    if (typeof e.hash === 'string') prev = e.hash;
    if (ids.has(e.id)) fail('reference', where + ': the id is used more than once.');
    ids.set(e.id, i);
  });

  /* ---- 3. what the entries say ---- */
  const subjOf = new Map(), linkedBy = new Map(), drawn = new Map();
  entries.forEach((e, i) => {
    if (!isObj(e)) return;
    const where = 'entry ' + (i + 1) + ' (' + e.id + ')', c = e.content;
    const earlier = id => ids.has(id) && ids.get(id) < i;
    if (!isObj(c)) {
      stats.withdrawn++; stats.withdrawnIds.push(e.id);
      const by = isObj(e.withdrawn) ? e.withdrawn.by : null, j = ids.get(by), ev = j === undefined ? null : entries[j];
      if (!ev || !isObj(ev.content) || ev.content.kind !== 'event' || ev.content.event !== 'content_withdrawn' || ev.content.subject !== e.id) fail('withdrawal', where + ': content is withdrawn, but "' + by + '" is not a content_withdrawn event about this entry.');
      else if (j < i) fail('withdrawal', where + ': the withdrawal event comes before the entry it withdraws.');
      return;
    }
    if (typeof c.recorded_at !== 'string' || !DATE.test(c.recorded_at)) fail('order', where + ': recorded_at must be a date in the form YYYY-MM-DD.');
    else { if (c.recorded_at < prevRec) fail('order', where + ': recorded_at ' + c.recorded_at + ' is earlier than the entry before it (' + prevRec + '). The log must be in the order entries were recorded.'); prevRec = c.recorded_at; }
    const occ = c.occurred_on;
    if (occ != null && typeof c.recorded_at === 'string') {
      if (typeof occ !== 'string' || !(DATE.test(occ) || MONTH.test(occ))) fail('order', where + ': occurred_on must be YYYY-MM-DD, YYYY-MM or null.');
      else if (DATE.test(occ)) { if (occ > c.recorded_at) fail('order', where + ': occurred_on ' + occ + ' is after recorded_at ' + c.recorded_at + '.'); else if (occ < c.recorded_at && c.kind === 'transaction') stats.lateRecorded++; }
      else if (c.recorded_at.slice(0, 7) <= occ) fail('order', where + ': occurred_on is coarsened to ' + occ + ', so the entry must not be recorded before that month is over (recorded_at is ' + c.recorded_at + '). Otherwise recorded_at gives away the date that was withheld.');
      else if (c.kind === 'transaction') stats.lateRecorded++;
    }
    if (c.kind === 'event') {
      stats.events++;
      if (EVENTS.indexOf(c.event) < 0) fail('vocabulary', where + ': unknown event type "' + c.event + '".');
      if (!earlier(c.subject)) { fail('reference', where + ': subject "' + c.subject + '" is not an earlier entry.'); return; }
      if (!subjOf.has(c.subject)) subjOf.set(c.subject, []);
      subjOf.get(c.subject).push(e);
      const subj = entries[ids.get(c.subject)];
      if (c.event === 'content_withdrawn') { if (isObj(subj.content)) fail('withdrawal', where + ': says ' + c.subject + ' was withdrawn, but its content is still published.'); else if (!isObj(subj.withdrawn) || subj.withdrawn.by !== e.id) fail('withdrawal', where + ': ' + c.subject + ' names a different withdrawal event.'); }
      if (c.event === 'dispute_closed' && c.dispute != null) { const d = ids.has(c.dispute) ? entries[ids.get(c.dispute)] : null; if (!d || !earlier(c.dispute) || !isObj(d.content) || d.content.event !== 'dispute_opened' || d.content.subject !== c.subject) fail('reference', where + ': "' + c.dispute + '" is not an earlier dispute_opened event about the same entry.'); }
      if (c.event === 'redaction_lifted') {
        stats.lifted++;
        const red = isObj(subj.content) && Array.isArray(subj.content.redactions) ? subj.content.redactions.filter(r => r && r.field === c.field && r.commitment) : [];
        if (!isObj(subj.content)) warn(where + ': lifts a redaction on ' + c.subject + ', whose content is withdrawn, so the reveal cannot be checked.');
        else if (!red.length) fail('commitment', where + ': reveals "' + c.field + '" of ' + c.subject + ', but that entry made no commitment for that field.');
        else {
          let got = null;
          try { got = commitment(c.salt, c.field, c.value); } catch (err) { got = null; }
          if (typeof c.salt !== 'string' || !/^[0-9a-f]{64}$/.test(c.salt)) fail('commitment', where + ': salt must be 64 lowercase hex characters.');
          else if (!red.some(r => r.commitment === got)) fail('commitment', where + ': the revealed value of "' + c.field + '" does not match the commitment made in ' + c.subject + '.');
        }
      }
      return;
    }
    if (c.kind !== 'transaction') { fail('vocabulary', where + ': unknown kind "' + c.kind + '".'); return; }
    stats.transactions++;
    if (STAGES.indexOf(c.stage) < 0) fail('vocabulary', where + ': unknown stage "' + c.stage + '".');
    if (c.budget_line != null && !lineKeys.has(c.budget_line)) fail('vocabulary', where + ': budget_line "' + c.budget_line + '" is not in config.json.');
    if (c.modality != null && !modKeys.has(c.modality)) fail('vocabulary', where + ': modality "' + c.modality + '" is not in config.json.');
    if (c.country != null && countryCodes.size && !countryCodes.has(c.country)) fail('vocabulary', where + ': country "' + c.country + '" is not in data/plan.json.');
    const links = Array.isArray(c.parents) ? c.parents : [];
    let total = 0, linksOk = true;
    links.forEach(l => {
      if (!isObj(l) || !earlier(l.id)) { fail('reference', where + ': parent "' + (l && l.id) + '" is not an earlier entry.'); linksOk = false; return; }
      if (!Number.isSafeInteger(l.amount)) { fail('links', where + ': the link to ' + l.id + ' has no whole-number amount.'); linksOk = false; return; }
      total += l.amount;
      const p = entries[ids.get(l.id)];
      if (!isObj(p.content)) warn(where + ': links to ' + l.id + ', whose content is withdrawn. Its share can no longer be traced upstream.');
      else if (p.content.kind !== 'transaction') { fail('reference', where + ': parent ' + l.id + ' is an event, not a transaction.'); linksOk = false; }
      else { const k = l.id + '>' + c.stage; drawn.set(k, (drawn.get(k) || 0) + l.amount); linkedBy.set(l.id, p.content.amount); }
    });
    if (links.length && linksOk && total !== c.amount) fail('links', where + ': parent link amounts add up to ' + total + ' but the entry amount is ' + c.amount + '. Every unit of an entry must come from exactly one parent link.');
    else if (linksOk) stats.linksOk++;
    if (c.corrects != null && !earlier(c.corrects)) fail('reference', where + ': corrects "' + c.corrects + '", which is not an earlier entry.');
    if (c.replaces != null && (!earlier(c.replaces) || isObj(entries[ids.get(c.replaces)].content))) fail('reference', where + ': replaces "' + c.replaces + '", which is not an earlier withdrawn entry.');
    (Array.isArray(c.redactions) ? c.redactions : []).forEach(r => {
      if (!isObj(r)) return;
      const rule = rules.get(r.code);
      if (!rule) { fail('vocabulary', where + ': redaction code "' + r.code + '" is not in config.json.'); return; }
      if (rule.committed && !(typeof r.commitment === 'string' && /^[0-9a-f]{64}$/.test(r.commitment))) fail('commitment', where + ': the redaction of "' + r.field + '" (' + r.code + ') carries no commitment to the withheld value.');
    });
  });
  /* more drawn from a parent than it holds: reported, not fatal, because corrections and partial records are legitimate */
  let over = 0;
  drawn.forEach((v, k) => { const id = k.split('>')[0], amt = linkedBy.get(id); if (amt > 0 && v > amt) over++; });
  if (over) warn(over + ' parent entr' + (over === 1 ? 'y has' : 'ies have') + ' more linked to them by one later stage than their own amount.');

  /* ---- 4. keys ---- */
  const kr = resolveKeys(config, opts.trust || null, opts.pins || null, fail);
  stats.keySource = kr.source;
  const sigOk = await ed25519Supported();
  if (!sigOk) fail('signature', 'This runtime cannot verify Ed25519 signatures, so no signature was checked. Use Node 20 or later.');
  const policySrc = (opts.trust && isObj(opts.trust.witness_policy)) ? opts.trust.witness_policy : (isObj(config.integrity) && isObj(config.integrity.witness_policy) ? config.integrity.witness_policy : {});
  const policy = { required: Number.isInteger(policySrc.required) ? policySrc.required : 0, within_days: Number.isInteger(policySrc.within_days) ? policySrc.within_days : 0 };
  const clock = opts.now || meta.as_of;
  if (typeof clock !== 'string' || !DATE.test(clock)) fail('meta', 'No usable date for the witness window: data/meta.json as_of must be YYYY-MM-DD.');

  /* ---- 5. roots: coverage, Merkle root, chain of roots, manifest hash, signatures, witness policy ---- */
  let p = 0, prevRoot = GENESIS, prevDate = '';
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i], where = 'root ' + (i + 1) + ' (' + (r && r.date) + ')';
    stats.roots++;
    if (!isObj(r)) { fail('root', where + ' is not an object.'); continue; }
    let ok = true;
    const bad = m => { ok = false; fail('root', where + ': ' + m); };
    if (r.seq !== i + 1) bad('seq is ' + r.seq + ', expected ' + (i + 1) + '.');
    if (typeof r.date !== 'string' || !DATE.test(r.date)) bad('date must be YYYY-MM-DD.');
    else { if (r.date <= prevDate) bad('date is not later than the root before it.'); prevDate = r.date; }
    if (r.first_index !== p) bad('first_index is ' + r.first_index + ', expected ' + p + '.');
    const n = Number.isInteger(r.entry_count) && r.entry_count >= 0 ? r.entry_count : 0;
    if (!n) bad('entry_count must be at least 1.');
    const slice = entries.slice(p, p + n);
    if (slice.length < n) bad('covers ' + n + ' entries but only ' + slice.length + ' remain in the log.');
    else if (merkleRoot(slice.map(e => e.hash)) !== r.entries_root) bad('entries_root does not recompute from the entries it covers.');
    slice.forEach(e => { if (isObj(e.content) && e.content.recorded_at !== r.date) { ok = false; fail('order', where + ': covers ' + e.id + ', which was recorded on ' + e.content.recorded_at + '. A root covers the entries recorded on its date.'); } });
    p += n;
    if (r.prev_root_hash !== prevRoot) bad('prev_root_hash is not the hash of the root before it.');
    if (!isObj(r.manifest) || manifestHash(r.manifest) !== r.manifest_hash) bad('manifest_hash is not the hash of the manifest.');
    let rh = null;
    try { rh = rootHash(ledgerId, r); } catch (err) { rh = null; }
    if (rh !== r.root_hash) bad('root_hash does not recompute from the root message.');
    prevRoot = typeof r.root_hash === 'string' ? r.root_hash : prevRoot;
    if (ok) stats.rootsOk++;
    if (!sigOk) continue;
    const explain = (role, sig, v) => {
      const id = sig && sig.key_id;
      if (v === 'missing') return 'has no ' + role + ' signature.';
      if (v === 'nokey') return role + ' signature names key "' + id + '", which is ' + (kr.source === 'config' ? 'not in config.json' : 'not among the keys supplied from outside') + '.';
      if (v === 'keydate') return role + ' signature is from key "' + id + '", which was not valid on ' + r.date + ' (expired, not yet valid, or revoked).';
      return role + ' signature by "' + id + '" is ' + v + '.';
    };
    const a = await checkRootSignature(kr.keys, 'agency', ledgerId, r, r.agency_signature);
    if (a === 'valid') stats.agencyOk++; else fail('signature', where + ': ' + explain('agency', r.agency_signature, a));
    const good = new Set();
    for (const w of Array.isArray(r.witness_signatures) ? r.witness_signatures : []) {
      const v = await checkRootSignature(kr.keys, 'witness', ledgerId, r, w);
      if (v === 'valid') { good.add(w.key_id); stats.witnessOk++; } else fail('signature', where + ': ' + explain('witness', w, v));
    }
    if (good.size < policy.required && typeof clock === 'string' && DATE.test(clock) && typeof r.date === 'string' && DATE.test(r.date)) {
      const age = dayNum(clock) - dayNum(r.date);
      if (age > policy.within_days) { stats.witnessOverdue++; fail('witness', where + ': has ' + good.size + ' valid witness signature' + (good.size === 1 ? '' : 's') + ', the policy requires ' + policy.required + ' within ' + policy.within_days + ' days, and the root is ' + age + ' days old.'); }
      else stats.witnessPending++;
    }
  }
  if (p !== entries.length) fail('root', (entries.length - p) + ' entr' + (entries.length - p === 1 ? 'y is' : 'ies are') + ' not covered by any signed root.');
  if (!roots.length) fail('root', 'There are no signed roots.');

  /* ---- 6. manifest: the other published files must be the ones the latest root signed ---- */
  const last = roots.length ? roots[roots.length - 1] : null;
  if (last && isObj(last.manifest) && input.files) {
    let all = true;
    const mf = isObj(last.manifest.files) ? last.manifest.files : {};
    MANIFEST_FILES.forEach(path => {
      const bytes = input.files[path];
      if (bytes == null) { all = false; fail('manifest', path + ' is missing, but the latest signed root (' + last.date + ') lists it.'); return; }
      if (sha256(bytes) !== mf[path]) { all = false; fail('manifest', path + ' is not the file the latest signed root (' + last.date + ') committed to. It was changed, or replaced with an older copy, without a new signed root.'); }
    });
    Object.keys(mf).forEach(path => { if (MANIFEST_FILES.indexOf(path) < 0) warn('The manifest lists ' + path + ', which this verifier does not know to check.'); });
    let rulesHash = null;
    try { rulesHash = configRulesHash(config); } catch (err) { fail('canonical', 'config.json rule sections: ' + err.message); }
    if (rulesHash !== last.manifest.config_rules) { all = false; fail('manifest', 'config.json: the rule-bearing sections (vocabularies, redaction rules, classification rules, flag categories and statuses, integrity policy, keys, currency) are not the ones the latest signed root (' + last.date + ') committed to.'); }
    stats.manifestOk = all;
  }
  /* earlier versions of the plan that are still published must be the files earlier roots signed */
  const revs = parsed.plan && Array.isArray(parsed.plan.revisions) ? parsed.plan.revisions : [];
  for (const rv of revs) {
    if (!isObj(rv) || !rv.file || !input.readFile) continue;
    const bytes = input.readFile(rv.file);
    if (bytes == null) { fail('manifest', rv.file + ' (plan version ' + rv.version + ') is listed in data/plan.json but cannot be read.'); continue; }
    const h = sha256(bytes);
    if (!roots.some(r => isObj(r) && isObj(r.manifest) && isObj(r.manifest.files) && r.manifest.files['data/plan.json'] === h)) fail('manifest', rv.file + ' (plan version ' + rv.version + ') does not match the plan that any signed root committed to.');
  }

  /* ---- 7. meta and cross-references ---- */
  if (meta.ledger_id !== ledgerId) fail('meta', 'data/meta.json ledger_id is "' + meta.ledger_id + '", config.json says "' + ledgerId + '".');
  if (meta.entry_count !== entries.length) fail('meta', 'data/meta.json says ' + meta.entry_count + ' entries, the log has ' + entries.length + '.');
  if (entries.length && meta.head_hash !== entries[entries.length - 1].hash) fail('meta', 'data/meta.json head_hash is not the hash of the last entry.');
  if (last && typeof meta.as_of === 'string' && meta.as_of < last.date) fail('meta', 'data/meta.json as_of (' + meta.as_of + ') is earlier than the latest root (' + last.date + ').');
  (Array.isArray(parsed.flags) ? parsed.flags : []).forEach(f => { if (isObj(f) && !ids.has(f.entry_id)) fail('reference', 'flag ' + f.id + ' is about "' + f.entry_id + '", which is not in the log.'); });
  const rootHashes = new Set(roots.map(r => r && r.root_hash));
  (Array.isArray(parsed.attestations) ? parsed.attestations : []).forEach(a => { if (isObj(a) && a.signed_root && !rootHashes.has(a.signed_root)) fail('reference', 'attestation ' + a.id + ' names a signed root that is not in data/roots.json.'); });

  /* ---- 8. append-only: does this log extend a checkpoint taken earlier? ---- */
  if (opts.since) compareCheckpoint(opts.since, ledgerId, entries, roots).forEach(m => fail('checkpoint', 'The log does not extend the checkpoint: ' + m + '.'));

  /* ---- where trust came from ---- */
  if (kr.source === 'config') notes.push('KEYS CAME FROM THE SAME PLACE AS THE DATA. The public keys were read from config.json, which is published by whoever publishes the ledger. This result shows the files are internally consistent. It does not show who signed them. Supply the keys from outside with --pin-key or --trust.');
  else if (kr.source === 'pins') notes.push('Keys supplied from outside: ' + kr.outside + ' pinned (' + kr.pinnedRoles.join(', ') + ').' + (kr.fromConfig ? ' ' + kr.fromConfig + ' key' + (kr.fromConfig === 1 ? '' : 's') + ' of other roles still came from config.json.' : '') + (kr.ignored.length ? ' Ignored, because not pinned: ' + kr.ignored.join(', ') + '.' : ''));
  else notes.push('Keys supplied from outside: ' + kr.outside + ' from the trust file.' + (kr.ignored.length ? ' Keys in config.json that the trust file does not list were ignored: ' + kr.ignored.join(', ') + '.' : ''));
  if (!opts.since) notes.push('No earlier checkpoint was given (--since), so this run cannot tell whether history was rewritten and re-signed since you last looked.');
  if (!opts.now) notes.push('The witness window was measured against the dataset\'s own reporting date (' + meta.as_of + '). Pass --now today to measure it against the real date.');
  stats.keys = kr.keys.map(k => ({ id: k.id, role: k.role, fingerprint: keyFingerprint(k.public_key) }));
  stats.policy = policy;
  return { ok: problems.length === 0, problems, warnings, notes, stats, count, checkpoint: makeCheckpoint(ledgerId, entries, roots, true) };
}
