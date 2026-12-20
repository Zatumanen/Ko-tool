# ZAT-70: model-specific fallback sample tabs

## Baseline and scope

Baseline is main `379f806c12c362eac258588ab10897a92a8ab2fd` (PR #226,
[CI](https://github.com/Zatumanen/Ko-tool/actions/runs/48869899181)).
The owner-authorized 20 December continuation separates the correctness
fix from the selection and provenance of the tab labels and intervals.
See the [existing provenance review](https://linear.app/clouded/issue/ZAT-70#comment-dbb4a8b7-1ab4-4bd1-9418-51cccdfcf4ce).
Owner-provided evidence summarizes 17 historical EP-133 replies
(11 on 2.5.1, six on 2.0.5) without tabs and a synthetic check of
button markup. This is bounded prior evidence, not fresh hardware acceptance.

## Contract

- Use the current model's profile as the single fallback authority.
- No field, an empty list, or no usable device tab means use that fallback.
  Usable device rows still take precedence, in order.
- Remove inactive color data; keep the existing visible fallback layouts.
- Cover the default missing-field Fake EP, empty and malformed tabs across
  the three models, and a separate device-advertised custom-tabs scenario.
- Exercise navigation, search, selection and transfer on Fake EP without
  changing firmware, session, FILE or mutation permissions.

## Limits

No new device commands, third-party code, or data from private captures are
included. No change of existing tab naming scheme or publication. Keeping the
existing labels is not a provenance finding or distribution clearance. Drafts
#110 and #139 remain separate and are not merged or rewritten. The site remains
on the existing published build until the owner separately approves a verified
replacement.
