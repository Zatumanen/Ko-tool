# Pages artifact: historical raster regression (ZAT-70)

`npm run verify:pages` checks literal base64 image data URLs in the built
HTML, CSS and JavaScript. It hashes decoded bytes and rejects two exact
historical WinPlay3 raster digests. It reports the containing artifact path,
not the payload. Standalone raster files are already disallowed by the dist
file allowlist. Other inline images are not rejected by this check.

| Historical Git path | Decoded SHA-256 |
| --- | --- |
| `10ef44d28c4219b9b481972cf317296e46819c2b:js/player.js` (GIF, 3502 bytes) | `9ed289279fcb34795da8364670083d4a5ce01b72cd500c86c33d373c45adf0a1` |
| `19a29d8b4c0202930318319479e84ec9516c2236:css/base.css` (PNG, 2703 bytes) | `7676bf72ec559898c4bdbfab25db6c74167ea1a38dc408877495eb4f4409f366` |

The regression uses an unrelated 1-pixel fixture and adds its digest to the
blocklist for that invocation. It does not ship either historical image.
The check is not image recognition, a JavaScript/CSS evaluator or a
distribution-rights attestation. It does not detect changed pixels, re-encoded
images, split or dynamically constructed data URLs, non-base64 encodings,
external images, or copies in Git history. Keep provenance review and the
separate distribution and publication gates in force.
