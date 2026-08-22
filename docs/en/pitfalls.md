# Pitfalls

Every entry here cost real debugging time. Most are places where the platform
behaves reasonably but not obviously, and where the failure mode is silence or a
misleading error rather than a clear rejection.

---

## The 202 does not mean it worked

`202 Accepted` confirms admission and nothing else. The outcome arrives later as
a webhook. A command can be accepted and then fail, and if you are not listening
you will never know.

```ts
// Accepted, and possibly never heard by the caller
await voice.playback.play(uuid, { type: 'files', urls: [file] })

// Accepted, played, and confirmed finished
await voice.call(uuid).play([file])
```

---

## Register the listener before you send

The platform can emit the terminal event before your process has finished
reading the HTTP response to the command. Code that sends first and listens
afterwards works in testing and drops events under load.

`runCommand()` exists for exactly this: it registers the wait, then dispatches.
If you build your own correlation, keep that order.

---

## The correlation id lives in a header

Since 2026-08-19 it goes in the `Operation-Id` request header. Sending
`operation_uuid` in the body now fails with `400 Invalid request body`, and the
message does not say which field is at fault.

Responses and webhooks still *report* it as `operation_uuid`. Only the request
side changed.

Several commands now take **no body at all**: `answer`, playback
pause/resume/restart/stop, recording stop/mask/unmask, room mute/unmute, the
relay controls, session delete and the DTMF cancels.

---

## Seeking is relative, and zero is a trap

`seek_ms` moves from the current position. It is not an absolute offset. Zero is
documented as causing an unintended one-second forward jump.

The library exposes `seekForward()` and `seekBack()` only, and rejects zero.
There is deliberately no `seek()`.

---

## A new playback replaces the old one

You never need to stop before playing something else, and doing so adds a race.
This matters for the collect retry loop: a "sorry, try again" played as a
separate playback is replaced the instant the next collect starts, so the caller
hears nothing.

`gather()` prepends the retry message to the next round's prompt instead.

---

## Digit collection never retries itself

The gateway runs exactly one prompt-and-collect cycle and reports a `status`.
Retrying is the client's job, and so is any message that follows the result.
There is no "message after" in the API.

```ts
const result = await call.gather({
  promptFiles: [menu],
  retries: 2,
  onInvalid: [wrongPin],     // becomes part of the next prompt
  onNoInput: [nothingHeard],
  onSuccess: [thanks],       // played once, after a good result
})
```

---

## Only WAV, fetched from your URL

Finite playback takes direct HTTP/HTTPS URLs to WAV files. MP3 is listed as
planned. There is no upload step and no media library.

The gateway fetches and validates each URL **before** admitting the command, so
an unreachable file fails synchronously with an HTTP error and emits no webhook
at all. If you are serving those files yourself, they must be publicly reachable
for as long as the call runs.

There is also no text-to-speech in the platform. Generate the audio yourself and
serve it.

---

## A bad audio URL is not a platform outage

Since 2026-08-21 a source the gateway cannot admit returns `502` with
`code: playback_source_error` and a `detail` block. It used to return the
generic `code: unavailable`, which made a permanently broken URL look like a
transient platform problem and invited a retry loop that could never succeed.

```ts
catch (error) {
  if (error instanceof VoicePlaybackSourceError) {
    error.sourceIndex   // which entry of the list you sent
    error.reason        // not_found, access_denied, timeout, unsupported, ...
    error.retryable     // believe this over the 502
  }
}
```

`sourceIndex` is the useful part: with a five-file playlist it names the one at
fault. Branch on `retryable` rather than on the status, because a 502 is
normally retryable and most of these are not.

The platform never echoes the URL, its credentials, or the upstream body, so
`detail` is as specific as the failure gets.

---

## Live streams are not probed, and are rarely playable

`type: 'stream'` is not validated up front. The command is accepted and failure
arrives later as `playback.failed`. If you hear nothing and see no error, look
at the events.

In practice most internet radio is MP3 or AAC, which the platform does not
decode. A stream that is the right *shape* can still be the wrong codec.

---

## Two different volume scales

Member volume in a room runs **1 to 9**, where 5 is unchanged. Room playback
volume runs **0 to 200**, where 100 is unchanged. Passing one where the other is
expected is silently wrong rather than rejected.

---

## The relay URL must be canonical

`wss://host:443/path` or, since 2026-08-21, `ws://host:80/path`. The default
port has to be stated explicitly, the path must be non-empty, and there must be
no query string.

Note the port belongs to the scheme: `ws://host:443/path` is not canonical, and
neither is `wss://host:80/path`.

Watch out when validating this yourself: `new URL()` strips the default port
during normalisation, so `parsed.port` is empty even when the input said `:443`.
Check the original string.

Plaintext `ws://` no longer needs an operator opt-in, and webhook delivery
accepts `http://` on the same terms. Both carry live call audio and webhook
payloads in the clear, so keep the encrypted schemes on anything crossing a
network you do not control.

Pass per-connection data in `connectionHeaders`, not in a query string.

---

## A relay blocks file playback

While a sidecar relay is attached you cannot play a file into that session. To
do both, put the call and a standalone WebSocket session in a room and use room
playback.

The relay is also a singleton: creating a second returns 409.

---

## Relay audio profiles are narrow

`pcm_s16le` at 8000, 16000 or 24000 Hz. Earlier the contract accepted any
multiple of 8 kHz up to 192 kHz. Each direction is chosen independently.

`mulaw` at 8000 is **not available**, whatever an older page may say. The
gateway rejects it during body validation with a flat `400 Invalid request
body`, still true on 2026-08-21. The Formats page now labels it "coming soon for
drop-in Twilio Media Streams compatibility", which matches. The type union keeps
it so that enabling it later is not a breaking change.

Frames are exactly 20 ms and carry raw audio with no WAV header. Text frames are
not part of the contract at all: sending one closes the connection with code
1003.

---

## Webhook security has a required order

1. Verify the Ed25519 signature over the **raw bytes**
2. Parse JSON only once the bytes are trusted
3. Require the signed `aud` to equal your application UUID
4. Claim the delivery for exactly-once processing
5. Then act

Step 3 is not optional. Verification keys are shared across the whole cluster,
so a genuine delivery addressed to a different application verifies perfectly
against your endpoint.

Step 1 means your framework must not consume the body first. In Express that
means `express.raw({ type: 'application/json' })` on the webhook route.

---

## Failure events lose the node prefix

A session id looks like `tB0vs-5f5218ea-f018-4c29-9cca-49d0f3cdd2b5`: a node
prefix, then a UUID. That is what the create response gives you and what normal
events carry.

When a session ends through the platform's own error path - `hangup_cause:
failed`, `hangup_by: system` - the event arrives with the **bare UUID**, prefix
stripped. Observed on 2026-08-21 across three days of captured traffic: 11 of 11
failure endings were bare, 14 of 14 normal endings were prefixed.

Correlating strictly on the id you were given therefore drops exactly the events
that tell you something went wrong, and the symptom is the worst one available:
a command accepted, then silence until your wait times out.

The library matches a bare UUID against the tail of a prefixed one, in both
directions, and refuses to match two different prefixes against each other.

Worse, the same session can report twice and contradict itself: a prefixed
`completed` with `answered: true`, followed ten seconds later by a bare `failed`
with `hangup_by: system`. Trust the second one; it is the one that matches what
actually happened.

---

## Rejecting a webhook has consequences

Any `4xx` other than `425` is treated as a permanent consumer failure: the
delivery is dead-lettered immediately and never retried.

This bites when you are stricter than the platform. The spec says a `Webhook-Id`
must not contain a dot, but the platform emits such ids for relay events.
Rejecting them silently discarded real events and produced the most confusing
symptom possible: a command that was accepted, followed by nothing at all.

The library accepts them and flags `unusualId`. That is safe because the signing
input is rebuilt from the received values rather than parsed.

---

## Rate limit buckets are per command, with one exception

`playback/seek`, `recording/mask` and `recording/unmask` share a single bucket,
so a burst of seeks starves masking. Everything else has its own.

`429` always carries `retry_after` in seconds. The library waits for it.

---

## Count caps are not rate limits

Room count (100 per app) returns **403**. Room membership (250 per room) returns
**409 room_full**. Neither carries `retry_after`, and neither clears by waiting:
you have to free a slot.

---

## Ring timeout starts before the phone rings

`ringTimeoutSec` is measured from when the dial is accepted, not from first ring.
Call setup and routing consume part of it, so the callee hears fewer rings than
the number suggests.

---

## Not every hangup cause deserves a retry

`carrier_congested` is transient and retry-safe. `carrier_unreachable` is a
permanent carrier or configuration fault and retrying will not help. An ordinary
"rang but nobody answered" is reported as `timeout`, not `not_answered`.

Treat any unrecognised cause as `failed`; the docs say the vocabulary may grow.

---

## Event names are inconsistent in the docs

The relay events were renamed from `websocket.*` to `websocket_relay.*`. The
changelog and endpoint pages use the new names; the webhook reference pages
still show the old ones. The library accepts both and reports the new form.

---

## The published OpenAPI lags the changelog

More than once the spec described a contract that had already been replaced. The
changelog is the more reliable source, and the hand-written prose pages are
usually current before the generated reference is.

`npm run check:contract` compares the live spec against a committed snapshot and
fails on drift.
