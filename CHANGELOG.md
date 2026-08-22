# Changelog

All notable changes to `@telekesher/voice` are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Because this library wraps a platform that is itself moving quickly, entries
note which changes were forced by the platform. Those are the ones worth reading
twice: a platform-driven change can be breaking for you even when it is only a
patch here.

## [Unreleased]

Nothing released yet. The package is `"private": true` and every version below
0.1.0 is internal.

### Added

- Layer 1 coverage of all 50 documented endpoints, minus `/health` and `/livez`
  which are infrastructure probes rather than API surface.
- Layer 2 handles: `voice.call(uuid)` and `voice.room(roomId)`, which turn the
  accept-then-await-a-webhook dance into a single awaited call.
- Full Standard Webhooks verification: Ed25519, key rotation, mandatory `aud`
  check, replay window, deduplication, and the `425 Too Early` lease protocol.
- Adapters for Express, Fastify and Redis, each behind an optional peer.
- `AudioSource`, with `UrlAudioSource` in core and `EdgeTtsAudioSource` under
  `@telekesher/voice/tts`.
- A contract fingerprint plus `npm run check:contract`, so a platform change is
  caught by CI rather than by a caller.
- Documentation: twelve prose pages in English and Hebrew, a TSDoc-generated API
  reference, and a bilingual VitePress site with full right-to-left support,
  built on every push and kept as a CI artifact. It is not published while the
  repository is private, because a GitHub Pages site is publicly readable even
  when its repository is not.
- Coverage measurement with a floor enforced in CI.

### Fixed

- `expressWebhooks` answered twice on a handler exception. `next?.(cause) ??
  res.status(500).json(...)` always evaluated its right-hand side, because
  `next(cause)` returns `undefined`, so the request was both delegated to
  express's error pipeline and answered directly.
- `Call.waitForEnd` took a bare number while every other method on `Call` takes
  an options object, so the shape you had just used elsewhere became `NaN` and
  the wait expired immediately. It now takes an options object, and
  `EventRouter.waitFor` rejects a non-finite timeout instead of behaving oddly.
- `VoiceErrorContext`, `PlayFilesLooping` and `Listener` appeared in public
  signatures without being exported, so a caller could be handed a value whose
  type they could not name.

- Session correlation tolerates a missing node prefix. The platform strips it
  from `session_uuid` on its own error path, so strict matching dropped exactly
  the events that report a failure. See the pitfalls page.

### Platform-driven

- **2026-08-19** Correlation moved from `operation_uuid` in the body or query to
  the `Operation-Id` request header. Every command was migrated.
- **2026-08-19** Media assets are gone: playback takes direct WAV URLs, which the
  gateway fetches at the moment it plays them.
- **2026-08-19** Relay `pcm_s16le` narrowed to 8000, 16000 and 24000 Hz.
- **2026-08-21** Relay URLs accept `ws://host:80/path` alongside
  `wss://host:443/path`, and webhook delivery accepts `http://`. Plaintext no
  longer needs an operator opt-in. The canonical form now also requires a
  non-empty path, which the local URL check enforces.
- **2026-08-21** *Breaking:* a `502` on playback or DTMF prompt admission now
  carries `code: playback_source_error` with a `detail` block, instead of the
  generic `unavailable`. `VoicePlaybackSourceError` exposes `sourceIndex`,
  `reason` and a `retryable` that follows the platform's verdict rather than the
  status code. It subclasses `VoiceUnavailableError`, so existing handling keeps
  catching it.
- **2026-08-20** `websocket_relay.failed` gained a stable `reason` enum
  (`session_codec_unsupported`, `destination_unreachable`, `tls_failed`,
  `handshake_rejected`, `relay_precondition_failed`). Typed as optional: the
  published webhook page still documents the older shape.
- **2026-08-20** Finite PCM WAV playback starts without reading the whole file
  first, so `playback.started` can arrive sooner on large or slow sources.
- **2026-08-20** `mulaw` is typed but not usable. The changelog and the Formats
  page announced it; the gateway rejects it during body validation. Still true
  on 2026-08-21, and the Formats page now labels it "coming soon". Kept in the
  union so that enabling it later is not a breaking change.

[Unreleased]: https://github.com/abaye123/telekesher-voice/commits/main
