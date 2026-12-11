# EP-series FILE/SysEx hardware capture workflow

## Packed7 codec provenance

The codec in `js/ep133/packing.js` was written from the documented wire
layout and golden vectors. Each block starts with one flag byte for up to
seven data bytes. Flag bit zero corresponds to the first data byte. The
encoder assigns every flag byte even when the destination buffer is reused.
The decoder compacts into the input view and returns a subarray of that
same storage. The reference files supply protocol facts and byte examples.
No source implementation was imported from them or from U02.
[G02 protocol (MIT)](https://github.com/kmorrill/ep-series-sysex/blob/891a905c5faf8b5c7b0ae1bdfee260c21f7417eb/docs/sysex-protocol.md#packed7-payload-encoding) ·
[G03 vector (MIT)](https://github.com/icherniukh/ep133-krate/blob/40359e000484885e46b3402c0bf3eccb6e576825/tests/unit/test_protocol_packing.py)

The existing real-device FILE fixtures supply 120 frames across INIT/LIST,
PUT, DELETE and metadata. One captured metadata response sets an unused
flag bit for the last partial block. Decoding ignores that bit and
re-encoding clears it, as the previous codec did. The stored capture stays
intact. The tests replay existing evidence without contacting an EP.

## FILE write page sizing and admission

The independent sizing helper uses the established Packed7 byte budget
and the approved FILE reserves. For negotiated chunks of 512 and 1024
bytes, it preserves PUT payloads of 433 and 881 bytes and paged METADATA
SET payloads of 431 and 879 bytes. The recorded PUT trace shows 433-byte
data pages and an empty EOF page. The other sizes are regression
expectations. No implementation was imported from U02.
[G02 FILE protocol (MIT)](https://github.com/kmorrill/ep-series-sysex/blob/891a905c5faf8b5c7b0ae1bdfee260c21f7417eb/docs/file-protocol.md#writing-a-project-tar) ·
[ZAT-70 decision](https://linear.app/clouded/issue/ZAT-70#comment-afa6d4a1-e276-41df-bc73-e8a827709321)

The transport obtains the chunk size before opening a write stream. It
rejects empty transfers, zero-capacity pages and transfers requiring more
than 65,535 data pages. Page indices start at zero, and EOF consumes the
next index. At the limit EOF uses index 65,535. The existing single-packet
METADATA SET selection and encoding are unchanged.

The tests cover rejection before a mutating INIT, the page-count boundary,
and production replay of the captured PUT. They exercise the FILE stack
against fake responses. New physical acceptance remains pending.

This workflow is the only accepted path for closing ZAT-8 real-device coverage gaps. Synthetic fixtures remain useful regressions but never become hardware evidence by relabeling.

## Evidence baseline

The current public source is pinned to `icherniukh/ep133-krate@6f2a85b844387418a98f948cbd61431365c344ae` (MIT). Its raw capture corpus supports FILE INIT/LIST, PUT, DELETE and metadata GET/SET. The source's own `docs/protocol-evidence.md` marks complete official-app GET/Download wire evidence as pending. No direct pinned FILE MOVE capture or accepted raw failure trace closes the remaining classes.

Current real-device gaps:

- success: `get`, `move`
- failure: `timeout`, `late-response`, `firmware-debug`, `interrupted-session`

Do not infer missing classes from implementation code, prose, successful CLI behavior, synthetic timing, or one-sided request files.

## Before recording

1. Record device model and exact firmware before any operation.
2. Back up device content before mutation scenarios.
3. Use sacrificial sample/project slots for write/interruption experiments.
4. Close other EP tools so the capture has one controlling host.
5. Preserve the raw source capture outside the sanitized fixture.
6. Compute and retain SHA-256 of the exact raw source bytes.
7. Record capture tool/version, host OS and whether the recorder is transparent or intentionally alters timing/traffic.

A capture that intentionally injects, delays, drops or rewrites traffic must say so. Such intervention does not automatically disqualify the evidence, but the resulting class may only be called real-device when the device-side traffic and timing needed for the claim remain directly observable and auditable.

## Raw recording format

The preferred import source is bidirectional JSONL with one SysEx frame per record:

```json
{"ts": 123.456, "dir": "tx", "len": 17, "hex": "F0...F7"}
```

Raw binary captures supported by the importer are also acceptable. Never hand-copy frames into `real/`.

The existing external source used a USB/MIDI proxy and documents a command of the form:

```text
python midi_proxy.py --proxy captures/sniffer-<name>.jsonl
```

That command is a reference for provenance only. First-party SpeedUpperCut captures may use another recorder if direction, complete SysEx bytes and timing are preserved.

## Scenario boundaries

Retain enough traffic to prove the operation from start to terminal state. Do not trim away INIT, EOF/sentinel, ACK, reconnect/re-init or verification frames when they determine session meaning.

### Successful GET

Goal: close `get`.

- Start before FILE initialization for the download session.
- Download one known sample from the device.
- Keep GET init, every GET data page, terminal page/state and any reset/re-init performed by the controlling client.
- Record expected file/node id and total declared size.
- The class closes only with a complete start-to-finish device transaction. The public `evidence-download-state-bug.jsonl` excerpt is not sufficient because it starts after the missing GET transaction context.

### Native MOVE

Goal: close `move`.

- Prepare a known occupied source slot and known free destination.
- Record the UI/client action and all resulting FILE traffic.
- A capture closes native MOVE only if the raw traffic contains the FILE MOVE operation and a device response/verification that resolves source, parent and destination ids.
- If the client implements move as GET + PUT + DELETE, record it, but do not label it FILE MOVE evidence.

### Timeout

Goal: close `timeout`.

- Prefer a read-only FILE operation so no device mutation is possible.
- Record the request, the configured host timeout boundary and enough subsequent traffic to prove session continuity.
- If a proxy drops a device response after receiving it, retain both device-side and host-side timestamps. A host-only artificial drop is synthetic policy evidence, not proof that the device itself timed out.

### Late response

Goal: close `late-response`.

- Record the original request, timeout boundary and the actual matching device response arriving after that boundary.
- Preserve request id and relative timing exactly enough to reproduce stale-request classification.
- A previously captured response replayed later by test code remains synthetic and cannot close this class.

### Firmware debug

Goal: close `firmware-debug`.

- Capture the raw firmware/debug SysEx frame from the device while strict FILE work is active.
- Preserve the debug marker/framing and payload meaning.
- Log text or a hand-authored `F0 ... F7` frame is insufficient without the original raw device capture.

### Interrupted session

Goal: close `interrupted-session`.

- Use a backed-up sacrificial target.
- Start a mutation with an observable multi-frame stream such as PUT.
- Interrupt only after the mutation stream is known to have opened and before its terminal EOF/sentinel.
- Preserve the last successful TX/RX frame, the interruption event, reconnect behavior and any subsequent device/recovery verification.
- Record whether a device mutation may have occurred. Do not downgrade ambiguous state to safe.

## Import and review

Every accepted capture uses the same deterministic pipeline:

```text
raw source
  -> scripts/import-ep-file-capture.mjs
  -> source/provenance validation
  -> scenario window selection
  -> deterministic sanitization
  -> protected-wire invariant checks
  -> schema-v1 fixture
  -> focused parser/runtime test
  -> manifest entry
```

Required provenance for `real-device`:

- immutable source revision or first-party capture id;
- source path/id;
- source blob/content hash and raw SHA-256;
- license/permission status;
- capture method;
- device family/model;
- firmware, or explicit `null` when genuinely unknown.

Sanitization may remove serials and user labels only with length/semantics-preserving transforms. It must not alter command/subcommand, request correlation, status, capabilities, scenario-relevant node ids, page boundaries, Packed7 meaning, EOF/sentinel state, frame order or timing classification.

## Coverage gate

Run:

```bash
node scripts/check-ep-file-golden-coverage.mjs
```

The checker must exit nonzero while any required class lacks validated `real-device` evidence. Synthetic fixtures may appear in `manifest.json`, but they never satisfy the gate.

ZAT-8 remains In Progress until the checker reports no missing success or failure classes.
