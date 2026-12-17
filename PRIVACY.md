# Privacy Policy — LinkTrans (for LinkedIn)

Last updated: December 17, 2026

LinkTrans is built with a local-first architecture. It is not affiliated with LinkedIn Corporation. We do not operate a developer analytics server, sell user data, or track your LinkedIn browsing activity.

## Data Handling

- **Local Processing**: Language detection, Chrome built-in `Translator` API, and local OCR image translation (PP-OCRv4 ONNX Runtime WASM / Tesseract) execute directly inside your browser.
- **Translation Requests**: Only the text snippet you explicitly translate (or enable auto-translation for on LinkedIn pages) is sent to the translation engine selected in your settings:
  - **Chrome Local AI** / **Ollama (`127.0.0.1:11434`)**: Stays on your device.
  - **Google Translate**: Sends only the text to be translated to `https://translate.googleapis.com`.
  - **OpenAI-Compatible API**: Uses the base URL, model, and API key you configure; requests go directly from your browser to that endpoint.
- **Local Storage**: Settings (`chrome.storage.sync`) and recent translation cache entries (`chrome.storage.local`) remain in your Chrome browser profile and can be cleared anytime from the extension popup.

## Contact & Policy URL

- Homepage: https://goodexts.com/linktrans
- Privacy Policy: https://goodexts.com/privacy
- Email: wangsen2021@gmail.com
