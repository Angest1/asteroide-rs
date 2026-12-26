# Contributing Translations (i18n) to AsteroIDE

AsteroIDE supports live-switching languages across the Desktop Orchestrator, Live Agent Radar, PiP Mini-HUD, and Read-Only Mobile PWA — with automatic OS/browser detection (`auto`) and canonical English (`en.json`) fallback.

## 1. Create a New Locale File

1. Copy [`frontend/locales/en.json`](frontend/locales/en.json) to `<code >.json` (for example `fr.json`, `de.json`, or `pt-br.json` using lowercase BCP-47 codes).
2. Update the `_meta` header at the top of the file:

```json
{
  "_meta": {
    "code": "fr",
    "name": "French",
    "nativeName": "Français",
    "direction": "ltr"
  }
}
```

- Set `"direction": "rtl"` for right-to-left languages (e.g., Arabic, Hebrew).
- Preserve all `{placeholder}` variables verbatim (such as `{count}`, `{agent}`, `{shortcut}`, `{addr}`).
- Plural pairs use `_one` and `_other` suffixes (e.g., `eventsCount_one`, `eventsCount_other`).

## 2. Test Your Translation Locally (Without Recompiling)

You can test any new or partial JSON file live in AsteroIDE Desktop:

1. Open **Settings (gear icon)** → **Language** → **Open locales folder…**
   - Windows: `%LOCALAPPDATA%\AsteroIDE\locales\`
   - macOS: `~/Library/Application Support/AsteroIDE/locales/`
   - Linux: `$XDG_DATA_HOME/AsteroIDE/locales/` (or `~/.local/share/AsteroIDE/locales/`)
2. Drop your `<code>.json` file (max 256 KiB, valid UTF-8 JSON) into that folder.
3. Re-open the **Settings** menu — your language appears automatically with an `ext` badge and applies live across Orchestrator, Radar, PiP, and Mobile PWA.
4. Any untranslated or empty key automatically falls back to `en.json` so raw keys never appear.

## 3. Validate Keys & Placeholders Before Opening a PR

Run the automated parity and interpolation test suite:

```bash
node --test tests/i18n.test.mjs
```

And run the Rust locale loader tests:

```bash
cargo test -p asteroide-server locales
```
