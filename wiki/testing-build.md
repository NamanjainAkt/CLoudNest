# Testing & Build

> Sources: `__tests__/*.mjs`, `package.json`, `app.json`, `eas.json`, `metro.config.js`, `index.js`, `shims/`. Verified 2026-12-29.

## Tests — 64/64 pass (`npm run test` → `node --test __tests__/*.mjs`, ~265 ms)

| File | Subtests | Covers |
|---|---|---|
| `cacheManager.test.mjs` | 5 | formatBytes, 1 GB cache boundary, usage percentage bounds, LRU eviction ordering |
| `chunking.test.mjs` | 3 | 1 MB chunk counts, chunk boundary constraints |
| `countries.test.mjs` | 6 | India +91 default, ISO code lookups, 5-5 split format, international parsing |
| `crypto.test.mjs` | 6 | Legacy helper checks: formatting, byte payload handling, digest helper, random-byte fallback |
| `models.test.mjs` | 3 | DC4 Frankfurt, primary DCs validation |
| `mtproto.test.mjs` | 27 | DC endpoints, ping baselines, 512 KB parts, Saved Messages fallback, pipelining, speed smoothing, active speed sum, parallel upload slots (MAX_PARALLEL_UPLOADS = 4), channel matching, compound deduplication, 4 MB blocks / 8 x 512 KB part splitting, 32-chunk producer buffer, adaptive workers/concurrency, dynamic ETA, `MtprotoSenderPool` dispatch, dedup IDs, resume ranges |
| `storage.test.mjs` | 9 | Extension normalization, media/document/audio/archive category mapping, storage percentage calculations |
| `theme.test.mjs` | 5 | `#12131a`/`#F2F2F7` canvas, purple ban, radii/gutter |

64 tests total across 8 files. Other checks: `npm run lint` (`tsc --noEmit` — 0 errors), `npx expo-doctor` (21/21 passed).

## Build config

- `cloudnest@1.0.0`, `main:index.js`, Expo SDK 57 / React 19 / RN 0.86, `react-native-blob-util`, `expo-video`, `expo-media-library`, `expo-sharing`, `expo-router/sqlite/filesystem/secure-store/local-authentication`, GramJS `telegram@2.26`, `zustand`, `buffer/crypto-browserify` polyfills.
- `app.json`: `com.cloudnest.vault`, v1.0.0/vc1, portrait, media+biometric permissions, `#12131a` splash/status bar, `typedRoutes:true`.
- `eas.json`: `development`/`preview` APK-internal, `production` app-bundle auto-increment.
- `metro.config.js`: node-core → browser/shim mapping; `node-localstorage → shims/localStorage.js` (in-memory).
- APK artifacts (`android/app/build/outputs/apk/release/` & root):
  - `CloudNest-v1.0.0-arm64-release.apk`: **45.0 MB** (ARM64-v8a target, 56% size reduction via Gradle ABI splits).
  - `CloudNest-v1.0.0-release.apk`: **103.4 MB** (Universal multi-architecture bundle).
- High-Throughput MTProto Upload Engine: `react-native-blob-util` 4 MB binary reads, `MtprotoSenderPool` 4-sender socket pool, 32-chunk deep producer queue (~16 MB RAM buffer), and adaptive concurrency keep memory strictly bounded while maximizing network throughput.
