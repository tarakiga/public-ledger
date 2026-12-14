/*
 * Helpers for producing ledger files: keys, signatures, manifests and roots.
 * Used by the demo generator and the tests. A publisher's own pipeline can
 * use them too; in production the private key lives in a hardware token or a
 * key service and only the sign() step is replaced.
 * The hashing rules themselves are in assets/core.js.
 */
import { sha256, canonical, hexToBytes, bytesToB64, b64ToBytes, merkleRoot, manifestHash, configRulesHash, rootMessage, rootHash, GENESIS, MANIFEST_FILES } from '../../assets/core.js';

const subtle = globalThis.crypto.subtle, TE = new TextEncoder();
const PKCS8_ED25519 = hexToBytes('302e020100300506032b657004220420');

/* An Ed25519 keypair from a 32-byte seed (RFC 8032 secret key). */
export async function keyFromSeed(seed) {
  const der = new Uint8Array(48);
  der.set(PKCS8_ED25519); der.set(seed, 16);
  const priv = await subtle.importKey('pkcs8', der, { name: 'Ed25519' }, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', priv);
  return { priv, pub: bytesToB64(b64ToBytes(jwk.x)) };
}
export async function sign(key, message) { return bytesToB64(await subtle.sign({ name: 'Ed25519' }, key.priv, TE.encode(message))); }

/* fileBytes: { "data/plan.json": string or Uint8Array, ... } for every path in MANIFEST_FILES. */
export function buildManifest(fileBytes, config) {
  const files = {};
  MANIFEST_FILES.forEach(p => {
    if (fileBytes[p] === undefined) throw new Error('buildManifest: no bytes given for ' + p);
    files[p] = sha256(fileBytes[p]);
  });
  return { files, config_rules: configRulesHash(config) };
}

/*
 * One signed root. prev is the previous root record or null.
 * signers: { agency: { key_id, key, signed_at }, witnesses: [{ key_id, key, signed_at }] }
 */
export async function buildRoot(ledgerId, prev, date, firstIndex, entryHashes, manifest, signers, extra) {
  const r = {
    seq: prev ? prev.seq + 1 : 1, date, first_index: firstIndex, entry_count: entryHashes.length,
    entries_root: merkleRoot(entryHashes), manifest, manifest_hash: manifestHash(manifest),
    prev_root_hash: prev ? prev.root_hash : GENESIS
  };
  r.root_hash = rootHash(ledgerId, r);
  const msg = rootMessage(ledgerId, r);
  r.agency_signature = signers && signers.agency ? { key_id: signers.agency.key_id, signature: await sign(signers.agency.key, msg), signed_at: signers.agency.signed_at || date } : null;
  r.witness_signatures = [];
  for (const w of (signers && signers.witnesses) || []) r.witness_signatures.push({ key_id: w.key_id, signature: await sign(w.key, msg), signed_at: w.signed_at || date });
  return Object.assign(r, extra || {});
}

/* A random-looking 32-byte salt as hex, from a caller-supplied byte source. Real publishers use a CSPRNG. */
export function randomSaltHex() { return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32))).map(x => ('0' + x.toString(16)).slice(-2)).join(''); }

export const jsonLines = a => '[\n' + a.map(x => JSON.stringify(x)).join(',\n') + '\n]\n';
export const jsonPretty = o => JSON.stringify(o, null, 2) + '\n';
export { canonical };
