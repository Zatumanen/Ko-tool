# Recovery device identity and legacy journals

Owner decision (2026-12-31): preserve unresolved historical journals; block
writes until a separate verified manual review. Do not silently migrate,
acknowledge or discard them.

## Confirmed software defect

The historical FNV-1a 32-bit device hash is not an authoritative physical
identity. A fresh synthetic page could select an old DELETE journal for a
different reported serial with the same hash (including empty or contradictory
serial fields), read the current Fake EP, mark the old journal ACKNOWLEDGED
and return READY. No real device, physical write, or full incident MIDI trace
was used. The existing hardware COPY incident is not explained by this test.

## Forward-only contract

- After verified MIDI identity/GREET, native WebCrypto SHA-256 binds a
  nonempty, unambiguous exact reported serial, canonical supported profile SKU
  and exact OS version, from a strictly decoded UTF-8 GREET. Malformed raw
  bytes cannot collapse into an issued replacement-character identity. An
  independent domain-separated unit digest detects
  the same reported serial with a different model/firmware. This is a digest
  of observed GREET fields, not hardware authentication or attestation.
- Raw serials remain in process memory for protocol/session checks. New local
  journals retain only a versioned digest pair, SKU and OS alongside historical
  provenance fields; a stored proof is never an issued live proof.
- New journal admission, Recovery reads/ACK, checkpoint restore, and native
  mutation dispatch require current matching identity, epoch, ownership/lease
  and existing recovery/firmware/capability safety gates. No new SysEx command
  or write authorization is introduced. Proof computation and queued sends
  recheck origin after async waits.
- Unresolved hash-only, malformed/unknown proof, unavailable current proof or
  same-unit model/OS mismatch is a failed-closed local scan; do not pretend
  the record belongs to the current device or allow a retry/ACK. Unresolved
  records remain stored, including contradictory recovery status fields. The
  UI keeps Projects → Recovery reachable for local inspection, without a
  misleading retry dialog or Verify/ACK suggestion for an unproven record.
  Automatic retention and explicit local deletion recheck unresolved status
  atomically. Legacy resolved journals remain local/readable; verified
  retention and separately approved ordinary TAR import/export are distinct.
- A valid proof for a different reported unit is not the current unit's
  unresolved record. On clean reconnect the original unit's journal remains
  intact. No proof and no unresolved journal permits ordinary nonmutating
  reads only, with visible write restriction.
- Missing/ambiguous GREET identity, invalid/unsupported firmware syntax,
  unavailable secure SHA-256, or an invalidated epoch/owner cannot be upgraded
  by guessing. There is no FNV fallback or auto-migration.

Primary API contracts: [W3C Web Cryptography API](https://www.w3.org/TR/2017/REC-WebCryptoAPI-20170126/),
[secure contexts](https://www.w3.org/TR/secure-contexts/).
Actual target Chrome/Mac, firmware identity stability, and all required HIL
acceptance remain pending; this does not implement a device-side CAS or a
cross-hard-close firmware-session attestation.

## Regression evidence

Use `tests/recovery-identity-proof.test.mjs`,
`tests/recovery-durable-identity.test.mjs`,
`tests/recovery-blocker-device-affinity.test.mjs`,
`tests/device-runtime-recovery-scan-failure.test.mjs`,
`tests/sample-recovery-origin-fence.test.mjs`,
`tests/project-recovery.test.mjs` and
`tests/e2e/sample-recovery.spec.mjs`. Native browser IndexedDB/Fake EP tests
exercise local persistence, explicit review, epoch/owner invalidation and
unresolved-retention guards. All examples and serials are synthetic. Do not
reuse these as physical-device evidence.

The exact integrated HEAD must pass the mandatory suites and independent
review before any merge; release gates, HIL, published Pages and owner
permissions are unchanged.
