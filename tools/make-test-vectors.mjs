#!/usr/bin/env node
/*
 * Writes spec/test-vectors.json: fixed inputs with the outputs that any
 * implementation of ledger format v2 (SPEC.md) must reproduce.
 * Deterministic: running it again gives a byte-identical file.
 *
 * The signing key is test key 1 of RFC 8032 section 7.1. Its private half is
 * published in the RFC, so it must never be trusted for anything.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as core from '../assets/core.js';
import { keyFromSeed, sign } from './lib/build.mjs';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'spec', 'test-vectors.json');
const RFC8032_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC8032_PUBLIC = '11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=';
const fake = n => core.sha256('test-vector ' + n);

/* ---- canonical JSON ---- */
const canonCases = [
  { name: 'keys sorted by UTF-16 code unit, no whitespace', value: { b: 1, a: [true, false, null], A: 'x', aa: {} } },
  { name: 'integers only; negative and zero', value: { n: [0, -1, 9007199254740991, -9007199254740991] } },
  { name: 'strings escaped as JSON.stringify does; non-ASCII kept as is', value: { s: 'line\nbreak "quoted" \\ tab\t café 中文 🌾' } },
  { name: 'a decimal is carried as a string', value: { fx_rate: '0.9137', amount: 123456 } },
  { name: 'empty containers', value: { a: [], o: {}, s: '' } }
].map(c => Object.assign(c, { canonical: core.canonical(c.value), sha256: core.sha256(core.canonical(c.value)) }));
/* These are given as JSON text, because some cannot survive a JSON round trip unchanged. */
const canonRejects = [
  { name: 'a number with a fraction', json: '{"amount":1.5}' },
  { name: 'an exponent that is not an integer', json: '{"amount":1e-3}' },
  { name: 'an integer outside the safe range', json: '{"amount":9007199254740993}' },
  { name: 'a string that is not NFC (e followed by a combining acute accent)', json: '{"name":"cafe\\u0301"}' },
  { name: 'an object key that is not NFC', json: '{"cafe\\u0301":1}' },
  { name: 'an unpaired surrogate', json: '{"name":"\\ud83c"}' }
];

/* ---- entries ---- */
const salt = fake('salt').slice(0, 64);
const withheldName = 'Example Haulage Ltd';
const contents = [
  { kind: 'transaction', id: 'T-0001', stage: 'pledge', occurred_on: '2030-01-05', recorded_at: '2030-01-06', parents: [], amount: 250000000, original_currency: 'EUR', original_amount: 228425000, fx_rate: '0.9137', donor: 'Example Donor', counterparty_category: 'Donor government', evidence: [], redactions: [] },
  { kind: 'transaction', id: 'T-0002', stage: 'receipt', occurred_on: '2030-01-20', recorded_at: '2030-01-20', parents: [{ id: 'T-0001', amount: 100000000 }], amount: 100000000, donor: 'Example Donor', tranche: '1', counterparty_category: 'Donor government', counterparty_name: null, evidence: [{ id: 'EV-1', type: 'Bank advice', issued_by: 'Bank', date: '2030-01-20', document_hash: fake('doc 1') }], redactions: [{ field: 'counterparty_name', code: 'SEC-02', review_date: '2030-07-01', commitment: core.commitment(salt, 'counterparty_name', withheldName) }] },
  { kind: 'event', id: 'T-0003', event: 'redaction_lifted', subject: 'T-0002', occurred_on: '2030-07-01', recorded_at: '2030-07-01', field: 'counterparty_name', value: withheldName, salt: salt },
  { kind: 'event', id: 'T-0004', event: 'content_withdrawn', subject: 'T-0001', occurred_on: '2030-07-02', recorded_at: '2030-07-02', reason: 'Published a private address in the note field by mistake.', replaced_by: null }
];
const sealed = core.sealEntries(contents.map(c => ({ content: c })));
const entries = sealed.map(e => ({ content: e.content, canonical: core.canonical(e.content), prev_hash: e.prev_hash, content_hash: e.content_hash, hash: e.hash }));
const withdrawnForm = { id: sealed[0].id, prev_hash: sealed[0].prev_hash, content_hash: sealed[0].content_hash, hash: sealed[0].hash, withdrawn: { by: 'T-0004', on: '2030-07-02' } };

/* ---- Merkle trees ---- */
const leaves = [1, 2, 3, 4, 5].map(i => fake('entry hash ' + i));
const merkle = [1, 2, 3, 5].map(n => {
  const hs = leaves.slice(0, n), levels = core.merkleLevels(hs);
  return { entry_hashes: hs, levels: levels, root: core.merkleRoot(hs) };
});
const lv5 = core.merkleLevels(leaves);
const proofs = [0, 2, 4].map(i => ({ leaf_count: 5, index: i, entry_hash: leaves[i], proof: core.merkleProof(lv5, i), root: core.merkleRoot(leaves) }));

/* ---- root message and signature ---- */
const key = await keyFromSeed(core.hexToBytes(RFC8032_SEED));
if (key.pub !== RFC8032_PUBLIC) throw new Error('The RFC 8032 seed did not give the RFC 8032 public key.');
const ledgerId = 'test-vector-ledger';
const manifest = { files: {}, config_rules: fake('config rules') };
core.MANIFEST_FILES.forEach(p => { manifest.files[p] = fake(p); });
const hashes = sealed.map(e => e.hash);
const root = { seq: 1, date: '2030-07-02', first_index: 0, entry_count: hashes.length, entries_root: core.merkleRoot(hashes), manifest: manifest, manifest_hash: core.manifestHash(manifest), prev_root_hash: core.GENESIS };
const message = core.rootMessage(ledgerId, root);
root.root_hash = core.rootHash(ledgerId, root);
const signature = await sign(key, message);
if ((await core.ed25519Verify(RFC8032_PUBLIC, signature, message)) !== 'valid') throw new Error('The signature made here does not verify.');

const out = {
  format: 'v2',
  about: 'Test vectors for ledger format v2. See SPEC.md. Produced by tools/make-test-vectors.mjs; checked by tools/test.mjs.',
  hash: { algorithm: 'SHA-256, lowercase hex, over the UTF-8 bytes of a string', cases: [{ input: '', sha256: core.sha256('') }, { input: 'abc', sha256: core.sha256('abc') }, { input: 'café', sha256: core.sha256('café') }] },
  canonical_json: { cases: canonCases, must_reject: canonRejects },
  entries: { genesis_prev_hash: core.GENESIS, rule: 'content_hash = SHA-256(canonical(content)); hash = SHA-256(prev_hash + content_hash), the two hex strings joined with nothing between', chain: entries, withdrawn_form_of_first_entry: withdrawnForm },
  commitment: { rule: 'SHA-256(salt + "|" + field + "|" + canonical(value)), salt as 64 lowercase hex characters', salt: salt, field: 'counterparty_name', value: withheldName, canonical_value: core.canonical(withheldName), preimage: salt + '|counterparty_name|' + core.canonical(withheldName), commitment: core.commitment(salt, 'counterparty_name', withheldName), reveal_event: contents[2], a_value_that_must_not_match: 'Example Haulage Limited' },
  merkle: { leaf_rule: 'SHA-256("ledger-leaf:v2|" + entry_hash)', node_rule: 'SHA-256("ledger-node:v2|" + left + "|" + right); an odd node at the end of a level moves up unchanged', empty_root: core.MERKLE_EMPTY, trees: merkle, proofs: proofs, proof_rule: 'start from the leaf hash; for each step, node(step.hash, acc) if step.left else node(acc, step.hash)' },
  root: { ledger_id: ledgerId, root: root, message: message, root_hash: root.root_hash, key: { note: 'RFC 8032 section 7.1 test key 1. The private half is public. Never trust it.', secret_seed_hex: RFC8032_SEED, public_key: RFC8032_PUBLIC, fingerprint: core.keyFingerprint(RFC8032_PUBLIC) }, signature: signature },
  key_validity: { rule: 'valid_from <= D and (no valid_to or D <= valid_to) and (no revoked_at or D < revoked_at)', key: { valid_from: '2030-01-01', valid_to: '2030-06-30', revoked_at: '2030-06-15' }, cases: [['2029-12-31', false], ['2030-01-01', true], ['2030-06-14', true], ['2030-06-15', false], ['2030-06-30', false], ['2030-07-01', false]] },
  checkpoint: core.makeCheckpoint(ledgerId, sealed, [root], true)
};
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log('Wrote ' + OUT);
