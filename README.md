# Public Ledger

A static, white-label website that publishes what has happened to a pot of aid money: what was sought, pledged, received, allocated, contracted, paid, delivered and independently verified, entry by entry, with a tamper-evident log behind it.

It is a set of plain files. There is no backend, no build step and no dependency. An organisation adopts it by editing `config.json` and replacing the files in `data/`. No code changes are needed.

The repository ships with a demo configuration and a **synthetic** demo dataset. The demo plan figures echo a published 2021 famine appeal; every ledger entry, donor, supplier, witness and auditor in it is invented, and its signing keys are public (see "Demo keys"). **This project is not affiliated with, endorsed by or produced by WFP, the United Nations or any other organisation.**

The file format is specified in [SPEC.md](SPEC.md) (version v2), with test vectors in `spec/test-vectors.json`.

## What it does

- **Headline**: the funnel from appeal to verified delivery, with the gap at each step explained, and the split of every unit of currency received.
- **Money flow**: a Sankey diagram (donor, budget line, region or country, modality, status) with the same figures as a table.
- **Ledger**: every entry, transactions and events alike, filterable and sortable, exportable as CSV or JSON.
- **Entry page**: the record, the later events about it, what is withheld and under which rule, lifted redactions checked against their commitments, the trace up to the pledge and down to delivery, evidence hashes, and an in-browser integrity check.
- **Country pages**, **Overhead**, **Integrity and audit**, **Flags and disputes**, **Open data**.

## Honest limits

Read this before relying on it.

- **A tamper-evident log proves a record was not changed after it was published. It does not prove the record was true when it was written**, and it cannot show an entry that was never written. Truth depends on evidence, third-party monitoring and independent attestation. That is why the site keeps "claimed" and "verified" apart everywhere.
- **The checks that run in the browser are served by the same host as the data.** The page, its verification code, the public keys in `config.json` and the data all come from one place, so whoever controls that place can change them together. The in-browser checks catch accidents and partial tampering; they prove nothing against the host. **The real check is the standalone verifier, run on your own machine with pinned keys and an old checkpoint:**

  ```
  node tools/verify.mjs --trust keys-i-got-elsewhere.json --since checkpoint-i-saved-earlier.json
  ```

- A publisher that holds its signing keys can rewrite history and sign it again. Signatures do not stop that. What makes it detectable is other people holding checkpoints, and independent witnesses who refuse to co-sign a root that does not extend the last one they signed. This project gives you the format and the checks; it does not give you the witnesses.
- The integrity checks are only as strong as the custody of the signing keys and the independence of the witnesses. If one party holds every key, the signatures add little.
- The browser remembers a checkpoint in `localStorage` and warns if the ledger it is later served does not extend it. That helps a returning visitor; it is cleared with the browser's site data, and is no substitute for a checkpoint file you keep.
- The browser checks signatures with WebCrypto Ed25519. Where a browser lacks it, the site says "signature present, cannot be checked in this browser" and never shows such a signature as valid.
- Attribution of pooled money to donors is pro rata. A trace shows which receipts funded an allocation, not the path of a particular banknote.
- The bundled schema validator covers the subset of JSON Schema that the bundled schemas use. It is not a general validator.

## Quick start

Requires a current Node.js LTS (CI uses Node 24). Nothing to install.

```
node tools/serve.mjs           # serve the folder at http://localhost:4173/
node tools/verify.mjs          # verify the ledger in this folder
node tools/test.mjs            # test vectors and attack cases
node tools/generate-demo.mjs   # optional: regenerate the demo config and data
```

- The site must be served over HTTP. Opening `index.html` from disk shows a short message saying so.
- `node tools/serve.mjs 8080` uses another port. The server listens on 127.0.0.1 only and prints its process id.
- `generate-demo.mjs` is fully deterministic: running it twice gives byte-identical files, signatures included. **It overwrites `config.json` and `data/`.** Never run it on a real deployment.

### The verifier

```
node tools/verify.mjs [--dir <site root>]
    [--trust <file> | --pin-key <id>=<base64> ...]
    [--since <checkpoint>] [--write-checkpoint <file>] [--checkpoint-only]
    [--now <YYYY-MM-DD|today>] [--no-schema] [--quiet] [--json]
```

Exit code 0 if every check holds, 1 on any failure, 2 if a file cannot be read. What it checks is listed in SPEC.md section 10.

- **With no key options** it reads the public keys from `config.json` and prints, prominently, that the keys came from the same place as the data, so the result shows internal consistency only.
- **`--trust <file>`** takes a key list you obtained from somewhere other than the publisher's site: `{ "ledger_id": "...", "keys": [ ...same shape as config.json keys... ], "witness_policy": { "required": 1, "within_days": 3 } }`. Only those keys count. This is the recommended form.
- **`--pin-key <id>=<base64>`** pins single keys. For a role with a pinned key, only pinned keys of that role count, so a ledger whose agency key has been rotated needs each agency key pinned (the demo needs both `agency-2022a` and `agency-2022b`).
- **`--write-checkpoint <file>`** saves what the ledger looked like today. **`--since <file>`** fails if the ledger no longer extends that checkpoint: an entry rewritten, reordered or removed, or the log truncated. Content withdrawal passes. Save a checkpoint now and then, somewhere the publisher cannot reach.
- **`--now today`** uses today's date for the witness window. The default is `as_of` in `data/meta.json`, which is right for a frozen dataset like the demo. **A live ledger should verify with `--now today`**, otherwise a publisher who stops updating `as_of` never becomes overdue.

### Demo keys

The demo's four signing keys are derived from a fixed text seed printed in `tools/lib/demo-keys.mjs`. **Their private halves are therefore public. Anyone can sign with them. They prove nothing**, and are labelled "DEMO" wherever they appear. They exist so that the generator's output is reproducible and the tests can play the attacker. A real ledger never uses that file.

## Layout

```
index.html                 app shell only, with the Content-Security-Policy
assets/app.css             styles (colour tokens are CSS custom properties)
assets/boot.js             theme button and the file:// message (classic script)
assets/app.js              views and rendering
assets/model.js            validation, links between entries, derived status, roll-ups
assets/core.js             format v2: canonical JSON, hashes, Merkle, root messages, keys, checkpoints
SPEC.md                    the format, normative
spec/test-vectors.json     inputs and expected outputs for any implementation
config.json                everything about the organisation and the site
data/meta.json             reporting date, entry count, head hash
data/plan.json             the plan baseline, current version
data/history/              earlier versions of the plan
data/entries.json          the log
data/roots.json            signed roots
data/attestations.json     attestation register
data/flags.json            public flag register
data/outcomes.json         outcome figures by country
schema/*.schema.json       JSON Schema for each file above
tools/verify.mjs           command-line verifier (tools/lib/verify-core.mjs)
tools/test.mjs             tests: vectors, canonical form, attack cases
tools/lib/build.mjs        helpers for sealing entries and building signed roots
tools/generate-demo.mjs    demo data generator (tools/lib/demo-keys.mjs)
tools/make-test-vectors.mjs  writes spec/test-vectors.json
tools/serve.mjs            local static server
.github/workflows/verify.yml   tests, verification and an append-only check on every push
```

`assets/core.js` and `assets/model.js` are imported by the browser and by the tools, so the format and the roll-up arithmetic exist once.

## Format v2 in one page

SPEC.md is the authority. In short:

- **Entries are immutable.** An entry is an envelope `{ id, prev_hash, content_hash, hash, content }` with `content_hash = SHA-256(canonical(content))` and `hash = SHA-256(prev_hash + content_hash)`.
- **No stored status.** Status is derived from the log by published rules (SPEC.md section 9).
- **Events** are entries in the same chain that point at an earlier entry: `evidence_added`, `dispute_opened`, `dispute_closed` (with an outcome), `redaction_lifted`, `content_withdrawn`.
- **Two dates**: `occurred_on` (when it happened) and `recorded_at` (when it entered the log). The log is in `recorded_at` order. Late-recorded entries are valid and shown as such.
- **Parent links carry amounts**: `parents: [{ id, amount }]`. The link amounts of an entry add up to its amount, so roll-ups never count money twice.
- **Content can be withdrawn** without breaking the chain: the entry keeps its id and hashes and points at the `content_withdrawn` event.
- **Redactions are commitments**: `SHA-256(salt + "|" + field + "|" + canonical(value))` with a random 32-byte salt. Lifting one publishes the value and salt; the verifier and the site check them.
- **Canonical JSON has no floats.** Only strings (Unicode NFC), booleans, null, arrays, objects and safe integers. Amounts are integers in minor units of the currency declared in `config.json`; rates are strings.
- **Signed roots**: one per recording date. The signed message carries the ledger id, a sequence number, the date, the first entry index, the entry count, the Merkle root of the entries, a manifest hash and the previous root's hash.
- **The manifest** in each root holds the SHA-256 of `meta.json`, `plan.json`, `outcomes.json`, `attestations.json` and `flags.json` and a hash of the rule-bearing sections of `config.json`. Change any of them without a new signed root and verification fails, naming the file.
- **Merkle trees** use distinct leaf and node prefixes; an odd node is promoted, never duplicated.
- **Keys** have an id, a role (`agency` or `witness`), and `valid_from`, `valid_to`, `revoked_at`. A signature counts only from a key valid on the root's date.
- **Witness policy** `{ required, within_days }`: a root short of co-signatures is pending inside the window and a verification failure after it.
- **Checkpoints** let anyone prove later that the log only grew.

## Deploying on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repository, open Settings, then Pages. Under "Build and deployment" choose "Deploy from a branch", pick your branch and the `/ (root)` folder, and save.
3. The site appears at `https://<owner>.github.io/<repository>/`.

All URLs in the site are relative, so it works under a project subpath and under a custom domain without changes. `.nojekyll` tells Pages to serve the files as they are. Any static host works the same way: copy the folder.

**Keep the bytes.** The manifest in each signed root is over file bytes. `.gitattributes` turns off line-ending conversion for JSON files; do not run a formatter over `data/`, and if your host or pipeline rewrites files, verification will say so.

The workflow in `.github/workflows/verify.yml` runs on a pinned Node LTS and, on every push and pull request:

1. runs `node tools/test.mjs`;
2. runs `node tools/verify.mjs`;
3. takes a checkpoint of the ledger in the previous commit and checks that the pushed ledger extends it. A first commit, or a push that does not touch `data/`, passes. A push that rewrites or truncates the log fails. A changed ledger id is treated as a new ledger and passes with a warning.

That CI belongs to the publisher, so it protects the publisher from its own mistakes. It is not independent assurance.

## Adopting it for your organisation

### 1. Edit `config.json`

Nothing about an organisation, appeal, country, currency or amount is written in `index.html` or `assets/`. It all comes from here and from `data/`. `schema/config.schema.json` is the contract.

| Key | What it controls |
| --- | --- |
| `ledger.id`, `ledger.format` | A unique, permanent id for this ledger (no `\|` character) and the format version, `"v2"`. The id is inside every signed root |
| `site.name`, `site.slug`, `site.logo` | Name in the header and tab title, file name stem for exports, optional logo URL |
| `site.tagline` | Line under the name. Placeholders: `{sought}`, `{month}`, `{months}`, `{as_of}`, `{people}`, `{countries}`, `{appeal}` |
| `site.notice` | Banner across the top. Set to `null` to remove it |
| `site.footer` | Array of footer paragraphs |
| `site.data_note`, `site.synthetic_name_note` | Notes about the dataset. Set both to `null` for real data |
| `site.default_country` | Country the "Countries" tab opens on |
| `locale`, `number_locale` | Language tag for dates and the page; optional separate tag for number formatting |
| `currency.code`, `currency.exponent`, `currency.minor_unit` | ISO 4217 code and its number of decimal places. Every amount in the data is an integer in minor units (for exponent 2, hundredths). `minor_unit.name` and `symbol` word the "of every unit received" split |
| `theme.light`, `theme.dark` | Colour tokens that override the CSS custom properties in `assets/app.css` |
| `appeal.*` | Title, start, duration in months, summary |
| `labels.*` | Wording for the publisher, the people-in-need measure, the phase scale and the funnel steps |
| `vocabularies.budget_lines` | Keys, labels and `kind`: `transfer` (ends in a delivery to people) or `overhead` (ends at payment) |
| `vocabularies.regions`, `modalities`, `context_tags` | Keys and labels |
| `vocabularies.stages`, `vocabularies.events` | Labels for the fixed stage keys and event keys |
| `vocabularies.statuses` | Labels, icon, colour and pattern for the derived statuses |
| `redaction_rules` | The catalogue of redaction codes: `code`, `field`, `data`, `reason`, `review`, and `committed` (whether a commitment to the withheld value is published) |
| `overhead.*` | Intro text, optional commentary, optional `indirect_rate` (a decimal string such as `"0.065"`), and the published classification rules |
| `flags.*` | Flag vocabulary, response target, and how a new flag is raised |
| `integrity.witness_policy` | `{ "required": n, "within_days": d }` |
| `integrity.key_publication` | A list of `{ "label", "url" }`: the places, off this site, where key holders publish their fingerprints. Shown beside the keys |
| `integrity.mirrors_expected`, `integrity.note` | Optional |
| `keys` | The key list: `id`, `role`, `name`, `public_key` (raw 32-byte Ed25519 key, base64), `valid_from`, `valid_to`, `revoked_at` |
| `links.*`, `api.base_url`, `open_data.*` | Repository, licences, contact, optional API example, changelog |

The sections `ledger`, `currency`, `vocabularies`, `redaction_rules`, `overhead.classification_rules`, `overhead.indirect_rate`, `flags.categories`, `flags.statuses`, `flags.response_target_working_days`, `integrity` and `keys` are **rule-bearing**: their hash is in every signed root. Changing one requires a new signed root. Text, colours and links are not covered and can be edited freely.

### 2. Produce the data files

Each file has a schema in `schema/`. There is no importer here, because the mapping depends on your finance system. `tools/lib/build.mjs` has the building blocks and `tools/generate-demo.mjs` is a worked example. The job, each publishing day:

1. Map each new export row to a transaction: choose the `stage`, set `occurred_on`, set `recorded_at` to today (UTC), map account codes to `budget_line` using your published classification rules, and set `parents` with an amount on every link. The link amounts must add up to the entry's amount.
2. Apply your redaction rules **before hashing**: set the field to `null`, generate a fresh 32-byte random salt, add the redaction record with its commitment, and store the salt and the value in your own secure system.
3. Record anything that happened to earlier entries as events: new evidence, a dispute opened or closed, a redaction lifted, content withdrawn.
4. Seal the new entries onto the end of the log (`sealEntries` in `assets/core.js`). Never touch earlier lines.
5. Update `data/meta.json` (`as_of`, `entry_count`, `head_hash`) and any of the other files that changed.
6. Build the day's root (`buildManifest` and `buildRoot` in `tools/lib/build.mjs`): the Merkle root of today's entries, the manifest of the files as they now stand, the previous root's hash. Sign the root message with the agency key.
7. Send the root to each witness. A witness should check that it extends the last root they signed (their own checkpoint) before signing. Add their signatures to `witness_signatures` when they arrive; signatures are not part of any hash, so adding one changes nothing else.
8. Run `node tools/verify.mjs --now today`, then publish.

Statuses are not something you set. They are derived: see SPEC.md section 9.

### 3. Key custody

- Generate the agency key on hardware the agency controls (an HSM, a smart card or a cloud key service). The private key should never exist as a file, never be in this repository and never be in a CI secret. Only the signing step needs it.
- Each witness generates and holds its own key. A witness whose key the agency holds is not a witness.
- **Publish every key's fingerprint somewhere this site's host does not control**: the organisation's main website, a printed annual report, the witnesses' own sites, a transparency log. List those places in `integrity.key_publication`. The Integrity page shows each fingerprint and tells readers to compare.
- Rotate a key by setting `valid_to` on the old entry and adding a new entry with a new id. Never reuse an id and never delete an old key: old roots still need it.
- If a key is compromised, set `revoked_at` to the date from which it must not be trusted. Roots dated on or after that date signed by it then fail. Roots before it remain valid; if you cannot vouch for them, say so publicly, since no format can repair that.
- A key change is a change to a rule-bearing section, so it takes effect with the next signed root.

### 4. Salts are secrets

A commitment hides a value only while its salt is secret. Anyone with the salt can test guesses.

- Use a cryptographically secure random source. 32 bytes, fresh for every commitment. Never derive salts from a counter, a date or the entry id.
- Store each salt with the withheld value, under the same protection as the value itself, for as long as the redaction might ever be lifted. **If you lose the salt, you can never prove what was withheld.**
- The demo generates salts from a seeded generator so that its output is reproducible, and discards all but the few it lifts. That is a property of the demo and exactly what a real publisher must not do.

### 5. Lifting a redaction

1. Fetch the value and salt you stored when the entry was recorded.
2. Append an event: `{ "kind": "event", "event": "redaction_lifted", "subject": "<entry id>", "field": "<field>", "value": <the value>, "salt": "<64 hex>", "occurred_on": ..., "recorded_at": ... }`.
3. Do not edit the original entry. Its field stays `null`; the site shows the revealed value with "matches the commitment made on <date>".
4. Verify before publishing. If the value and salt do not reproduce the commitment, the verifier fails and the site shows a loud mismatch instead of the value.

Dates withheld under a delay rule work the same way: the entry is recorded with the month only, not before the month is over, and the exact date is lifted later (SPEC.md section 6.2).

### 6. Withdrawing content

When content must come down (it named a private person; a court ordered it):

1. Append a `content_withdrawn` event naming the entry and the reason.
2. In `data/entries.json`, replace that entry's line with `{ "id", "prev_hash", "content_hash", "hash", "withdrawn": { "by": "<event id>", "on": "<date>" } }`, keeping the four values unchanged.
3. If the money should stay in the totals, record a new transaction with the corrected content, `"replaces": "<withdrawn id>"`, the same parents, and name it in the event's `replaced_by`.
4. Sign the day's root as usual.

The chain still verifies; the verifier counts and lists withdrawn entries; the site shows the entry as withdrawn, with the reason, and no longer counts its amount. Prefer withdrawing entries nothing links to: links to a withdrawn entry stay valid but their upstream trace stops there. This is the only edit to an existing line that the format allows, and it does not remove the fact that the entry existed.

### 7. Revising the plan

The plan is a baseline, not part of the log, so it may change. To revise it:

1. Copy the current `data/plan.json` to `data/history/plan.v<N>.json`, byte for byte.
2. Edit `data/plan.json`: raise `version`, and add to `revisions` an item for the new version (`version`, `date`, `note`), setting `file` on the previous version's item to the history path.
3. Sign the day's root. Its manifest carries the new plan hash.

The Integrity page lists the dates on which each published file changed, read from the signed manifests, and the plan's revisions with links to the earlier files. The verifier checks that each history file is one that some root signed. Figures that compare with "the plan" use the current version; entries recorded under an earlier version are unaffected, because entries refer to budget lines and countries, not to plan rows.

### 8. Flags

`config.flags.submit.mode` decides what "Flag this entry" does:

- `"local"` (the demo): the flag is held in the page only. The site says it is not saved or sent.
- `"github-issues"`: set `repository` to `owner/name` and optional `labels`. The button opens a prefilled new-issue page.
- `"endpoint"`: set `url`. The site sends `POST` with JSON `{ entry_id, entry_hash, category, note, raised_at }`. The service must allow cross-origin requests from your site, **and you must add its origin to `connect-src` in the Content-Security-Policy in `index.html`**, or the browser will block the request.

In every mode the register on the site is `data/flags.json`, which is covered by the manifest. When a flag becomes a formal dispute, record a `dispute_opened` event in the log; the entry then shows as disputed until a `dispute_closed` event.

### 9. Remove the demo

- Choose your own `ledger.id`. Set `site.notice`, `site.data_note` and `site.synthetic_name_note` to `null` or to your own text.
- Replace `keys` with your real public keys and delete `tools/lib/demo-keys.mjs` and `tools/generate-demo.mjs`.
- Replace everything in `data/`, including `data/history/`.
- In `.github/workflows/verify.yml`, set `VERIFY_ARGS` to `--now today`.
- Run `node tools/test.mjs` (the vector tests still apply; the attack cases use the demo data and can be removed with it) and `node tools/verify.mjs --now today`.

## Security of the page

- `index.html` sets a Content-Security-Policy: `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'`. The app uses no inline script and no inline style. A logo on another host needs its origin added to `img-src`; a flag endpoint needs its origin in `connect-src`.
- Every string from `config.json` or `data/` is escaped before it reaches the page; URLs are limited to `http`, `https`, `mailto` and relative paths.
- A policy in a `<meta>` tag cannot set `frame-ancestors`. If you can set response headers on your host, send the same policy as a header and add `frame-ancestors 'none'`.

## Accessibility and privacy

- Keyboard navigable with visible focus, including the blocks of the money-flow diagram. Status is always an icon or pattern plus text, never colour alone. Light and dark themes follow the system setting, with a manual switch.
- Every chart has the same figures in a table.
- The site makes no network requests other than for its own files. No analytics, fonts or third-party scripts. It stores one item in `localStorage`: the checkpoint described above.

## Licences

- Code: Apache License 2.0. See `LICENSE`.
- Data: the demo configuration names CC BY 4.0. Both licence names and links shown on the site come from `config.json`; set them to whatever applies to your publication.
- The demo dataset is synthetic. This project is not affiliated with WFP or the United Nations.
