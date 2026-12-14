#!/usr/bin/env node
/*
 * Standalone verifier for ledger format v2 (SPEC.md). No dependencies.
 *
 * What it checks, from nothing but the published files:
 *    1. Every file matches its JSON Schema (schema/*.schema.json).
 *    2. Hashed content is canonical: integers only, strings in Unicode NFC.
 *    3. Every content_hash and entry hash recomputes, and the chain links.
 *       A withdrawn entry keeps its place in the chain and is counted and listed.
 *    4. Entries are in the order they were recorded; dates that were coarsened are not given away.
 *    5. Parent link amounts add up to each entry's amount.
 *    6. Every withheld value that needs one has a commitment; every lifted redaction matches it.
 *    7. Every signed root recomputes, covers the entries recorded on its date and chains to the root before it.
 *    8. Every signature verifies with a key that was valid on the root's date.
 *    9. The witness policy holds: no root older than the window lacks its co-signatures.
 *   10. The other published files are the ones the latest signed root committed to.
 *
 * What it can only check with something from outside the published files:
 *   --pin-key <id>=<base64>   a public key you obtained elsewhere (repeatable)
 *   --trust <file>            a JSON key list you obtained elsewhere: { "keys": [...], "witness_policy": {...} }
 *   --since <checkpoint>      a checkpoint you saved earlier; fails if the log was rewritten or truncated since
 * Without keys from outside it still runs, and says plainly that the result
 * shows internal consistency only.
 *
 * Other options:
 *   --dir <site root>           default: the folder above tools/
 *   --write-checkpoint <file>   save a checkpoint of this log for a later --since
 *   --checkpoint-only           with --write-checkpoint: write it and stop, verifying nothing
 *   --now <YYYY-MM-DD|today>    clock for the witness window (default: as_of in data/meta.json)
 *   --no-schema  --quiet  --json  --help
 *
 * Exit code 0 if everything holds, 1 on any failure, 2 if the files cannot be read.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { SHA_SELFTEST, MANIFEST_FILES, makeCheckpoint } from '../assets/core.js';
import { verifyLedger } from './lib/verify-core.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const VALUE = ['dir', 'pin-key', 'trust', 'since', 'write-checkpoint', 'now'], FLAG = ['checkpoint-only', 'no-schema', 'quiet', 'json', 'help', 'h'];
const got = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i].replace(/^--/, '');
  if (args[i].slice(0, 2) !== '--' || (VALUE.indexOf(a) < 0 && FLAG.indexOf(a) < 0)) { console.error('Unknown option ' + args[i] + '. Try --help.'); process.exit(2); }
  if (VALUE.indexOf(a) >= 0) { if (i + 1 >= args.length) { console.error('--' + a + ' needs a value.'); process.exit(2); } (got[a] = got[a] || []).push(args[++i]); } else got[a] = true;
}
const one = k => got[k] ? got[k][got[k].length - 1] : null;
if (got.help || got.h) { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\n?/, '').replace(/^ \* ?/gm, '')); process.exit(0); }

const DIR = resolve(one('dir') || join(HERE, '..'));
const SCHEMA_DIR = join(HERE, '..', 'schema');
function die(msg) { console.error(msg); process.exit(2); }
function bytes(rel) { try { return readFileSync(join(DIR, rel)); } catch (err) { return null; } }
function json(rel, optional) {
  const b = bytes(rel);
  if (b == null) { if (optional) return undefined; die('Cannot read ' + join(DIR, rel) + '.'); }
  try { return JSON.parse(b.toString('utf8')); } catch (err) { die(rel + ' is not valid JSON: ' + err.message); }
}
function outside(file, what) { try { return JSON.parse(readFileSync(resolve(file), 'utf8')); } catch (err) { die('Cannot read ' + what + ' ' + file + ': ' + err.message); } }
if (!SHA_SELFTEST) die('SHA-256 self-test failed. This runtime cannot be used to verify.');

const config = json('config.json'), entries = json('data/entries.json'), roots = json('data/roots.json');
const ledgerId = config && config.ledger ? config.ledger.id : null;

if (got['checkpoint-only']) {
  if (!one('write-checkpoint')) die('--checkpoint-only needs --write-checkpoint <file>.');
  writeFileSync(resolve(one('write-checkpoint')), JSON.stringify(makeCheckpoint(ledgerId, entries, roots, true)) + '\n');
  console.log('Checkpoint written to ' + one('write-checkpoint') + ' (' + entries.length + ' entries, ' + roots.length + ' roots). NOTHING WAS VERIFIED.');
  process.exit(0);
}

const meta = json('data/meta.json');
const parsed = { plan: json('data/plan.json'), flags: json('data/flags.json'), attestations: json('data/attestations.json'), outcomes: json('data/outcomes.json') };
const files = {};
MANIFEST_FILES.forEach(p => { files[p] = bytes(p); });
let schemas = null;
if (!got['no-schema']) {
  schemas = {};
  ['config', 'meta', 'plan', 'entries', 'roots', 'attestations', 'flags', 'outcomes'].forEach(k => { const f = join(SCHEMA_DIR, k + '.schema.json'); if (existsSync(f)) schemas[k] = JSON.parse(readFileSync(f, 'utf8')); });
}
const pins = {};
(got['pin-key'] || []).forEach(s => { const i = s.indexOf('='); if (i < 1) die('--pin-key takes <key id>=<base64 public key>.'); pins[s.slice(0, i)] = s.slice(i + 1); });
const trust = one('trust') ? outside(one('trust'), 'trust file') : null;
if (trust && Object.keys(pins).length) die('Use either --trust or --pin-key, not both.');
if (trust && trust.ledger_id && trust.ledger_id !== ledgerId) die('The trust file is for ledger "' + trust.ledger_id + '", but config.json says "' + ledgerId + '".');
const since = one('since') ? outside(one('since'), 'checkpoint') : null;
let now = one('now');
if (now === 'today') now = new Date().toISOString().slice(0, 10);
if (now && !/^\d{4}-\d{2}-\d{2}$/.test(now)) die('--now takes a date in the form YYYY-MM-DD, or the word today.');

const res = await verifyLedger({ config, meta, entries, roots, files, parsed, schemas, readFile: bytes }, { trust, pins, since, now });
if (one('write-checkpoint')) {
  if (res.ok) writeFileSync(resolve(one('write-checkpoint')), JSON.stringify(res.checkpoint) + '\n');
  else res.notes.push('No checkpoint was written, because verification failed.');
}

if (got.json) { console.log(JSON.stringify({ ok: res.ok, problems: res.problems, warnings: res.warnings, notes: res.notes, stats: res.stats }, null, 2)); process.exit(res.ok ? 0 : 1); }
const s = res.stats, say = m => { if (!got.quiet) console.log(m); };
say('Ledger ' + ledgerId + ' (format v2), ' + DIR);
say('  Schemas          ' + (schemas ? s.schemas + ' files checked' : 'skipped (--no-schema)'));
say('  Entries          ' + s.entries + ' (' + s.transactions + ' transactions, ' + s.events + ' events, ' + s.withdrawn + ' withdrawn)');
say('  Hashes and chain ' + s.hashesOk + ' of ' + s.entries + ' recompute and link');
if (s.withdrawn) say('  Withdrawn        ' + s.withdrawnIds.join(', ') + ': content taken down; id, hashes and chain link still verify');
say('  Parent links     ' + s.linksOk + ' of ' + s.transactions + ' transactions have link amounts that add up');
say('  Recorded late    ' + s.lateRecorded + ' transactions recorded after the day they occurred (valid; shown as such on the site)');
say('  Redactions       ' + s.lifted + ' lifted, each checked against its commitment');
say('  Signed roots     ' + s.rootsOk + ' of ' + s.roots + ' recompute and chain');
say('  Signatures       ' + s.agencyOk + ' of ' + s.roots + ' agency, ' + s.witnessOk + ' witness, each from a key valid on the root\'s date');
say('  Witness policy   ' + s.policy.required + ' within ' + s.policy.within_days + ' days: ' + s.witnessPending + ' pending inside the window, ' + s.witnessOverdue + ' overdue');
say('  Manifest         ' + (s.manifestOk ? 'current files match the latest signed root' : 'MISMATCH'));
say('  Append-only      ' + (since ? ((res.count.checkpoint ? 'DOES NOT extend' : 'extends') + ' the checkpoint (' + since.entry_count + ' entries, ' + since.root_count + ' roots)') : 'not checked (no --since)'));
if (!got.quiet) { say('  Keys used:'); s.keys.forEach(k => say('    ' + String(k.id).padEnd(16) + String(k.role).padEnd(9) + k.fingerprint)); }
res.warnings.slice(0, 12).forEach(w => say('  warning: ' + w));
if (res.warnings.length > 12) say('  ... and ' + (res.warnings.length - 12) + ' more warnings');
if (one('write-checkpoint') && res.ok) say('  Checkpoint written to ' + one('write-checkpoint'));
console.log('');
res.notes.forEach(n => console.log('NOTE: ' + n));
if (res.ok) { console.log('\nOK: no check failed' + (s.keySource === 'config' ? ' (internal consistency only, see the first note).' : '.')); process.exit(0); }
const shown = {};
console.log('');
res.problems.forEach(p => { shown[p.kind] = (shown[p.kind] || 0) + 1; if (shown[p.kind] <= 6) console.log('  [' + p.kind + '] ' + p.message); });
Object.keys(shown).forEach(k => { if (shown[k] > 6) console.log('  [' + k + '] ... and ' + (shown[k] - 6) + ' more'); });
console.log('\nFAIL: ' + Object.keys(res.count).map(k => res.count[k] + ' ' + k).join(', ') + ' problem(s).');
process.exit(1);
