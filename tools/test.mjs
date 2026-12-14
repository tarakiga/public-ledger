#!/usr/bin/env node
/*
 * Tests for ledger format v2. No dependencies: node tools/test.mjs
 *
 *   1. spec/test-vectors.json is reproduced by assets/core.js.
 *   2. Canonical JSON rejects what the specification says it must.
 *   3. The published demo ledger verifies.
 *   4. Attack cases. Each one changes the demo ledger the way an attacker (or
 *      a careless publisher) could, and asserts that the verifier fails FOR
 *      THE RIGHT REASON, not merely that it fails. Where the attacker is the
 *      publisher, the case re-seals and re-signs everything with the demo
 *      keys, so only the one rule under test is left to catch it.
 *   5. A content withdrawal, done properly, passes.
 *
 * The demo signing keys are derived from a seed in tools/lib/demo-keys.mjs,
 * which is why a test can sign with them. A real ledger's keys are not public.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as core from '../assets/core.js';
import { verifyLedger } from './lib/verify-core.mjs';
import { keyFromSeed, sign, buildManifest, buildRoot, jsonPretty } from './lib/build.mjs';
import { demoKeys } from './lib/demo-keys.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(join(ROOT, rel));
const readJson = rel => JSON.parse(read(rel).toString('utf8'));
const VEC = readJson('spec/test-vectors.json');
const SCHEMAS = {};
['config', 'meta', 'plan', 'entries', 'roots', 'attestations', 'flags', 'outcomes'].forEach(k => { SCHEMAS[k] = readJson('schema/' + k + '.schema.json'); });
const KEYS = await demoKeys(['attacker-agency', 'attacker-witness']);
const clone = x => JSON.parse(JSON.stringify(x));

/* A fresh in-memory copy of the published demo site, in the shape verifyLedger takes. */
function site() {
  const s = { config: readJson('config.json'), meta: readJson('data/meta.json'), entries: readJson('data/entries.json'), roots: readJson('data/roots.json'), files: {}, parsed: {}, schemas: SCHEMAS };
  core.MANIFEST_FILES.forEach(p => { s.files[p] = new Uint8Array(read(p)); });
  ['plan', 'flags', 'attestations', 'outcomes'].forEach(k => { s.parsed[k] = readJson('data/' + k + '.json'); });
  s.readFile = rel => { try { return read(rel); } catch (err) { return null; } };
  return s;
}
const setFile = (s, name, value) => { s.parsed[name] = value; s.files['data/' + name + '.json'] = new TextEncoder().encode(jsonPretty(value)); };
/*
 * What a publisher who holds the signing keys can do after changing history:
 * re-seal every entry, fix meta.json, and re-sign every root. `keys` maps key
 * id to keypair; `from` is the first entry whose content changed.
 */
async function republish(s, keys) {
  let prev = core.GENESIS;
  s.entries = s.entries.map(e => {
    const ch = e.content ? core.contentHash(e.content) : e.content_hash, o = Object.assign({}, e, { prev_hash: prev, content_hash: ch, hash: core.entryHash(prev, ch) });
    prev = o.hash; return o;
  });
  s.meta = Object.assign({}, s.meta, { entry_count: s.entries.length, head_hash: s.entries.length ? s.entries[s.entries.length - 1].hash : core.GENESIS });
  s.files['data/meta.json'] = new TextEncoder().encode(jsonPretty(s.meta));
  const ledgerId = s.config.ledger.id, oldToNew = new Map(), out = [];
  for (let i = 0; i < s.roots.length; i++) {
    const r = s.roots[i], last = i === s.roots.length - 1;
    if (last) {
      /* attestations name earlier roots by hash, and the last manifest covers the attestations file */
      setFile(s, 'attestations', s.parsed.attestations.map(a => Object.assign({}, a, { signed_root: oldToNew.get(a.signed_root) || a.signed_root })));
    }
    const manifest = last ? buildManifest(s.files, s.config) : r.manifest;
    const hashes = s.entries.slice(r.first_index, r.first_index + r.entry_count).map(e => e.hash);
    const signer = x => ({ key_id: x.key_id, key: keys[x.key_id], signed_at: x.signed_at });
    const n = await buildRoot(ledgerId, out[i - 1] || null, r.date, r.first_index, hashes, manifest, { agency: r.agency_signature ? signer(r.agency_signature) : null, witnesses: (r.witness_signatures || []).map(signer) }, r.mirrors_confirmed === undefined ? {} : { mirrors_confirmed: r.mirrors_confirmed });
    oldToNew.set(r.root_hash, n.root_hash); out.push(n);
  }
  s.roots = out;
  return s;
}
const kinds = res => Array.from(new Set(res.problems.map(p => p.kind))).sort();
const messages = (res, kind) => res.problems.filter(p => p.kind === kind).map(p => p.message).join('\n');
const find = (s, pred) => s.entries.findIndex(e => e.content && pred(e.content));
const PINS = () => { const p = {}; readJson('config.json').keys.forEach(k => { p[k.id] = k.public_key; }); return p; };

/* ---------------- 1. test vectors ---------------- */
test('vectors: SHA-256', () => { VEC.hash.cases.forEach(c => assert.equal(core.sha256(c.input), c.sha256)); });
test('vectors: canonical JSON', () => { VEC.canonical_json.cases.forEach(c => { assert.equal(core.canonical(c.value), c.canonical, c.name); assert.equal(core.sha256(c.canonical), c.sha256, c.name); }); });
test('vectors: entries (content_hash, hash, chain, withdrawn form)', () => {
  let prev = VEC.entries.genesis_prev_hash;
  assert.equal(prev, '0'.repeat(64));
  VEC.entries.chain.forEach(e => {
    assert.equal(core.canonical(e.content), e.canonical);
    assert.equal(core.contentHash(e.content), e.content_hash);
    assert.equal(e.prev_hash, prev);
    assert.equal(core.entryHash(prev, e.content_hash), e.hash);
    assert.equal(core.checkEntry({ id: e.content.id, prev_hash: e.prev_hash, content_hash: e.content_hash, hash: e.hash, content: e.content }, prev), null);
    prev = e.hash;
  });
  assert.equal(core.checkEntry(VEC.entries.withdrawn_form_of_first_entry, VEC.entries.genesis_prev_hash), null, 'a withdrawn entry still links');
});
test('vectors: Merkle roots for 1, 2, 3 and 5 leaves, and proofs', async () => {
  assert.deepEqual(VEC.merkle.trees.map(t => t.entry_hashes.length), [1, 2, 3, 5]);
  VEC.merkle.trees.forEach(t => { assert.equal(core.merkleRoot(t.entry_hashes), t.root); assert.deepEqual(core.merkleLevels(t.entry_hashes), t.levels); });
  assert.equal(core.merkleRoot([]), VEC.merkle.empty_root);
  const five = VEC.merkle.trees[3];
  for (const p of VEC.merkle.proofs) {
    assert.deepEqual(core.merkleProof(core.merkleLevels(five.entry_hashes), p.index), p.proof);
    assert.equal(core.foldProofSync(p.entry_hash, p.proof), p.root);
    assert.equal(await core.foldProof(p.entry_hash, p.proof), p.root);
    assert.notEqual(core.foldProofSync(five.entry_hashes[(p.index + 1) % 5], p.proof), p.root, 'a proof for one leaf does not fit another');
  }
  /* domain separation: a leaf hash can never be taken for an inner node */
  assert.notEqual(core.merkleLeaf(five.entry_hashes[0]), core.sha256(five.entry_hashes[0]));
});
test('vectors: commitment and its reveal', () => {
  const c = VEC.commitment;
  assert.equal(c.salt.length, 64);
  assert.equal(core.sha256(c.preimage), c.commitment);
  assert.equal(core.commitment(c.salt, c.field, c.value), c.commitment);
  assert.equal(core.commitment(c.reveal_event.salt, c.reveal_event.field, c.reveal_event.value), c.commitment);
  assert.notEqual(core.commitment(c.salt, c.field, c.a_value_that_must_not_match), c.commitment);
});
test('vectors: root message, root hash and Ed25519 signature (RFC 8032 test key 1)', async () => {
  const r = VEC.root;
  assert.equal(core.manifestHash(r.root.manifest), r.root.manifest_hash);
  assert.equal(core.rootMessage(r.ledger_id, r.root), r.message);
  assert.equal(core.rootHash(r.ledger_id, r.root), r.root_hash);
  assert.equal(core.keyFingerprint(r.key.public_key), r.key.fingerprint);
  const k = await keyFromSeed(core.hexToBytes(r.key.secret_seed_hex));
  assert.equal(k.pub, r.key.public_key);
  assert.equal(await sign(k, r.message), r.signature, 'Ed25519 is deterministic');
  assert.equal(await core.ed25519Verify(r.key.public_key, r.signature, r.message), 'valid');
  assert.equal(await core.ed25519Verify(r.key.public_key, r.signature, r.message.replace('|1|', '|2|')), 'invalid');
});
test('vectors: key validity window and checkpoint', () => {
  VEC.key_validity.cases.forEach(c => assert.equal(core.keyValidOn(VEC.key_validity.key, c[0]), c[1], c[0]));
  assert.equal(VEC.checkpoint.format, core.CHECKPOINT_FORMAT);
});

/* ---------------- 2. canonical JSON refuses what it must ---------------- */
test('canonical JSON rejects floats, unsafe integers, non-NFC text and unpaired surrogates', () => {
  VEC.canonical_json.must_reject.forEach(c => assert.throws(() => core.canonical(JSON.parse(c.json)), /Not canonical/, c.name));
  assert.throws(() => core.canonical({ a: 0.1 }), /not an integer/);
  assert.throws(() => core.canonical({ a: NaN }), /Not canonical/);
  assert.throws(() => core.canonical({ a: Infinity }), /Not canonical/);
  assert.throws(() => core.canonical({ a: 2 ** 53 }), /safe integer/);
  assert.throws(() => core.canonical({ a: 'é' }), /NFC/);
  assert.throws(() => core.canonical({ a: undefined }), /Not canonical/);
  assert.equal(core.canonical({ a: 'é' }), '{"a":"é"}');
  assert.equal(core.canonical({ a: 1.0 }), '{"a":1}', 'an integer written with a decimal point in a file is still an integer');
});

/* ---------------- 3. the published demo ---------------- */
test('demo ledger verifies; without outside keys the result says it is internal consistency only', async () => {
  const res = await verifyLedger(site(), {});
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  assert.equal(res.stats.keySource, 'config');
  assert.match(res.notes.join('\n'), /KEYS CAME FROM THE SAME PLACE AS THE DATA/);
  assert.ok(res.stats.withdrawn >= 1 && res.stats.lifted >= 3 && res.stats.lateRecorded >= 1 && res.stats.witnessPending >= 1);
  assert.equal(res.stats.witnessOverdue, 0);
});
test('demo ledger verifies with every key pinned, and then makes no such caveat', async () => {
  const res = await verifyLedger(site(), { pins: PINS() });
  assert.deepEqual(res.problems, []);
  assert.notEqual(res.stats.keySource, 'config');
  assert.doesNotMatch(res.notes.join('\n'), /KEYS CAME FROM THE SAME PLACE AS THE DATA/);
});
test('republishing the unchanged demo with the demo keys reproduces it exactly (the test helper is faithful)', async () => {
  const a = site(), b = await republish(site(), KEYS);
  assert.deepEqual(b.entries, a.entries);
  assert.deepEqual(b.roots, a.roots);
});

/* ---------------- 4. attacks ---------------- */
test('attack: an amount is changed in place -> hash failure at that entry', async () => {
  /* a pledge has no parent links, so nothing but the hash can notice */
  const s = site(), i = find(s, c => c.stage === 'pledge');
  s.entries[i].content.amount += 1;
  const res = await verifyLedger(s, {});
  assert.equal(res.ok, false);
  assert.deepEqual(kinds(res), ['hash']);
  assert.match(messages(res, 'hash'), new RegExp(s.entries[i].id + '.*content does not produce the published content_hash'));
});
test('attack: history rewritten and re-signed with replaced keys -> passes on its own, fails when the original keys are pinned', async () => {
  const original = PINS(), s = site(), i = find(s, c => c.stage === 'disbursement');
  s.entries[i].content.amount -= 100000;
  s.entries[i].content.parents[0].amount -= 100000;
  /* the attacker controls the web server: new keys under the old ids, in config.json */
  const evil = { 'agency-2022a': KEYS['attacker-agency'], 'agency-2022b': KEYS['attacker-agency'], 'witness-a': KEYS['attacker-witness'], 'witness-b': KEYS['attacker-witness'] };
  s.config.keys.forEach(k => { k.public_key = evil[k.id].pub; });
  await republish(s, evil);
  const alone = await verifyLedger(s, {});
  assert.deepEqual(alone.problems, [], 'this is exactly why keys from the same place as the data prove little');
  assert.match(alone.notes.join('\n'), /KEYS CAME FROM THE SAME PLACE AS THE DATA/);
  const pinned = await verifyLedger(s, { pins: original });
  assert.equal(pinned.ok, false);
  /* witness: the attacker's co-signatures do not count either, so the witness policy fails as well */
  assert.deepEqual(kinds(pinned), ['signature', 'trust', 'witness']);
  assert.match(messages(pinned, 'trust'), /The key in the published files was replaced/);
  assert.match(messages(pinned, 'signature'), /does not verify|invalid/i);
  /* a trust file obtained elsewhere catches it too */
  const trusted = await verifyLedger(s, { trust: { keys: readJson('config.json').keys } });
  assert.deepEqual(kinds(trusted), ['signature', 'trust', 'witness']);
});
test('attack: history rewritten and re-signed with the real keys -> only an old checkpoint catches it', async () => {
  const before = await verifyLedger(site(), {});
  const s = site(), i = find(s, c => c.stage === 'disbursement');
  s.entries[i].content.amount -= 100000;
  s.entries[i].content.parents[0].amount -= 100000;
  await republish(s, KEYS);
  assert.deepEqual((await verifyLedger(s, { pins: PINS() })).problems, [], 'a publisher with its keys can rewrite history undetected by signatures');
  const res = await verifyLedger(s, { pins: PINS(), since: before.checkpoint });
  assert.deepEqual(kinds(res), ['checkpoint']);
  assert.match(messages(res, 'checkpoint'), new RegExp('rewritten: entry ' + (i + 1) + ' '));
});
test('attack: the log is truncated and re-signed -> fails against a checkpoint taken before', async () => {
  const full = site(), cp = core.makeCheckpoint(full.config.ledger.id, full.entries, full.roots, true);
  const s = site(), drop = s.roots.pop();
  s.entries = s.entries.slice(0, drop.first_index);
  await republish(s, KEYS);
  assert.deepEqual((await verifyLedger(s, {})).problems, [], 'a truncated log is consistent with itself');
  const res = await verifyLedger(s, { since: cp });
  assert.equal(res.ok, false);
  assert.deepEqual(kinds(res), ['checkpoint']);
  assert.match(messages(res, 'checkpoint'), /truncated: the checkpoint covers 873 entries, the log now has 872/);
  assert.match(messages(res, 'checkpoint'), /truncated: the checkpoint covers 137 signed roots/);
  /* and the other way round: the full log extends a checkpoint taken from the truncated copy */
  const older = core.makeCheckpoint(s.config.ledger.id, site().entries.slice(0, drop.first_index), site().roots.slice(0, -1), true);
  assert.deepEqual((await verifyLedger(site(), { since: older })).problems, []);
});
test('attack: a flag is deleted from flags.json -> manifest failure naming the file', async () => {
  const s = site();
  setFile(s, 'flags', s.parsed.flags.slice(1));
  const res = await verifyLedger(s, {});
  assert.deepEqual(kinds(res), ['manifest']);
  assert.match(messages(res, 'manifest'), /data\/flags\.json/);
  assert.doesNotMatch(messages(res, 'manifest'), /plan\.json/);
});
test('attack: plan.json is edited -> manifest failure naming the file', async () => {
  const s = site(), plan = clone(s.parsed.plan);
  plan.rows[0].amount += 100;
  setFile(s, 'plan', plan);
  const res = await verifyLedger(s, {});
  assert.deepEqual(kinds(res), ['manifest']);
  assert.match(messages(res, 'manifest'), /data\/plan\.json/);
  /* even a change that alters no value, such as re-indenting the file, is caught: the manifest is over bytes */
  const t = site(); t.files['data/plan.json'] = new TextEncoder().encode(JSON.stringify(t.parsed.plan));
  assert.match(messages(await verifyLedger(t, {}), 'manifest'), /data\/plan\.json/);
});
test('attack: a redaction is lifted with a value that was not the one committed to -> commitment failure', async () => {
  const s = site(), i = find(s, c => c.event === 'redaction_lifted' && c.field === 'counterparty_name');
  assert.ok(i >= 0);
  s.entries[i].content.value = 'A More Convenient Supplier';
  await republish(s, KEYS);
  const res = await verifyLedger(s, { pins: PINS() });
  assert.deepEqual(kinds(res), ['commitment']);
  assert.match(messages(res, 'commitment'), new RegExp(s.entries[i].id + '.*does not match the commitment'));
});
test('attack: a root is signed with a key that had expired -> signature failure for that reason', async () => {
  const s = site(), last = s.roots[s.roots.length - 1];
  last.agency_signature.key_id = 'agency-2022a';
  await republish(s, KEYS);
  const res = await verifyLedger(s, { pins: PINS() });
  assert.deepEqual(kinds(res), ['signature']);
  assert.match(messages(res, 'signature'), /agency-2022a.*not valid on 2022-05-30/);
  /* the signature itself is mathematically fine, which is the point */
  assert.equal(await core.ed25519Verify(KEYS['agency-2022a'].pub, s.roots[s.roots.length - 1].agency_signature.signature, core.rootMessage(s.config.ledger.id, s.roots[s.roots.length - 1])), 'valid');
});
test('attack: a root past the witness window has no co-signature -> witness failure; inside the window it is only pending', async () => {
  const s = site(), old = s.roots[10];
  old.witness_signatures = [];
  const res = await verifyLedger(s, {});
  assert.deepEqual(kinds(res), ['witness']);
  assert.match(messages(res, 'witness'), new RegExp('root ' + old.seq + ' .*' + old.date));
  assert.equal(res.stats.witnessOverdue, 1);
  /* the untouched demo: its last root is pending today, and overdue once the clock moves past the window */
  const ok = await verifyLedger(site(), {});
  assert.equal(ok.stats.witnessPending, 1);
  const later = await verifyLedger(site(), { now: '2022-06-10' });
  assert.deepEqual(kinds(later), ['witness']);
  /* a co-signature by a key that is not a witness key does not count */
  const t = site(), r = t.roots[10];
  r.witness_signatures = [{ key_id: 'agency-2022a', signature: await sign(KEYS['agency-2022a'], core.rootMessage(t.config.ledger.id, r)), signed_at: r.date }];
  assert.ok(kinds(await verifyLedger(t, {})).indexOf('witness') >= 0);
});
test('attack: an entry whose parent link amounts do not add up to its amount -> links failure', async () => {
  const s = site(), i = find(s, c => c.stage === 'allocation' && c.parents.length > 1);
  assert.ok(i >= 0);
  s.entries[i].content.parents[0].amount += 5;
  await republish(s, KEYS);
  const res = await verifyLedger(s, { pins: PINS() });
  assert.deepEqual(kinds(res), ['links']);
  assert.match(messages(res, 'links'), new RegExp(s.entries[i].id));
});
test('attack: a float smuggled into hashed content -> canonical failure', async () => {
  const s = site(), i = find(s, c => c.stage === 'disbursement');
  s.entries[i].content.amount += 0.5;
  s.schemas = null;
  const res = await verifyLedger(s, {});
  assert.ok(kinds(res).indexOf('canonical') >= 0 || /not an integer/.test(messages(res, 'hash')), JSON.stringify(kinds(res)));
});

/* ---------------- 5. a proper content withdrawal ---------------- */
test('a content withdrawal passes, is counted, and still extends an earlier checkpoint', async () => {
  const before = await verifyLedger(site(), {});
  const s = site(), ledgerId = s.config.ledger.id;
  const linked = new Set(); s.entries.forEach(e => { if (!e.content) return; (e.content.parents || []).forEach(p => linked.add(p.id)); ['subject', 'corrects', 'replaces', 'dispute', 'correction', 'replaced_by'].forEach(k => { if (e.content[k]) linked.add(e.content[k]); }); });
  let i = -1; s.entries.forEach((e, j) => { if (e.content && e.content.stage === 'verification' && !linked.has(e.id)) i = j; });
  assert.ok(i >= 0, 'the demo has a leaf entry to withdraw');
  const target = s.entries[i], date = s.meta.as_of, id = 'PL-' + String(s.entries.length + 1).padStart(5, '0');
  /* 1. the entry keeps id, prev_hash, content_hash and hash; its content is replaced by a pointer to the event */
  s.entries[i] = { id: target.id, prev_hash: target.prev_hash, content_hash: target.content_hash, hash: target.hash, withdrawn: { by: id, on: date } };
  /* 2. the event is appended like any other entry */
  const ev = core.sealEntries([{ content: { kind: 'event', id: id, event: 'content_withdrawn', subject: target.id, occurred_on: date, recorded_at: date, reason: 'Test: the note identified a private person.', replaced_by: null } }], s.entries[s.entries.length - 1].hash)[0];
  s.entries.push(ev);
  /* 3. meta.json and a new signed root follow */
  s.meta = Object.assign({}, s.meta, { entry_count: s.entries.length, head_hash: ev.hash });
  s.files['data/meta.json'] = new TextEncoder().encode(jsonPretty(s.meta));
  s.roots.push(await buildRoot(ledgerId, s.roots[s.roots.length - 1], date, s.entries.length - 1, [ev.hash], buildManifest(s.files, s.config), { agency: { key_id: 'agency-2022b', key: KEYS['agency-2022b'] }, witnesses: [{ key_id: 'witness-a', key: KEYS['witness-a'] }] }));
  const res = await verifyLedger(s, { pins: PINS(), since: before.checkpoint });
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  assert.equal(res.stats.withdrawn, before.stats.withdrawn + 1);
  assert.ok(res.stats.withdrawnIds.indexOf(target.id) >= 0);
  assert.equal(res.stats.hashesOk, s.entries.length, 'the withdrawn entry still links');

  /* done wrongly: content removed with no event -> withdrawal failure */
  const bad = site(); bad.entries[i] = { id: target.id, prev_hash: target.prev_hash, content_hash: target.content_hash, hash: target.hash, withdrawn: { by: 'PL-99999', on: date } };
  assert.deepEqual(kinds(await verifyLedger(bad, {})), ['withdrawal']);
  /* done wrongly: an entry silently dropped from the file -> the chain breaks */
  const gone = site(); gone.entries.splice(i, 1);
  assert.ok(kinds(await verifyLedger(gone, {})).indexOf('hash') >= 0 || kinds(await verifyLedger(gone, {})).indexOf('chain') >= 0);
});
