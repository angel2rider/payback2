# Bundled music

`music.m4a` is the game's built-in soundtrack, extracted byte-identically from
the original APK. It is a proprietary game asset and is gitignored, like
`web/assets/`; only this README is tracked.

| Property | Value |
| --- | --- |
| Source | `extracted_apkm/base.apk`, entry `res/raw/music.m4a` |
| Size | 1,601,847 bytes |
| SHA-256 | `b5c8af7abfd74b98f78028e7dc71ed9d532db97b7106dc46ec290a631e650fb8` |
| Served at | `web/audio/music.m4a` (repo-root static server) |

Extract (idempotent, byte-identical verified with `shasum -a 256`):

```bash
mkdir -p web/audio
unzip -p extracted_apkm/base.apk res/raw/music.m4a > web/audio/music.m4a
```

The browser music bridge (`wasm_translator/music_bridge.mjs`) plays this file
looping at volume 1.0 when the engine requests track `-2`
(`ANDROID_startMusic(-2)`). Device-library tracks (`-1`, `>= 0`) are
Android-only and are reported as unsupported.
