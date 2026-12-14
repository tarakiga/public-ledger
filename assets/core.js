/*
 * Integrity core, ledger format v2. The one implementation of the rules in
 * SPEC.md, shared by the browser app, the generator, the verifier and the
 * tests, so all of them agree byte for byte. No dependencies. Runs in any
 * ES-module environment (browsers, Node 20+).
 *
 * Summary (SPEC.md is normative):
 *   canonical(v)   JSON with sorted keys and no whitespace; only strings (NFC),
 *                  booleans, null, arrays, objects and safe integers
 *   content_hash   hex(SHA-256(canonical(content)))
 *   hash           hex(SHA-256(prev_hash + content_hash)); first prev_hash is 64 zeros
 *   commitment     hex(SHA-256(salt_hex + "|" + field + "|" + canonical(value)))
 *   merkle leaf    hex(SHA-256("ledger-leaf:v2|" + entry hash))
 *   merkle node    hex(SHA-256("ledger-node:v2|" + left + "|" + right)); an odd node is promoted
 *   root message   "ledger-root:v2|" ledger_id | seq | date | first_index | entry_count |
 *                  entries_root | manifest_hash | prev_root_hash
 *   root_hash      hex(SHA-256(root message))
 *   signature      Ed25519 over UTF-8(root message), base64; keys are raw 32 bytes, base64
 */

export const FORMAT = 'v2';
export const GENESIS = '0'.repeat(64);
export const ROOT_PREFIX = 'ledger-root:v2';
export const LEAF_PREFIX = 'ledger-leaf:v2|';
export const NODE_PREFIX = 'ledger-node:v2|';
export const CHECKPOINT_FORMAT = 'ledger-checkpoint:v2';
export const MAX_INT = 9007199254740991;
const HEX64 = /^[0-9a-f]{64}$/;

const TE = new TextEncoder();

/* ---------- SHA-256 in plain JavaScript (always available) ---------- */
const SK = [], SH = [];
(function () {
  let n = 2;
  while (SK.length < 64) {
    let prime = true;
    for (let i = 2; i * i <= n; i++) if (n % i === 0) { prime = false; break; }
    if (prime) {
      if (SH.length < 8) SH.push((Math.pow(n, 0.5) * 4294967296) | 0);
      SK.push((Math.pow(n, 1 / 3) * 4294967296) | 0);
    }
    n++;
  }
})();

/* msg is a string (hashed as UTF-8) or a Uint8Array (hashed as is). */
export function sha256(msg) {
  const bytes = typeof msg === 'string' ? TE.encode(msg) : msg, l = bytes.length, padLen = ((l + 72) >> 6) << 6, b = new Uint8Array(padLen);
  b.set(bytes); b[l] = 0x80;
  const dv = new DataView(b.buffer);
  dv.setUint32(padLen - 8, Math.floor(l * 8 / 4294967296)); dv.setUint32(padLen - 4, (l * 8) >>> 0);
  const h = SH.slice(), w = new Int32Array(64);
  for (let o = 0; o < padLen; o += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], c = w[i - 2];
      const s0 = (a >>> 7 | a << 25) ^ (a >>> 18 | a << 14) ^ (a >>> 3), s1 = (c >>> 17 | c << 15) ^ (c >>> 19 | c << 13) ^ (c >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let A = h[0], B = h[1], C = h[2], D = h[3], E = h[4], F = h[5], G = h[6], H = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = (E >>> 6 | E << 26) ^ (E >>> 11 | E << 21) ^ (E >>> 25 | E << 7), ch = (E & F) ^ (~E & G), t1 = (H + S1 + ch + SK[i] + w[i]) | 0;
      const S0 = (A >>> 2 | A << 30) ^ (A >>> 13 | A << 19) ^ (A >>> 22 | A << 10), mj = (A & B) ^ (A & C) ^ (B & C), t2 = (S0 + mj) | 0;
      H = G; G = F; F = E; E = (D + t1) | 0; D = C; C = B; B = A; A = (t1 + t2) | 0;
    }
    h[0] = (h[0] + A) | 0; h[1] = (h[1] + B) | 0; h[2] = (h[2] + C) | 0; h[3] = (h[3] + D) | 0;
    h[4] = (h[4] + E) | 0; h[5] = (h[5] + F) | 0; h[6] = (h[6] + G) | 0; h[7] = (h[7] + H) | 0;
  }
  return h.map(x => ('00000000' + (x >>> 0).toString(16)).slice(-8)).join('');
}

export const SHA_SELFTEST = sha256('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function subtle() {
  const c = globalThis.crypto;
  return c && c.subtle ? c.subtle : null;
}
export function hasSubtle() { return !!subtle(); }

export const bytesToHex = buf => Array.from(new Uint8Array(buf)).map(x => ('0' + x.toString(16)).slice(-2)).join('');
export function hexToBytes(s) {
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

/* Independent recompute: the platform's own SHA-256 when it has one, the plain-JS one otherwise. */
export async function sha256Async(msg) {
  const s = subtle();
  if (s && s.digest) {
    try { return { hex: bytesToHex(await s.digest('SHA-256', typeof msg === 'string' ? TE.encode(msg) : msg)), via: 'webcrypto' }; } catch (err) { /* fall through */ }
  }
  return { hex: sha256(msg), via: 'js' };
}

/* ---------- canonical JSON v2 ---------- */
function isWellFormed(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) { const d = s.charCodeAt(i + 1); if (!(d >= 0xdc00 && d <= 0xdfff)) return false; i++; }
    else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
function canonString(s, path) {
  if (!isWellFormed(s)) throw new Error('Not canonical at ' + path + ': the string contains an unpaired surrogate');
  if (s.normalize('NFC') !== s) throw new Error('Not canonical at ' + path + ': the string is not in Unicode NFC');
  return JSON.stringify(s);
}
export function canonical(v, path) {
  path = path || '$';
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'string') return canonString(v, path);
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error('Not canonical at ' + path + ': ' + v + ' is not an integer (decimals must be strings)');
    if (Math.abs(v) > MAX_INT) throw new Error('Not canonical at ' + path + ': ' + v + ' is outside the safe integer range');
    return Object.is(v, -0) ? '0' : String(v);
  }
  if (Array.isArray(v)) return '[' + v.map((x, i) => canonical(x, path + '[' + i + ']')).join(',') + ']';
  if (typeof v === 'object') {
    return '{' + Object.keys(v).sort().map(k => {
      if (v[k] === undefined) throw new Error('Not canonical at ' + path + '.' + k + ': undefined is not a JSON value');
      return canonString(k, path) + ':' + canonical(v[k], path + '.' + k);
    }).join(',') + '}';
  }
  throw new Error('Not canonical at ' + path + ': a value of type ' + typeof v + ' is not allowed');
}

/* ---------- entries ---------- */
export function contentHash(content) { return sha256(canonical(content)); }
export function entryHash(prevHash, cHash) { return sha256(prevHash + cHash); }

/* Fills in content_hash, prev_hash and hash on a list of {id, content} records, in order. */
export function sealEntries(list, prevHash) {
  let prev = prevHash || GENESIS;
  return list.map(x => {
    const ch = contentHash(x.content), o = { id: x.content.id, prev_hash: prev, content_hash: ch, hash: entryHash(prev, ch), content: x.content };
    prev = o.hash;
    return o;
  });
}

/* Checks one published entry record. Returns null if it is sound, else a short reason. */
export function checkEntry(rec, prevHash) {
  if (!rec || typeof rec !== 'object') return 'not an object';
  if (!HEX64.test(rec.prev_hash || '') || !HEX64.test(rec.content_hash || '') || !HEX64.test(rec.hash || '')) return 'prev_hash, content_hash and hash must each be 64 lowercase hex characters';
  if (rec.prev_hash !== prevHash) return 'prev_hash is not the hash of the entry before it';
  if (entryHash(rec.prev_hash, rec.content_hash) !== rec.hash) return 'hash is not SHA-256(prev_hash + content_hash)';
  if (rec.content !== undefined && rec.content !== null) {
    if (rec.withdrawn) return 'has both content and a withdrawal marker';
    let ch;
    try { ch = contentHash(rec.content); } catch (err) { return err.message; }
    if (ch !== rec.content_hash) return 'content does not produce the published content_hash';
    if (rec.content.id !== rec.id) return 'id differs from content.id';
  } else if (!rec.withdrawn || typeof rec.withdrawn.by !== 'string') return 'has neither content nor a withdrawal marker';
  return null;
}

/* ---------- commitments to withheld values ---------- */
export function commitment(saltHex, field, value) { return sha256(saltHex + '|' + field + '|' + canonical(value)); }

/* ---------- Merkle tree over the entry hashes under one root ---------- */
export const MERKLE_EMPTY = sha256('ledger-empty:v2');
export const merkleLeaf = h => sha256(LEAF_PREFIX + h);
export const merkleNode = (l, r) => sha256(NODE_PREFIX + l + '|' + r);
export function merkleLevels(entryHashes) {
  let lvl = entryHashes.map(merkleLeaf);
  const levels = [lvl];
  while (lvl.length > 1) {
    const nx = [];
    for (let i = 0; i < lvl.length; i += 2) nx.push(i + 1 < lvl.length ? merkleNode(lvl[i], lvl[i + 1]) : lvl[i]);
    lvl = nx; levels.push(lvl);
  }
  return levels;
}
export function merkleRoot(entryHashes) {
  if (!entryHashes.length) return MERKLE_EMPTY;
  const lv = merkleLevels(entryHashes);
  return lv[lv.length - 1][0];
}
/* Steps from a leaf to the root. A level where the node has no sibling adds no step. */
export function merkleProof(levels, index) {
  const p = [];
  let i = index;
  for (let l = 0; l < levels.length - 1; l++) {
    const s = i ^ 1;
    if (s < levels[l].length) p.push({ hash: levels[l][s], left: !!(i & 1) });
    i >>= 1;
  }
  return p;
}
export function foldProofSync(entryHashHex, proof) {
  let x = merkleLeaf(entryHashHex);
  for (const s of proof) x = s.left ? merkleNode(s.hash, x) : merkleNode(x, s.hash);
  return x;
}
export async function foldProof(entryHashHex, proof) {
  let x = (await sha256Async(LEAF_PREFIX + entryHashHex)).hex;
  for (const s of proof) x = (await sha256Async(NODE_PREFIX + (s.left ? s.hash + '|' + x : x + '|' + s.hash))).hex;
  return x;
}

/* ---------- manifest: the other published files, and the rules in config ---------- */
export const MANIFEST_FILES = ['data/meta.json', 'data/plan.json', 'data/outcomes.json', 'data/attestations.json', 'data/flags.json'];
/* The parts of config.json that change what the published figures mean. */
export function configRules(cfg) {
  cfg = cfg || {};
  const pick = (o, ks) => { const r = {}; ks.forEach(k => { r[k] = o && o[k] !== undefined ? o[k] : null; }); return r; };
  return {
    ledger: cfg.ledger === undefined ? null : cfg.ledger,
    currency: cfg.currency === undefined ? null : cfg.currency,
    vocabularies: cfg.vocabularies === undefined ? null : cfg.vocabularies,
    redaction_rules: cfg.redaction_rules === undefined ? null : cfg.redaction_rules,
    overhead: pick(cfg.overhead, ['classification_rules', 'indirect_rate']),
    flags: pick(cfg.flags, ['categories', 'statuses', 'response_target_working_days']),
    integrity: cfg.integrity === undefined ? null : cfg.integrity,
    keys: cfg.keys === undefined ? null : cfg.keys
  };
}
export function configRulesHash(cfg) { return sha256(canonical(configRules(cfg))); }
export function manifestHash(manifest) { return sha256(canonical(manifest)); }

/* ---------- roots ---------- */
export function rootMessage(ledgerId, r) {
  return [ROOT_PREFIX, ledgerId, r.seq, r.date, r.first_index, r.entry_count, r.entries_root, r.manifest_hash, r.prev_root_hash].join('|');
}
export function rootHash(ledgerId, r) { return sha256(rootMessage(ledgerId, r)); }

/* ---------- keys ---------- */
export function b64ToBytes(s) {
  const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export function bytesToB64(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s);
}
/* Fingerprint of a public key: SHA-256 of its 32 raw bytes, hex. */
export function keyFingerprint(pubB64) { try { return sha256(b64ToBytes(pubB64)); } catch (err) { return null; } }
/* A key may sign a root dated D if valid_from <= D, D <= valid_to (when set) and D < revoked_at (when set). */
export function keyValidOn(key, date) {
  if (!key || typeof date !== 'string') return false;
  if (key.valid_from && date < key.valid_from) return false;
  if (key.valid_to && date > key.valid_to) return false;
  if (key.revoked_at && date >= key.revoked_at) return false;
  return true;
}

const keyCache = new Map();
async function importPublicKey(pubB64) {
  if (keyCache.has(pubB64)) return keyCache.get(pubB64);
  const p = subtle().importKey('raw', b64ToBytes(pubB64), { name: 'Ed25519' }, false, ['verify']);
  keyCache.set(pubB64, p);
  return p;
}

let ed25519Probe = null;
/* True only if this runtime can actually verify Ed25519 with WebCrypto. */
export function ed25519Supported() {
  if (ed25519Probe) return ed25519Probe;
  ed25519Probe = (async () => {
    const s = subtle();
    if (!s || !s.importKey || !s.verify) return false;
    try {
      /* RFC 8032 section 7.1, test 1: empty message. */
      const k = await s.importKey('raw', b64ToBytes('11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo='), { name: 'Ed25519' }, false, ['verify']);
      return await s.verify({ name: 'Ed25519' }, k, b64ToBytes('5VZDAMNgrHKQhuLMgG6CioSHfx645dl02HPgZSJJAVVfuIIVkKM7rMYeOXAc+bRr0lv18FlbviRlUUFDjnoQCw=='), new Uint8Array(0)) === true;
    } catch (err) { return false; }
  })();
  return ed25519Probe;
}

/*
 * Returns one of:
 *   "valid"        the signature was checked and is good
 *   "invalid"      the signature was checked and is bad
 *   "malformed"    the key or signature could not be decoded
 *   "unsupported"  this runtime cannot check Ed25519; nothing is claimed
 */
export async function ed25519Verify(pubB64, sigB64, message) {
  if (!(await ed25519Supported())) return 'unsupported';
  let key, sig;
  try { sig = b64ToBytes(sigB64); key = await importPublicKey(pubB64); } catch (err) { return 'malformed'; }
  if (sig.length !== 64) return 'malformed';
  try { return (await subtle().verify({ name: 'Ed25519' }, key, sig, TE.encode(message))) ? 'valid' : 'invalid'; }
  catch (err) { return 'malformed'; }
}

/*
 * Checks one signature on a root against a key list. Adds the key-validity
 * rule to ed25519Verify. Returns "valid", "invalid", "malformed",
 * "unsupported", "nokey" (no key with that id and role) or "keydate" (the key
 * was not valid on the root's date).
 */
export async function checkRootSignature(keys, role, ledgerId, root, sig) {
  if (!sig || !sig.signature) return 'missing';
  const key = (keys || []).filter(k => k && k.id === sig.key_id && k.role === role)[0];
  if (!key || !key.public_key) return 'nokey';
  const v = await ed25519Verify(key.public_key, sig.signature, rootMessage(ledgerId, root));
  if (v !== 'valid') return v;
  return keyValidOn(key, root.date) ? 'valid' : 'keydate';
}

/* ---------- checkpoints: proof that a log only grew ---------- */
/* full adds one [id, content_hash, hash] triple per entry, which lets a later check name the first position that changed. */
export function makeCheckpoint(ledgerId, entries, roots, full) {
  const cp = {
    format: CHECKPOINT_FORMAT, ledger_id: ledgerId,
    entry_count: entries.length, head_hash: entries.length ? entries[entries.length - 1].hash : GENESIS,
    root_count: roots.length, head_root_hash: roots.length ? roots[roots.length - 1].root_hash : GENESIS
  };
  if (full) cp.entries = entries.map(e => [e.id, e.content_hash, e.hash]);
  return cp;
}
/*
 * Does the current log extend the checkpoint? Withdrawing content leaves id,
 * content_hash and hash in place, so it passes; anything else that touches an
 * entry the checkpoint covers does not. Returns a list of problems (empty = it extends).
 * The caller must separately check that the current log's hashes recompute.
 */
export function compareCheckpoint(cp, ledgerId, entries, roots) {
  const out = [];
  if (!cp || cp.format !== CHECKPOINT_FORMAT) return ['the checkpoint is not in the ' + CHECKPOINT_FORMAT + ' format'];
  if (cp.ledger_id !== ledgerId) return ['the checkpoint is for ledger "' + cp.ledger_id + '", not "' + ledgerId + '"'];
  if (entries.length < cp.entry_count) out.push('truncated: the checkpoint covers ' + cp.entry_count + ' entries, the log now has ' + entries.length);
  if (Array.isArray(cp.entries)) {
    const n = Math.min(cp.entries.length, entries.length);
    for (let i = 0; i < n; i++) {
      const a = cp.entries[i], b = entries[i];
      if (a[0] !== b.id || a[1] !== b.content_hash || a[2] !== b.hash) { out.push('rewritten: entry ' + (i + 1) + ' was ' + a[0] + ' (hash ' + String(a[2]).slice(0, 16) + '...) and is now ' + b.id + ' (hash ' + String(b.hash).slice(0, 16) + '...)'); break; }
    }
  }
  if (cp.entry_count > 0 && entries.length >= cp.entry_count && entries[cp.entry_count - 1].hash !== cp.head_hash) out.push('rewritten: the hash of entry ' + cp.entry_count + ' is no longer the one the checkpoint recorded');
  if (roots.length < cp.root_count) out.push('truncated: the checkpoint covers ' + cp.root_count + ' signed roots, there are now ' + roots.length);
  else if (cp.root_count > 0 && roots[cp.root_count - 1].root_hash !== cp.head_root_hash) out.push('rewritten: signed root ' + cp.root_count + ' is no longer the one the checkpoint recorded');
  return out;
}
