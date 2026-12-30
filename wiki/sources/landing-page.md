---
type: source
created: 2026-12-30
updated: 2026-12-30
sources: [public/index.html, public/cloudnest-usps.mp4, cloudnest-usps-video/index.html, cloudnest-usps-video/BRIEF.md]
tags: [landing-page, video, marketing, hyperframes]
---

# Marketing landing page & USP video embed

`public/index.html` is the static CloudNest marketing site. On 2026-12-30 an approved 28s HyperFrames USP promo was rendered and embedded immediately after the hero/capabilities strip, with all existing sections preserved ([public/index.html:750-798](../../public/index.html#L750-L798)).

- Source composition: `cloudnest-usps-video/` (1920x1080, 30fps, 28s, no music/captions, Kokoro `af_heart` voiceover `vo1.wav`–`vo4.wav`). Beat plan is recorded in `cloudnest-usps-video/BRIEF.md`; `npx hyperframes check` passed with 0 errors.
- Rendered asset: `public/cloudnest-usps.mp4` — verified `ffprobe`: H.264 1920x1080 30/1 fps + AAC 48kHz stereo, 28.000s, 13,629,558 bytes.
- Container styling: [public/index.html:291-308](../../public/index.html#L291-L308) uses only soft top/bottom gradient fades (12% / 14%, no `backdrop-filter`, no blurred glow, no side fades) so video content stays legible.
- Controls: muted autoplay (`loop playsinline`), sound on/off (`#promo-sound-toggle`), pause/play (`#promo-play-toggle`), `volumechange`/`play`/`pause` state sync in [public/index.html:1345-1400](../../public/index.html#L1345-L1400).
- **Asset path gotcha:** `<source src="cloudnest-usps.mp4">` must be relative. Root-relative `/cloudnest-usps.mp4` returns the SPA's `text/html` fallback under the workspace asset proxy (`127.0.0.1:3773/api/assets/<token>/index.html`), giving `NETWORK_NO_SOURCE` and silent non-playback; the relative path resolves to the real `video/mp4` under both the proxy and a static root server.

## Related
- [[ui-screens]]
- [[known-gaps]]
