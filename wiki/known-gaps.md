# Known Gaps & Maintenance Backlog

> Consolidated from full 2026-09-25 ingestion; updated 2026-12-29. P0 = data-loss/security/correctness.

## P0

1. **Legacy storage metadata and copy mismatch (2026-12-29).** Uploads and downloads move file bytes as-is, but legacy storage columns (`is_encrypted`, `encryption_iv`), unused vault setup helpers (`keyDerivation.ts`), and user-facing protection labels remain in code and screenshots. Remove the dead fields/labels or align them with actual behavior before release.
2. **Biometric `authenticate()` returns `true` with no hardware** — fail-open; the gate is not hardware-bound.
3. **Hardcoded Telegram `apiId/apiHash` fallbacks** ship live credentials in the bundle.
4. **RNG `Math.random` last-tier fallback** can feed weak random values during app startup if `expo-crypto` is unready.
5. **Play Data safety premise mismatch.** The filed form assumes file contents are protected before transmission; code inspection verified files are sent to Telegram as-is — see `play-compliance.md` P0. Re-file and rewrite listing copy before review.

## P1

- N+1 folder stats; divergent category taxonomies; full-reload mutations.
- ~~Hardcoded '4.2 MB/s' seed speed~~ — **RESOLVED (2026-09-27)**: Seed speed initialized to `'0 MB/s'` and dynamically calculated via 500ms sampling window with exponential smoothing (`0.7 * prev + 0.3 * inst`).
- ~~File loss on reinstall~~ — **RESOLVED (2026-09-27)**: Auto-scans Telegram channels and Saved Messages on login, boot, and pull-to-refresh to restore SQLite VFS metadata.
- Zero lists set `removeClippedSubviews/maxToRenderPerBatch/windowSize`; only 2 components `memo`.
- Systematic <44pt touch targets (chips, icon buttons, checkboxes, modal buttons).
- Dead: `upload_queue`/`app_settings` tables, `TelemetryBadge`, `showEnclaveBadge`, breadcrumb null-branch, `sizeMB` fallback.
- Theme toggle not persisted; light-mode hardcoded-color leaks in sheets/preview.
- 2FA `SESSION_PASSWORD_NEEDED` unsupported; no `FLOOD_WAIT` engine outside streaming uploader; DC IPs hardcoded.

## Doc-maintenance backlog

- [x] 2026-12-29: scrubbed stale protection/crypto terminology and outdated test counts from root docs, `wiki/`, and Stitch blueprints; `wiki/crypto-security.md` deleted; tests verified 64/64.
- [ ] Adopt single source: keep `docs/WIKI.md`, turn root `WIKI.md` into a pointer (or vice versa). `docs/PLAN-cloudnest-mobile.md` mandates dual updates — drift risk.
- [ ] Fix stale wiki paths (§6 LRU cites only `dbClient.ts`; transport cites only `mtprotoClient.ts` — add `gramjsClient.ts/polyfill.ts/countries.ts`) and `docs/PLAN` stale dates.
- [ ] Keep store listing, privacy policy, and in-app copy aligned with actual unmodified Telegram storage behavior.
