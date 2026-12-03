# MarkDD Editor v2.5.1 Release Notes

**Release Date:** 2026-12-03  
**Platforms:** Windows x64 — Electron Unpacked (`Electron 39.8.10`) & Tauri NSIS Setup (`Tauri 2.11.3`)

---

## Highlights

MarkDD Editor v2.5.1 is a comprehensive **security, usability, preview, saving, and export** hardening release. It resolves preview failures on files opened from temporary / ZIP-extracted folders and long Windows paths (`> 260` characters), enforces session-token authentication across every Tauri backend route, fixes tab creation across Presentation/CV/Help/PPTX import flows, and hardens HTML/PDF/PPTX/Book/Mindmap exports across both Electron and Tauri.

---

## What's Fixed in v2.5.1

### 1. Preview Reliability & Temporary / ZIP / Long-Path File Support
- **Windows Extended-Length Paths (`> 260` chars)**: Added shared `src/common/path-utils.js` (`toFsPath()` applying `\\?\` / `\\?\UNC\` on paths `>= 248` chars) across Electron `main.js`, `preload.js`, Tauri `main-tauri.js`, and `src-tauri/src/lib.rs`, preventing `ENOENT` failures when opening `.md` files nested inside temporary ZIP extraction directories.
- **Temporary Folder Access (`%TEMP%` & `C:\Windows\Temp`)**: Updated `isSafeFilesystemPath()` across `main.js`, `preload.js`, and `main-tauri.js` to explicitly allow OS temp directories and app installation roots while continuing to block sensitive system and credential directories (`C:\Windows\System32`, `.ssh`, `.gnupg`, `.aws`).
- **Fixed Double Percent-Decoding**: Removed redundant `percentDecode()` on `URL.searchParams.get('path')` in `main-tauri.js` so paths containing `%20` or `%` characters no longer fail with `404`.
- **Fixed Image URL Encoding & Relative Resolution**:
  - Aliased `window.app = window.markddApp` in `index.html` and checked `(window.app || window.markddApp)` across `bridge.js`, `markdown-renderer.js`, and `presentation.js`.
  - Fixed `pathMock.resolve()` in `bridge.js` to collapse `.` and `..` segments properly, and encoded `#`, `?`, `%`, and spaces per path segment in `getImageUrl()`.
  - Updated `handleTabSwitch()` in `app.js` to set `editor.currentFile` before `editor.setValue()` so relative images resolve on the initial render.
- **Post-Library Preview Refresh & Error Recovery**:
  - Triggered `renderer.syncLibraries()` + `preview.refresh(true)` in `index.html` once background libraries (`Mermaid`, `MathJax`, `Highlight.js`, etc.) finish loading, ensuring startup-opened files always render completely.
  - Reset `preview.lastProcessedContent` on render error and forced refresh, and eliminated duplicate startup file opens in `main.js` `did-finish-load`.
  - Updated `checkStartupFile()` in `app.js` to prefer async `read-file` IPC (with long-path support) before falling back to `bridge.fs.readFileSync`.

### 2. Saving & Usability Improvements
- **Read-Only / ZIP Temp File Save Handling**: Detected `EPERM`/`EACCES`/`EROFS` read-only save errors in `main.js`, `main-tauri.js`, and `editor.js`; paused endless autosave retry loops with a clear warning, and automatically prompted **Save As** when saving a read-only temp file in `app.js`.
- **Fixed Tab Creation & Filenames with Spaces**:
  - Updated `TabManager.createTab()` to support both options objects and positional `(title, content)` arguments, and fixed all 4 callers in `app.js` (`openHelpDocument`, `newPresentation`, `importPPTX`, `newCV`) that previously opened empty tabs.
  - Fixed `app.js` `saveFile()` splitting filenames on spaces (`[/\\]` instead of `[\\\/ ]`), and suppressed false error toasts when Save/Save As dialogs are canceled.

### 3. Export Reliability Across All Modes (Document, Presentation, CV, Book, Mindmap)
- **Cross-Platform Offline Vendor Resolution**:
  - Added `/vendor/` static asset serving in `main-tauri.js` and `MarkDDBridge.getVendorUrl()` in `bridge.js` so Tauri preview windows and Puppeteer PDF exports resolve local CSS/JS/fonts instead of unreachable `tauri.localhost` URLs.
  - Added `src/renderer/vendor/**` to `package.json` `build.asarUnpack` and mapped Electron vendor URLs to `app.asar.unpacked` so Electron Puppeteer exports can read offline vendor assets cleanly.
- **Fixed Document HTML/PDF Export**:
  - Fixed corrupted MathJax `displayMath` config in `preview.js` (`[['$$', '$$'], ['\\[', '\\]']]` instead of single `$`).
  - Fixed `exportAsHTML()` and `exportAsPDF()` returning `null` cleanly when dialogs are canceled (instead of showing raw HTML in a toast or throwing an error), and fixed filename extension stripping for `.markdown`/`.mdown`/`.mkd`.
- **Temp Export Dir, Browser Cleanup & Feature Parity**:
  - Wrote temporary PDF export HTML files in `app.getPath('temp')` instead of next to the target output file (preventing path-length overflow and read-only folder errors), enabled `webSecurity: false` on hidden Electron `pdfWindow` instances, used `url.pathToFileURL()` in `main.js` and `book-engine.js`, added `findSystemBrowser()` + `BrowserWindow` fallback to `export-mindmap-pdf`, forwarded `renderedSlides` in Electron `export-presentation-pptx`, and wrapped all Tauri Puppeteer browsers in `try ... finally { await browser.close(); }`.

### 4. Security Hardening
- **Enforced Tauri Session Token Across All Routes**: Enforced `isAuthorizedRequest(req, parsedUrl)` returning `401 Unauthorized` on every route except `/health` (`/open-file-instance`, `/fs/*`, `/ipc/*`, `/vendor/*`, `/preview-events/*`, `/preview-version/*`), and updated `injectLiveReloadScript()` to use the active ephemeral port + `?token=...`.
- **Path Containment & Traversal Defense**: Enforced `isSafeUserPath()` across all read/write/export/image IPC channels in `main-tauri.js`, and added strict root-directory containment on `/vendor/` and `activeBookServe`.
- **XSS Hardening**: HTML-escaped error banners (`preview.js`) and exported document `<title>` tags.

---

## Verification
- **Automated Test Suite**: 12/12 test suites passing (`check_unwired_menus.js`, `book-engine-port-fallback.test.js`, `test_mermaid_callout_regression.js`, `test_tauri_runtime_parity.js`, `test_presentation.js`, `test_thesis_features.js`, `test_cv_features.js`, `test_math_rendering_audit.js`, `test_preview_performance_and_offline.js`, `test_security_hardening.js`, `test_asar_cwd_book_parity.js`, and `test_temp_longpath_security_export.js`).
- **Rust Check**: `cargo check` in `src-tauri/` compiles cleanly for `markdd-editor v2.5.1`.

---

For previous release notes (`v1.3.1` – `v2.5.0`), see [HISTORY.md](HISTORY.md).
