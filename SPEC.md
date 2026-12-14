# Ledger format v2

This document is normative. It defines the files a publisher produces and the
checks a verifier makes. The words MUST, MUST NOT, SHOULD and MAY are used as
in RFC 2119.

The reference implementation is `assets/core.js` (hashing, canonical form,
Merkle trees, root messages, key validity, checkpoints), used unchanged by the
website, by `tools/verify.mjs` and by the demo generator. Fixed inputs and the
outputs every implementation must reproduce are in `spec/test-vectors.json`.

Version string: `v2`. It appears in `config.json` (`ledger.format`), in
`data/meta.json` (`format`) and inside every domain-separation prefix below. A
change to anything in sections 2 to 8 requires a new version string.

## 1. Files

| File | Covered by | Contents |
| --- | --- | --- |
| `data/entries.json` | hash chain, Merkle roots | The log: a JSON list of entries, oldest first |
| `data/roots.json` | signatures | A JSON list of signed roots, oldest first |
| `data/meta.json` | manifest | Reporting date, entry count, head hash |
| `data/plan.json` | manifest | Plan baseline (current version) |
| `data/outcomes.json` | manifest | Outcome figures |
| `data/attestations.json` | manifest | Attestation register |
| `data/flags.json` | manifest | Public flag register |
| `config.json` | manifest (rule sections only) | Ledger id, currency, vocabularies, rules, keys, site settings |

JSON Schemas for each are in `schema/`. All files are UTF-8 without a byte
order mark.

## 2. Hashing and canonical JSON

`H(s)` is SHA-256 over the UTF-8 bytes of the string `s`, written as 64
lowercase hexadecimal characters. `+` is string concatenation.

`canonical(v)` turns a JSON value into a string:

1. Allowed values are: strings, `true`, `false`, `null`, arrays, objects, and
   integers `n` with `|n| <= 9007199254740991` (2^53 - 1). **Nothing else.** A
   number with a fractional part, or outside that range, is not canonical and
   MUST be rejected. Anything that is not a whole number (an exchange rate, a
   percentage) is carried as a string, for example `"0.9137"`.
2. Every string, including every object key, MUST be in Unicode Normalization
   Form C and MUST NOT contain an unpaired surrogate. A verifier MUST reject
   content that is not; it MUST NOT normalise it silently.
3. Integers are written in decimal with no leading zeros, no `+`, no exponent
   and no fraction. Negative zero is written `0`.
4. Strings are written as ECMAScript `JSON.stringify` writes them: `"` and `\`
   escaped with a backslash; U+0008, U+0009, U+000A, U+000C, U+000D as `\b`
   `\t` `\n` `\f` `\r`; other code points below U+0020 as `\u00xx` in lowercase
   hex; everything else, including all non-ASCII characters, as itself.
5. Arrays keep their order. Object members are sorted by key, comparing keys
   as sequences of UTF-16 code units. No whitespace anywhere.

A consequence of rule 1 is that parsing a file with an ordinary JSON parser and
re-serialising it cannot change a hash through float formatting, because there
are no floats.

## 3. Amounts and currency

Every amount is an integer number of **minor units** of the ledger's base
currency. `config.json` declares it:

```json
"currency": { "code": "XXX", "exponent": 2, "minor_unit": { "name": "cents", "symbol": "c" } }
```

`code` is an ISO 4217 code; `exponent` is the number of decimal places (0, 2
or 3 for real currencies). An amount `a` is `a / 10^exponent` units of `code`.
Field names carry no currency: `amount`, `transfer_value`.

A transaction that was made in another currency MAY carry
`original_currency` (ISO 4217), `original_amount` (integer minor units of that
currency) and `fx_rate` (a decimal string: units of `original_currency` per
one unit of the base currency).

Entry ids are opaque strings, unique within the log. Nothing may assume a
prefix or a numbering scheme.

## 4. Entries

An entry in `data/entries.json` is an envelope:

```json
{ "id": "...", "prev_hash": "...", "content_hash": "...", "hash": "...", "content": { ... } }
```

- `content_hash = H(canonical(content))`
- `hash = H(prev_hash + content_hash)`
- `prev_hash` is the `hash` of the entry before it, or 64 zeros for the first.
- `id` equals `content.id`.

The two-level hash exists so that content can be withdrawn (section 4.4)
without breaking the chain.

**Entries are immutable.** Nothing in an entry's content is ever edited. A
change in what is known about an entry is a later entry that refers to it.

`content.kind` is `"transaction"` or `"event"`.

### 4.1 Two dates

Every content object carries:

- `recorded_at`: the UTC date (`YYYY-MM-DD`) on which the entry was added to
  the log. The log MUST be in non-decreasing order of `recorded_at`.
- `occurred_on`: the date the thing happened: `YYYY-MM-DD`, or `YYYY-MM` when
  the exact day is withheld (section 6.2), or `null`. When it is a full date it
  MUST NOT be later than `recorded_at`.

A transaction whose `occurred_on` is earlier than its `recorded_at` was
recorded late. That is valid; consumers SHOULD show it. Time series are built
on `occurred_on`; daily roots (section 7) group entries by `recorded_at`.

`recorded_at` is a date, not a time, so that a signed root can be said to
cover "the entries recorded on its date" without a time zone argument.

### 4.2 Transactions

Required: `kind`, `id`, `stage`, `occurred_on`, `recorded_at`, `parents`,
`amount`. `stage` is one of `pledge`, `receipt`, `allocation`, `commitment`,
`disbursement`, `delivery`, `loss`, `verification`. Optional fields are listed
in `schema/entries.schema.json`.

There is **no stored status**. Status is derived (section 9).

`parents` is a list of links `{ "id": <earlier transaction>, "amount": <integer> }`.
Each link says how much of *this* entry's amount is drawn from that parent.

- A pledge has no parents.
- For any transaction with at least one parent, the link amounts MUST add up
  to exactly the entry's `amount`. Every unit of an entry therefore comes from
  exactly one parent link, and roll-ups that follow links apportion by link
  amount and never count money twice. A verifier MUST fail an entry whose link
  amounts do not add up.
- A parent MUST be an earlier entry in the log and MUST be a transaction.
- A correction is a transaction with `corrects` naming an earlier entry of the
  same stage and a signed `amount` (usually negative); its link amounts are
  signed the same way and still add up to its amount.
- The children of one parent at one stage linking more than the parent's
  amount ("overdraw") is reported as a warning, not a failure, because a
  correction recorded later can legitimately resolve it.

### 4.3 Events

An event records something that happened to an earlier entry. Required:
`kind`, `id`, `event`, `subject` (the id of an earlier entry), `occurred_on`,
`recorded_at`. Event types:

| `event` | Further fields | Meaning |
| --- | --- | --- |
| `evidence_added` | `evidence`: list of evidence records | Documents attached after the entry was recorded |
| `dispute_opened` | `reason`, optional `flag` (id in flags.json) | The subject is disputed from here on |
| `dispute_closed` | `dispute` (id of the `dispute_opened` event), `outcome`: `upheld`, `partly_upheld`, `not_upheld` or `withdrawn`; optional `correction` (id of a correcting transaction), `note` | Ends that dispute |
| `redaction_lifted` | `field`, `value`, `salt` | Publishes a value that was withheld (section 6) |
| `content_withdrawn` | `reason`, `replaced_by` (id or null) | The subject's content has been taken down (section 4.4) |

An upheld dispute changes no amount by itself. If money was wrongly recorded,
the publisher records a correcting transaction and MAY name it in
`dispute_closed.correction`.

### 4.4 Withdrawing content

Sometimes content must come down: it named a private person, or a court
ordered it. To withdraw the content of entry `X`:

1. Append an event `{ "event": "content_withdrawn", "subject": X, ... }` with
   id `W`.
2. Replace `X` in `data/entries.json` with
   `{ "id", "prev_hash", "content_hash", "hash", "withdrawn": { "by": W, "on": <date> } }`,
   keeping the four values exactly as they were.

The chain still verifies, because `hash` depends on `content_hash`, not on the
content. Anyone holding the original content can prove it is the original: it
hashes to `content_hash`. A verifier MUST count withdrawn entries and list
their ids, MUST fail a withdrawn entry whose `withdrawn.by` is not a
`content_withdrawn` event about it, and MUST fail a `content_withdrawn` event
whose subject still has content. Consumers MUST show the withdrawal and MUST
NOT count the entry's amount.

Withdraw leaf entries where possible. If other entries link to `X`, they
remain valid but their upstream trace stops at `X` (a verifier warns). To keep
the money in the totals, record a new transaction with the corrected content
and `replaces: X`, and name it in the event's `replaced_by`.

Withdrawal is the only change to an existing line of `data/entries.json` that
the format allows.

## 5. Evidence

An evidence record is `{ id, type, issued_by, date, document_hash, public_url?,
withheld_reason? }`. `document_hash` is the SHA-256 of the document's bytes.
Evidence is given in a transaction's `evidence` list or added later by an
`evidence_added` event.

## 6. Redaction

### 6.1 Commitments

When a field's value is withheld, the field is published as `null` (or
coarsened, section 6.2) and the entry's `redactions` list carries

```json
{ "field": "counterparty_name", "code": "SEC-02", "review_date": "2030-07-01", "commitment": "<hex>" }
```

with

```
commitment = H(salt + "|" + field + "|" + canonical(value))
```

`salt` is 32 bytes from a cryptographically secure random source, written as
64 lowercase hex characters, fresh for every commitment. `field` is the field
name. The salt stops anyone confirming a guess at the value; it is a secret
until the redaction is lifted and MUST be stored by the publisher for as long
as the redaction might be lifted.

To lift the redaction, append a `redaction_lifted` event with `subject`,
`field`, `value` and `salt`. A verifier MUST recompute the commitment and fail
if it does not equal one made for that field in the subject entry. A consumer
MUST NOT present a revealed value as the entry's value unless it matches.

A redaction rule in `config.json` has `committed: true` or `false`. Rules with
`committed: false` describe data the ledger never holds as a single value (the
names of individual recipients, for example); their redaction records carry
`"commitment": null` and cannot be lifted. This is a departure from "every
redaction record carries a commitment": a commitment to a value that does not
exist would be theatre.

### 6.2 Delayed publication of dates

A rule may delay the exact date of an event (for example a delivery in an
area where publishing the day would put people at risk). The interaction with
the two dates is:

- The entry is recorded with `occurred_on` coarsened to `YYYY-MM`, plus a
  commitment (field `occurred_on`) to the exact date.
- The entry MUST NOT be recorded until that month is over: `recorded_at`'s
  month MUST be later than `occurred_on`'s month. Otherwise `recorded_at`
  would give away the day that was withheld. A verifier MUST enforce this.
- When the delay has passed, a `redaction_lifted` event publishes the exact
  date and salt.
- An entry is never recorded before its parents, so entries downstream of a
  delayed entry are delayed with it.
- An entry that cannot yet be published at all is simply absent from the log.
  The log makes no claim to be complete as of its last date; it claims that
  what it holds has not changed.

## 7. Signed roots

`data/roots.json` is a list of root records. There is one root for each date
on which entries were recorded, covering exactly the entries with that
`recorded_at`. Dates are strictly increasing.

```json
{ "seq": 1, "date": "2030-01-06", "first_index": 0, "entry_count": 4,
  "entries_root": "<hex>", "manifest": { ... }, "manifest_hash": "<hex>",
  "prev_root_hash": "<hex>", "root_hash": "<hex>",
  "agency_signature": { "key_id": "...", "signature": "<base64>", "signed_at": "..." },
  "witness_signatures": [ { "key_id": "...", "signature": "<base64>", "signed_at": "..." } ] }
```

### 7.1 Merkle tree

For the covered entries' `hash` values `h1..hn`, in log order:

- leaf: `L(h) = H("ledger-leaf:v2|" + h)`
- node: `N(l, r) = H("ledger-node:v2|" + l + "|" + r)`
- Build levels bottom-up, pairing neighbours left to right. A node left
  without a partner at the end of a level is **promoted unchanged** to the
  next level. It is never paired with a copy of itself.
- `entries_root` is the single node at the top. For zero entries it is
  `H("ledger-empty:v2")`; a root with zero entries is not valid in a log.

The distinct prefixes mean a leaf can never be read as an inner node, and
promotion means two different lists of entries cannot share a root.

A proof for leaf `i` is a list of steps `{ "hash": <sibling>, "left": <bool> }`
from the bottom up; a level at which the node was promoted adds no step. To
check: start with `acc = L(h_i)`; for each step, `acc = N(step.hash, acc)` if
`left` else `N(acc, step.hash)`; the result must equal `entries_root`.

### 7.2 Manifest

```json
"manifest": {
  "files": { "data/meta.json": "<hex>", "data/plan.json": "<hex>", "data/outcomes.json": "<hex>",
             "data/attestations.json": "<hex>", "data/flags.json": "<hex>" },
  "config_rules": "<hex>" }
```

Each `files` value is the SHA-256 of that file's **bytes** as published on the
root's date. `config_rules` is `H(canonical(R))` where `R` is the object

```
{ ledger, currency, vocabularies, redaction_rules,
  overhead: { classification_rules, indirect_rate },
  flags: { categories, statuses, response_target_working_days },
  integrity, keys }
```

taken from `config.json`, with `null` for anything absent.
`manifest_hash = H(canonical(manifest))`.

A verifier MUST fail, naming the file, if any listed file's current bytes do
not hash to the value in the **latest** root's manifest, or if the current
rule sections do not hash to its `config_rules`. So a flag cannot be deleted,
the plan cannot be edited and a rule cannot be changed without a new signed
root, and the sequence of manifests is a signed record of when each file
changed.

Departures from the brief, both additions: `data/meta.json` is in the
manifest, because its reporting date decides what counts as late or overdue;
and `ledger` and `keys` are among the rule sections, so the key list and its
validity dates cannot be altered under an existing signature.

Because the manifest is over bytes, a tool that rewrites line endings or
re-indents a file changes its hash. Publish the bytes that were signed. The
repository's `.gitattributes` turns off line-ending conversion for JSON.

Earlier versions of the plan MAY be kept and listed in `plan.json`
(`revisions[].file`). A verifier MUST fail if such a file does not hash to the
`data/plan.json` entry of some root's manifest.

### 7.3 Root message, root hash, signatures

```
message = "ledger-root:v2" | ledger_id | seq | date | first_index | entry_count
          | entries_root | manifest_hash | prev_root_hash
```

joined with the single character `|`, integers in decimal. `ledger_id` is
`config.json` `ledger.id` and MUST NOT contain `|`. `seq` starts at 1 and
increases by 1. `prev_root_hash` is the `root_hash` of the root before, or 64
zeros. `root_hash = H(message)`.

A signature is Ed25519 (RFC 8032) over the UTF-8 bytes of `message`, base64
with padding. Because the message carries the ledger id, a sequence number and
the previous root's hash, a signed root cannot be replayed in another ledger,
moved to another position, or attached to a different history.

### 7.4 Keys

`config.json` `keys` is a list:

```json
{ "id": "agency-2030a", "role": "agency", "name": "...", "public_key": "<base64, 32 bytes>",
  "valid_from": "2030-01-01", "valid_to": null, "revoked_at": null }
```

`role` is `agency` (the publisher) or `witness`. A key is valid for a root
dated `D` if `valid_from <= D`, and `D <= valid_to` when `valid_to` is set, and
`D < revoked_at` when `revoked_at` is set. A signature counts only if it
verifies **and** the key was valid on the root's date **and** the key has the
role the signature claims. Rotate a key by setting `valid_to` on the old one
and adding a new one; never reuse an id.

A key's fingerprint is the SHA-256 of its 32 raw bytes, in hex.

Keys read from `config.json` come from the same place as the data. A verifier
that uses them MUST say prominently that its result shows internal consistency
only. Independent assurance needs keys obtained elsewhere (section 8.1).

### 7.5 Witness policy

`config.json` `integrity.witness_policy` is `{ "required": n, "within_days": d }`.
A root needs `n` valid signatures from distinct witness keys. Let `age` be the
number of days from the root's date to the verifier's clock. If the root has
fewer than `n` and `age > d`, it is **overdue** and a verifier MUST fail. If
`age <= d` it is **pending**, which is not a failure; consumers MUST show the
two differently.

The clock is the current date for a live ledger (`--now today`) and defaults
to `data/meta.json` `as_of`, which lets a frozen dataset be verified years
later. `as_of` MUST NOT be earlier than the latest root's date.

## 8. Trust outside the published files

### 8.1 Pinned keys

`tools/verify.mjs --trust <file>` takes a JSON file
`{ "ledger_id"?, "keys": [...], "witness_policy"? }` obtained from somewhere
other than the publisher's site. Only those keys count; a key in `config.json`
with the same id and different bytes is a failure. A `witness_policy` in the
trust file overrides the one in `config.json`, so the publisher cannot weaken
it.

`--pin-key <id>=<base64>` (repeatable) is the short form: the pinned key
replaces the configured key of that id, and for any role with at least one
pinned key, only pinned keys of that role count. Validity dates and roles are
still read from `config.json`, so `--trust` is stronger. A ledger whose agency
key was rotated needs every agency key pinned.

### 8.2 Checkpoints

A checkpoint is what someone remembers about a ledger at a point in time:

```json
{ "format": "ledger-checkpoint:v2", "ledger_id": "...", "entry_count": n, "head_hash": "<hex>",
  "root_count": m, "head_root_hash": "<hex>", "entries": [ [id, content_hash, hash], ... ] }
```

`entries` is optional; with it, a later comparison can name the first
position that changed.

A later state of the ledger **extends** the checkpoint if it has at least
`entry_count` entries and `root_count` roots; the entry at position
`entry_count` still has hash `head_hash`; root `root_count` still has
`head_root_hash`; and, where `entries` is present, every listed position
still has the same id, `content_hash` and `hash`. Withdrawing content keeps
all three, so it is allowed. Anything else is a rewrite or a truncation and a
verifier given `--since <checkpoint>` MUST fail.

Signatures do not protect against a publisher who rewrites history and signs
it again with its own keys. Checkpoints held by other people, and witnesses
who refuse to co-sign a root that does not extend the last one they signed,
are what do.

## 9. Derived status

Status is computed from the log (reference: `assets/model.js`). In order:

1. An entry that is the subject of a `dispute_opened` event with no matching
   `dispute_closed` event is **disputed**.
2. `pledge`, `receipt`, `allocation`, `commitment` are **pledged**,
   **received**, **allocated**, **committed**.
3. `loss` is **written off**. `verification` is **verified**.
4. A `delivery` is **verified** if the link amounts of the verification
   entries pointing at it add up to at least its amount (net of corrections),
   otherwise **claimed**. A partly verified delivery counts as verified for the
   covered amount only.
5. A `disbursement` on a line that delivers assistance is **in transit** while
   no delivery links to it; **disputed** if any such delivery is disputed;
   **verified** if all are verified; otherwise **claimed**. A disbursement on
   an overhead line is **verified** if verification links cover it, otherwise
   **claimed**.
6. A commitment with `payment_due` in the past and unpaid, or paid after it,
   is also marked late, with the number of days.

A withdrawn entry has no status and no amount.

## 10. What a verifier checks

`tools/verify.mjs` fails (exit code 1) on any of: a schema violation;
non-canonical hashed content; a content hash, entry hash or chain link that
does not recompute; entries out of `recorded_at` order, or a coarsened date
recorded too early; a reference to an entry that is not earlier in the log; an
unknown stage, event, budget line, modality or country; link amounts that do
not add up; a lifted redaction that does not match its commitment; a
malformed withdrawal; a root that does not recompute, does not cover the
entries recorded on its date, or does not chain; a signature that does not
verify or comes from a key not valid on the root's date; a root overdue under
the witness policy; a file that differs from the latest manifest; a pinned key
that differs from the published one; a checkpoint the log does not extend;
`meta.json` disagreeing with the log.

It reports, without failing: the number and ids of withdrawn entries;
late-recorded transactions; pending witness signatures; overdraw; links to
withdrawn entries.

## 11. What the format does not do

- It does not make an entry true. It makes changes to the record visible.
- It does not make the log complete. A publisher can decline to record
  something; nothing here can detect an entry that was never written.
- It does not stop a publisher with its keys from rewriting history. It makes
  that detectable by anyone who kept a checkpoint, and by witnesses.
- In-browser checks are served by the same host as the data and prove nothing
  against that host.
