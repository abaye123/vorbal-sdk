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

It goes in the `Operation-UUID` request header. Sending `operation_uuid` in the
body has failed since 2026-08-19 with `400 Invalid request body`, and the
message does not say which field is at fault.

The header was `Operation-Id` until 2026-11-02, and **the old name fails
silently**. The gateway ignores it and mints its own id, so the command succeeds
while its events carry an id you never saw and every wait on them times out.
Verified live on 2026-11-04: `Operation-UUID: not-a-uuid` answers 400, and
`Operation-Id: not-a-uuid` passes straight through. Library versions before
0.4.0 send the old name, so upgrade rather than retry.

Responses and webhooks still *report* it as `operation_uuid`. Only the request
side changed.

Several commands now take **no body at all**: `answer`, playback
pause/resume/restart/stop, recording stop/mask/unmask, room mute/unmute, the
relay controls, session delete and the DTMF cancels.

It must also be a **lowercase RFC-4122 v4 UUID**. Uppercase, a v1 UUID and any
other string are all rejected with
`400 Operation-UUID must be a lowercase RFC-4122 v4 UUID`. That rules out putting
your own trace id there, which is the obvious thing to try. `Idempotency-Key` is
the header that takes an arbitrary token: `[A-Za-z0-9._-]` up to 128 characters.

The library generates a compliant id for every mutation, so this only bites if
you pass `operationId` yourself. If you do, use a new value for every new command
and reuse one only to retry the same command: a reused value can correlate events
to the wrong command or replace an earlier operation.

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

## Audio comes from your URL, or you push it

Finite playback takes direct HTTP/HTTPS URLs, in the `urls` field. **WAV and MP3
are both accepted** since 2026-08-30; before that it was WAV only. There is no
media library.

Since 2026-08-30 there is a second route for audio you generate yourself:
`type: "push"` returns a short-lived upload target, and you stream raw samples to
it. That replaced the old `type: "stream"` plus your-own-URL arrangement, and
`type: "stream"` now means a hosted live AAC stream and nothing else. Push takes
raw mono samples with **no WAV header**, at 8, 16, 24 or 48 kHz - a narrower set
than the WebSocket relay accepts, and the sample rate must be an integer even
though the spec types it as a string.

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

## Two different volume scales, and a renamed direction

Participant volume in a room runs **1 to 9**, where 5 is unchanged. Room
playback volume runs **0 to 200**, where 100 is unchanged. Passing one where the
other is expected is silently wrong rather than rejected. The published OpenAPI
gives the participant route the 0-to-200 range as well, which is simply
incorrect: the gateway answers `The "volume" field must be at most 9`.

That route has now renamed its directions **twice in eight days**. `in`/`out`
became `from_member`/`to_member` on 2026-08-30, and those became
`from_participant`/`to_participant` on 2026-09-07. Retired values are rejected
outright, which at least makes each step loud:

```
The "direction" field must be one of: to_participant, from_participant, both
```

The direction names really are better than `in` and `out`, which never said
whose point of view they were from. The lesson is not to hand-roll this
vocabulary: on 2026-09-07 the platform replaced "member" with "participant"
everywhere at once - routes, payload fields and event names - with no changelog
entry, and the old `/members` routes answer `No route matches this path`.

The new names are worth the churn - `in` and `out` never said whose point of
view they were from.

---

## The relay URL must be canonical

`ws://` or `wss://`, any TCP port from 1 to 65535, and a **non-empty path**. No
query string: per-connection data goes in `connectionHeaders`.

The rules moved twice in three days, which is the useful part of this entry.
Until 2026-08-21 only `wss://` was accepted; until 2026-08-23 the port had to be
the scheme's default *and* written out explicitly. Anything validating the old
rule now rejects URLs the platform accepts, which is worse than not checking.

Check only what the platform actually refuses. Every extra rule in a client-side
validator is one that can rot into a false rejection, and a false rejection
blocks a working integration with an error the user cannot act on.

Plaintext `ws://` no longer needs an operator opt-in, and webhook delivery
accepts `http://` on the same terms. Both carry live call audio and webhook
payloads in the clear, so keep the encrypted schemes on anything crossing a
network you do not control.

---

## A relay blocks file playback

While a sidecar relay is attached you cannot play a file into that session. To
do both, put the call and a standalone WebSocket session in a room and use room
playback.

The relay is also a singleton: creating a second returns 409.

Moot while the routes are 404, but the constraint is what the room workaround
exists for, and it comes back with them.

---

## The sidecar relay is gone, and the notice arrived late

All seven routes under `/v1/sessions/{uuid}/websocket-relay` - create, delete,
pause, resume, mute, unmute, flush - answer `404 No route matches this path`.
That is the body a route which never existed returns; every other session
subroute still answers `Session not found` for a fake session id, so this is not
a lookup failure. Re-probed on 2026-08-31: still gone.

The removal is now documented, as a changelog entry dated 2026-08-23 describing
it as intentional. That entry was not present on 2026-08-25, when this library
probed the routes and found them missing with nothing in the changelog and the
prose pages still documenting all seven. Read that as a lesson about the
changelog rather than about the relay: see "All three sources drift".

The standalone WebSocket session, `POST /v1/sessions:connectWebsocket`, is the
sanctioned replacement and is unaffected. To carry audio for a live call, put
the call and a standalone session in a room.

This library keeps the methods rather than deleting them. That decision was
originally made because an unannounced removal looked like a deployment
regression; now that it is documented, they stay for a duller reason, which is
that removing a method is itself a breaking change and there is nothing to gain
by charging callers for the platform's decision twice. The
failure surfaces as `VoiceRouteNotFoundError`, a subclass of
`VoiceNotFoundError`, so a withdrawn feature is distinguishable from an expired
session - the platform reports both as 404 with `code: not_found` and differs
only in the message text.

---

## Relay audio profiles moved twice, and mulaw finally landed

`pcm_s16le` accepts any multiple of 8 kHz from 8 kHz to 192 kHz. The range
narrowed to 8000/16000/24000 for a few days in August 2026 and then widened
again; 48000 and 192000 were both accepted on 2026-08-25. Each direction is
chosen independently. `RELAY_SAMPLE_RATES` is exported for a runtime list.

`mulaw` at 8000 **works as of 2026-08-25**. It took four attempts to get there:
announced 2026-08-19, walked back to "coming soon", announced again 2026-08-23,
and rejected with a flat `400 Invalid request body` on every one of those days
before it was finally accepted. If you build the body yourself, note that
`sample_rate` must be the **integer** `8000` - the published OpenAPI types it as
the string `"8000"` and the gateway rejects the string.

This entry is the strongest argument in this document for testing against the
live API rather than reading a changelog: the changelog was wrong three times in
one direction and the OpenAPI is wrong right now in the other.

Frames are exactly 20 ms and carry raw audio with no WAV header. Text frames are
not part of the contract at all: sending one closes the connection with code
1003.

---

## Omitted fields are becoming errors

Announced 2026-08-23: the platform will stop supplying defaults for non-boolean
request fields, and an omitted one becomes `400 invalid_request`. It affects
DTMF send (`duration_ms`), DTMF collect (`min_digits`, `max_digits`,
`first_digit_timeout_ms`, `between_digits_timeout_ms`, `terminators`) and room
file playback, which will require `type: "files"`.

Not enforced yet, verified against the live API on the day it was announced. The
library already sends all of them explicitly, using the values the platform
currently applies, so nothing changes today and nothing breaks when it lands.

One subtlety worth copying if you build your own body: `terminators: []` is a
deliberate choice that disables terminators, so a `?? ['#']` fallback would turn
it into its opposite. Only an absent value may be filled in.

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

## One session, two ids, and only one of them works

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

On 2026-08-31 the same defect turned up in a plain REST read, which is a cleaner
reproduction than any amount of webhook archaeology. `GET /v1/sessions` returns
every WebSocket session **twice**, under both ids, with two different states.
Five sessions produced ten rows:

```
0d6100a7-7c7e-4a4a-8a38-e488f1f723af          state=connecting
U87oB-0d6100a7-7c7e-4a4a-8a38-e488f1f723af    state=answered
```

And the bare id the list just handed you is not addressable:

```
GET /v1/sessions/0d6100a7-...        -> 404 Session not found
GET /v1/sessions/U87oB-0d6100a7-...  -> 200 answered
```

So the list endpoint emits identifiers its own item endpoint rejects. List and
then fetch each row - the most obvious loop there is - and half of it 404s, while
a naive count of open sessions comes out doubled. The pairs were stable across a
minute of polling, so this is not a race.

Two more things that surfaced with it. `state: "answered"` on a WebSocket session
does **not** mean the platform connected to your server: a session pointed at
`wss://example.com/ws`, where no WebSocket server exists, reports the same
`answered` as one pointed at a working echo server. Only the
`websocket.connected` and `websocket.failed` webhooks could tell you. (Since
2026-11-05 this is fixed: a WebSocket session reaches `established`, and emits
`session.established`, only once your server accepts the connection.) And
`DELETE /v1/sessions/{uuid}` returned `202 in_progress` for five sessions that
were all still listed as `answered` sixty seconds later - the 202 is admission,
not completion, so do not treat a resolved delete as a closed session.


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

## The error envelope changed shape, and it fails quietly

On 2026-08-27 the platform standardised its HTTP responses. The `success` field
was dropped, and the field carrying the human-readable text was renamed from
`error` to `message`:

```json
{ "message": "Session not found", "code": "not_found" }
```

This is the worst kind of breaking change, because nothing throws. Code reading
`body.error` keeps running and simply gets `undefined`, so every error message
degrades into a generic "HTTP 404" and any logic that matched on the text stops
firing. This library reads `message` first and still falls back to `error`, on
the principle that a shape this platform has moved once it may move again.

Two more things changed with it.

**Only one validation error is returned per response**, and the message names the
field: `The "channels" field is required`. Do not write a loop over an error
list.

**A malformed `Authorization` header is a 400, not a 401.** The split is:

| What is wrong | Status | `code` |
| --- | --- | --- |
| Header missing, or not `Bearer app_uuid:api_key` | `400` | `invalid_authorization_header` |
| Header well-formed, key wrong | `401` | `unauthorized` |

Left alone, that 400 lands in validation handling and tells the caller to fix
their request body when their credentials are actually misconfigured. The
library routes `invalid_authorization_header` to `VoiceAuthError` by code, ahead
of the status, so both cases arrive as an auth problem.

---

## A 503 burns the idempotency key it just refused

New session admission can be closed platform-wide. `sessions:dial` and
`sessions:connectWebsocket` answer:

```
503 Retry-After: 5
{ "message": "New session admission is closed. See Retry-After header.", "code": "unavailable" }
```

Reads and room creation keep working, so this is specifically an admission gate
rather than an outage.

The trap is what happens next. **The refused request still consumed its
idempotency key.** A retry carrying the same key - which is exactly what a
correct client sends, and what the `Retry-After` is asking for - answers:

```
409 { "message": "Request already in progress", "code": "conflict" }
```

immediately, and still six seconds later, while `GET /v1/sessions` shows nothing
was ever created. The platform's own header asks for the retry its idempotency
layer refuses, and a transient outage turns into a permanent failure of that
particular request.

The transport rotates the key when, and only when, a `503` named a wait. A
stated refusal cannot have executed, so reusing the key can only fail
differently. Everything else keeps its key: a timeout or a silent `5xx` is
indeterminate, the request may well have run, and reusing the key is the only
thing standing between you and a second execution. If you build requests
yourself, copy the narrowness rather than the idea.

`VoiceRequestInProgressError` names the stuck `409` so it is not mistaken for a
genuine state conflict.

---

## Rate limit buckets are per command, with one exception

`playback/seek`, `recordings/{recording_uuid}/mask` and `.../unmask` share a
single bucket, so a burst of seeks starves masking. Everything else has its own.

`429` states how long to wait, and the library waits for it. Where it states it
moved on 2026-08-28: it used to be a `retry_after` field in the body, and it is
now the standard `Retry-After` response header, which per RFC 9110 may be either
a number of seconds or an HTTP date. `529` carries it too. The library reads the
header first and still falls back to the old body field, so a client written
against either era keeps backing off correctly.

---

## Count caps are not rate limits

Room count (100 per app) returns **403**. Room participants (250 per room) returns
**409 room_full**. Neither carries `Retry-After`, and neither clears by waiting:
you have to free a slot.

Since 2026-10-18 there are two more of the same kind. A fifth concurrent
recording on one Session is **409 concurrent_recording_limit_reached**
(`VoiceRecordingLimitError`): stop one, wait for its `recording.ended`, and retry
with a new idempotency key. And a spent monthly quota is
**429 resource_limit_exceeded** (`VoiceQuotaExceededError`). That one is the
trap: it shares its status with a rate limit but clears only when the month turns
over in `Asia/Jerusalem`. The library files it under its own class, which is
deliberately not a `VoiceRateLimitError` and is not retried, so a catch block
that sleeps and retries on rate limits does not spin on it for weeks. The SMS
quota counts one unit per 70 characters, not one per message; `smsQuotaUnits`
tells you the cost before you send.

Since 2026-12-11 a fax sent after the account's fax pool is used up answers
**429** "The monthly fax limit is reached". The changelog does not name its
`code`, so the library treats any `429` from sending a message as a
`VoiceQuotaExceededError` unless it says `rate_limited`.

Billing that blocks outbound calls is no longer a quota. Since 2026-12-11
dialling a phone number then answers **402** (`VoiceBillingBlockedError`) with
`package_required`, `package_exhausted`, `spending_limit_reached` or
`payment_overdue`, and places no call. Show its `message` to the account owner:
it says exactly what to fix. Waiting for the next month does not help, and calls
are accepted again about a minute after the cause is fixed, with the same
`Idempotency-Key` if you like. Calls to client identities are not affected.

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

## The WebSocket event names went out and came back

These events have now been renamed twice, in a full circle:

| Date | Names |
| --- | --- |
| originally | `websocket.*` |
| 2026-08-19 | renamed to `websocket_relay.*` |
| 2026-08-24 | renamed back to `websocket.*` |

The current set is `websocket.disconnected`, `websocket.failed` and
`websocket.audio_playback_completed`; `websocket.connected` gave way to
`session.established` on 2026-11-05. The failure reason
`relay_precondition_failed` became `connection_precondition_failed` on
2026-08-30, in the same spirit: the word "relay" is being scrubbed now that the
sidecar relay is gone.

The library reports the current names and still parses the `websocket_relay.*`
forms, because a webhook that was already in flight during the rename should not
throw on delivery. Do not read that tolerance as a prediction that they will
change again.

---

## A WebSocket Session can come back

Since 2026-11-03 an unexpected loss of an established connection no longer ends
the Session. It enters `reconnecting` for up to 30 seconds, keeps its identifier
and Room membership, and returns to `established`, with `session.reconnecting` and
`session.reconnected` on the way since 2026-11-05. Audio lost in between is not
replayed, and a successful reconnect emits no second `session.established`.

An application that replaced the Session on the first drop now has two of them.
Wait for `session.ended` before replacing one, and let your server accept the
reconnect and restore its own state. A filter on `answered` also misses these
Sessions now: they report `connected`. `voice.reconcile()` covers both new states.

---

## All three sources drift, in different directions

There are three descriptions of this platform - the changelog, the hand-written
prose pages, and the generated OpenAPI - and every one of them has been wrong
about something at least once. There is no source you can simply trust.

**The OpenAPI has described a contract that was already replaced.** It has also
been wrong about types rather than just being late. It declares audio
`sample_rate` as a string in several places, and the gateway rejects the string:
`connectWebsocket` answers `The "websocket.media_format.from_session.sample_rate"
field must be a number`. It gives `POST /v1/sessions/{uuid}/room/volume` a range
of 0 to 200 when the gateway caps it at 9. A client generated from that document
does not work.

**The prose pages have described a flow that no longer exists.** On 2026-08-31
the playback page still documented generated audio as `type: "stream"` carrying a
`media_format`, uploaded with `PUT {upload_url}`. That shape had been replaced on
08-30 by `type: "push"` and returns `400 The request body is invalid`.

**The changelog is the best of the three, but it is not append-only.** The
sidecar relay removal now appears as a `2026-08-23` entry. It was not there on
08-25, when this library probed the routes and found them gone. Whatever
happened, an entry's date is not the date it was published, so you cannot use the
changelog to establish when you could have known something.

The only thing that answers reliably is the gateway itself, and it will answer
cheaply. Schema validation runs **before** session lookup, so a request carrying
a fake session UUID tells you whether your body is accepted without needing a
live call:

- `{"message":"Session not found","code":"not_found"}` - the body was accepted
- `{"message":"The request body is invalid","code":"invalid_request"}` - it was not
- `{"message":"No route matches this path","code":"not_found"}` - the route is gone

That last one is worth keeping in mind: a withdrawn route and an expired session
are both `404 not_found` and differ only in the message. `VoiceRouteNotFoundError`
exists to tell them apart.

`npm run check:contract` compares the live spec against a committed snapshot and
fails on drift - which catches the OpenAPI moving, not the gateway moving. Those
are different events.
