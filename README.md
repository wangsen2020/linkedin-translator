# LinkTrans – Bilingual & Image Translator for LinkedIn

Translate LinkedIn posts, comments, job descriptions, messages, and feed images directly inside LinkedIn — plus type in your native language and send fluent replies in English, Japanese, Korean, or Chinese.

## Features

- **In-Place Reading Translation**: Automatically detects non-native LinkedIn posts, repost cards, comments, and job descriptions and displays bilingual translations right below the original text while preserving paragraphs and bullet lists.
- **Native-Language Writing & Messaging**: Type posts, comments, or LinkedIn messages in your own language with live preview, `Alt+T` quick translate, and one-click replacement before sending.
- **Local Image Text Translation**: Hover any LinkedIn feed image to detect text locally with bundled PP-OCRv4 (with Tesseract fallback), clean the background, and view a side-by-side zoomable & fullscreen translated image.
- **Flexible Translation Engines**:
  - **Chrome Local AI**: Zero-cost on-device `LanguageDetector` + `Translator` API (Chrome 138+) with automatic Google Translate fallback.
  - **Local Ollama (Qwen)**: Private local LLM translation via `http://127.0.0.1:11434`.
  - **Google Translate & OpenAI-Compatible Endpoints**: Optional user-configured API support.
- **Icon + Tooltip Multi-Language UI**: Full extension localization in English (`en`), Simplified Chinese (`zh_CN`), Japanese (`ja`), and Korean (`ko`).

## Privacy

- No developer backend, telemetry, or account tracking.
- Preferences and translation cache stay locally in Chrome Storage (`chrome.storage.sync` / `chrome.storage.local`).
- Local image OCR and Chrome on-device / Ollama translations stay on your machine; remote requests only go to the translation engine you choose. See [PRIVACY.md](./PRIVACY.md) and [https://goodexts.com/privacy](https://goodexts.com/privacy).

> LinkTrans is an independent browser extension and is not affiliated with LinkedIn Corporation.

## Local Development & Packaging

```bash
npm install
npm test
npm run pack
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this repository root (`manifest.json`).
3. Run `npm run reload` when Chrome is started with `--remote-debugging-port=9222` to auto-reload during development.
