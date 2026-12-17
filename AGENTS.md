---
description: Workspace engineering, pure-JS layout boundary, LinkedIn DOM, and CDP 9222 verification rules for linkedin-translator.
---

# linkedin-translator Workspace Rules

## Architecture & Version Sync
- **Keep `src/offscreen/text-layout.js` DOM-free**: It is imported by both `src/offscreen/offscreen.js`, `src/background/service-worker.js`, and Vitest unit tests in Node (`npm test`). Never reference `window`, `document`, `Image`, or Canvas APIs inside `text-layout.js`.
- **Keep Offscreen OCR native**: Do not re-add second-pass `paddle.rec(warpDet(...))` over `esearch-ocr` `paddle.ocr()` outputs; keep ALL-CAPS MT normalization in `translateImageLocalOCR` (`service-worker.js`), leaving `mergeParagraphRegions` text faithful.
- **Triple Version Bump**: Every functional or tuning iteration ready for reload MUST bump `version` in `manifest.json`, `package.json`, and `APP_VERSION` in `src/shared/constants.js` together.

## LinkedIn DOM & Translation UX
- **Non-invasive Image Handling**: Never wrap LinkedIn feed `<img>` elements or mutate parent layout containers; use hover-tracked overlays via `src/content/linkedin.js`.
- **Auto Language Detection & Line Breaks**: Preserve HTML block/line-break structure (`<br>`, `<p>`, `<div>`) in extracted feed/chat text (`extractCleanText`), and never force clicks to translate foreign feed posts/messages when auto-translate is enabled.
- **Popup Compact Controls**: Enforce `30px` control height and zero CSS `gap` in `src/popup/popup.css` (guarded by `test/translator.test.mjs`).

## Verification Before Reporting
1. Run `node --check` on edited `.js` files and run incremental unit tests via `npm test`.
2. Auto-reload the unpacked extension (`ggkadnhjeijdkfmejlhkfgnkpeoajaeo`) via `npm run reload` against Chrome CDP `127.0.0.1:9222`.
3. Confirm the running Service Worker reports the new `chrome.runtime.getManifest().version`, trigger real image translation on a LinkedIn page via CDP, and inspect the resulting screenshot PNG before reporting completion.
