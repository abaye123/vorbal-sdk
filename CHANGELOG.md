# Changelog

All notable changes to `vorbal-sdk` are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Because this library wraps a platform that is itself moving quickly, entries
note which changes were forced by the platform. Those are the ones worth reading
twice: a platform-driven change can be breaking for you even when it is only a
patch here.

## [0.5.2] - 2026-12-13

No change to the library.

- Releases are published to npm from GitHub Actions through npm Trusted
  Publishing when a `v*` tag is pushed, so each version carries a provenance
  statement linking it to the commit and the run that built it.

## [0.5.1] - 2026-12-13

Follows the platform changes of 2026-12-10 and 2026-12-11. Not probed live: a
`402` needs an account whose billing is blocked, and the fax limit needs a used
up fax pool.

### Changed (packaging)

- **Breaking for imports:** the package is published to npm as
  `@abaye123/vorbal-sdk`. Replace `vorbal-sdk` with `@abaye123/vorbal-sdk` in
  imports, including the subpaths (`/management`, `/webhooks`, `/express`,
  `/fastify` and the others). A scoped name keeps it from passing for an
  official Vorbal package; the README says it is unofficial.
- The library is licensed under LGPL-3.0-or-later and published to npm. It was
  private and unlicensed before.

### Added

- `VoiceBillingBlockedError` for `402` (platform-driven, 2026-12-11). Dialling a
  phone number while billing blocks outbound calls, and a caller id
  verification that nothing can pay for, answer `402` with `package_required`,
  `package_exhausted`, `spending_limit_reached` or `payment_overdue`. It is not
  retryable, and its `message` is the platform's own text for the account
  owner. Before this, a `402` surfaced as a plain `VoiceError`.
- Fax lines in billing (2026-12-11): the `fax_line` meter, the `fax_line` and
  `fax_inbound_line` plan and package products, and `nextCycle.faxLines` in
  `billing.update()`.

### Changed

- A `429` from sending a message is a `VoiceQuotaExceededError` unless its code
  is `rate_limited`, and so is any `429` whose message names a monthly limit.
  The platform announced "The monthly fax limit is reached" on 2026-12-11
  without naming its code; filed as a rate limit, it would have been retried
  until the month ended.
- The dial refusal for blocked billing moved from `429 resource_limit_exceeded`
  to `402`. Other monthly limits still answer `429 resource_limit_exceeded`.
- `minutes_required` is documented as no longer returned.

### Not affected

- WebRTC, fax and call forwarding moved to organization entitlements
  (2026-12-10). The library never wrapped entitlements.
- A command that races a hangup answers `409 Session is terminating`
  (2026-12-10), which is already a non-retryable `VoiceConflictError`.
- A dialed leg now rings for its full `ringTimeoutSec`, trials allow 50 dial
  attempts (read from `trial.dialAttemptLimit`), and verification refuses 056
  and 059 numbers (2026-12-10, 2026-12-11). No change was needed.

## [0.5.0] - 2026-12-10

Follows the platform from 2026-11-04 to 2026-12-08, and adds the Management API.
Checked against the live API on 2026-12-09 with read-only requests and
requests aimed at sessions that do not exist, and on 2026-12-10 with two
answered outbound calls whose signed webhooks this library received.

- *Verified:* every one of the 62 Voice API and 58 Management API operations
  the library calls exists on `api.vorbal.io`, and the old `POST` of
  participant audience and volume answers `405`.
- *Verified:* under `/v1/apps/{app_uuid}` the gateway takes `Bearer <api_key>`
  and refuses the pair with `400 invalid_authorization_header`; the old paths
  still take the pair. `app.get()` and `sessions.list()` work in both
  `pathStyle`s, on `api.vorbal.io` and on the old `api.vorbal.dev`.
- *Verified:* the app document carries `fax_numbers` and `inbound_fax_numbers`
  and no `max_concurrent_dial_setups`; an empty Merge Patch answers `204`.
- *Verified:* dialling refuses `trunk_id` with `422`, `from` beside
  `forwarded_session_uuid` with `400`, and `from` with an identity with `400`.
- *Verified:* recording refuses `stereo`, participant volume refuses `0`, an
  empty `only` audience is refused, a stream accepts `format: "mp3"`, and the
  message list refuses `page_size` over 200 and omits `next_page_token` on its
  last page.
- *Verified:* `sessions.usage()` raises `VoiceUsageNotAvailableError`, which
  also answers for a session that never existed: cap its retries.
- *Not verifiable without a live call:* the gateway checks `dual` with a single
  direction, and most digit-collection regex rules, only after finding the
  session. The local guards follow the documentation. The regex length limit
  is checked first and was confirmed.
- *Verified on the calls:* `dial`, `session.created`,
  `session.early_media_started` and `session.established` with `type`, a `dual`
  recording starting, `call.play()` of a WAV with the single-file offsets on
  `playback.stopped`, `call.gather()`, and `dtmf.received`. An unanswered dial
  ended with `hangupCause: 'timeout'`. The first call exposed the recording bug
  under *Fixed*; on the second, `stop()` resolved in under half a second and
  `call.hangup()` resolved on `session.ended`. `sessions.usage()` read the first
  call afterwards.
- *Not verified:* rooms, audiences, fax, messages, forwarding, live streams and
  browser calling in real use. The Management API reads that the key may
  perform (`apps`, `tickets`) parse; the rest answered `403` for this key's
  permissions.

### Fixed

- `stop()` on a recording from `call.record()` or `room.record()` always timed
  out after 30 seconds, although the recording did stop: it waited for its own
  correlation id, while every recording event carries the id of the command
  that started the recording. It now waits for the recording itself, through the
  new `recordingUuid` of `WaitOptions`, so a second recording ending at the same
  moment cannot settle it either.
- `recordings()` was documented as listing finished recordings. It lists only
  active and stopping ones.
- `room.record()` did not send the correlation id it waited for, so it could not
  recognise its own `recording.became_available`.

### Changed

- **Breaking:** the client addresses `https://api.vorbal.io` under
  `/v1/apps/{app_uuid}` and sends the API key alone as `Bearer <api_key>`
  (platform-driven, 2026-11-30 and 2026-12-05). The old host, paths and
  `app_uuid:api_key` pair are deprecated by the platform but still answer;
  `pathStyle: 'legacy'` sends them. Push ingest picks its credential style from
  the ingest URL.
- **Breaking:** sessions use the unified `established` state, and
  `session.established`, `session.reconnecting` and `session.reconnected`
  (platform-driven, 2026-11-05). `session.answered` is aliased to
  `session.established`; `websocket.connected` is not, because it has no
  one-to-one successor. `call.answer()` resolves on `session.established`.
  `sip` left `SessionType`, and lifecycle events carry `type`.
- **Breaking:** room muting is replaced by participant audiences (2026-11-05).
  `rooms.setAudience()`, `room.setAudience()`, `room.whisper()` and
  `room.onAudienceChange()` are new; `mute()` and `unmute()` are deprecated and
  set the audience to nobody or everyone. A participant reports `audience` and
  `status`; `muted` is deprecated and derived. Participant volume is a `PATCH`.
- **Breaking:** `playback.failed` carries its category in `error` and an
  optional finer `reason` (2026-11-23). `playback.stopped` omits offsets for a
  playlist (2026-11-11). A failed wait names both.
- **Breaking:** `DialOptions` is a union: a number with `from`, a forward of a
  live call with `forwardedSessionUuid` and no `from` (2026-11-22), or a
  browser `{ identity }` (2026-11-05). `trunkId` is gone, refused since
  2026-11-15; `callerIdSessionUuid` is deprecated and translated.
- `messages.list()` follows the pagination added on 2026-11-28 so it still
  returns every message; `listPage()` and `iterate()` are new.
- Recording accepts `dual` channels and `session_in`/`session_out` directions;
  `stereo` is refused locally (2026-11-05).
- `limits.maxRooms` may be null, and `maxConcurrentDialSetups` is deprecated
  and always null (2026-11-08, 2026-11-29). `app.update()` refuses an empty
  webhook URL, as the Merge Patch now does.
- Digit collection checks a `regex` against the rules the platform enforces
  since 2026-12-06.
- `room.delete({ evictParticipants })`, and `VoiceRoomNotEmptyError` for a
  refused delete of an occupied room (2026-11-04).

### Added

- `vorbal-sdk/management`: a `ManagementClient` for organizations, apps, keys,
  numbers, sender IDs, caller ID verification, members, invitations, the audit
  log, support tickets, usage reports and billing. The Restricted API is not
  wrapped. `check-contract --spec management` watches its contract.
- Fax: `files.upload()`, `messages.sendFax()`, documents and page counts on
  messages, received faxes, and the `message.sending`, `message.progress` and
  `message.received` events (2026-11-18 to 2026-11-20).
- Browser calling: `clientTokens` (create, list, get, revoke), `identity` on
  sessions, and the `client.online` and `client.offline` events (2026-11-05 to
  2026-12-06).
- `sessions.usage()` and `VoiceUsageNotAvailableError`, a retryable 404
  (2026-11-14).
- Room voice activity tuning at creation (`voiceActivity`), MP3 live streams,
  and the fax numbers in the app configuration.

## [0.4.0] - 2026-11-04

Follows the platform from 2026-10-25 to 2026-11-04. **Upgrade promptly:** the
header rename below breaks event correlation on every earlier version. Claims
marked *verified* were checked against `api.vorbal.dev` on 2026-11-04.

### Changed

- The correlation id is sent as `Operation-UUID` instead of `Operation-Id`
  (platform-driven, 2026-11-02). *Verified:* the gateway validates the new name
  and ignores the old one without an error, minting its own id. So on earlier
  versions commands still succeed, but their events carry an id the client never
  chose, and layer 2 calls such as `call.play()` wait until they time out. The
  `operationId` option and `operation_uuid` fields keep their names.
- **Breaking:** room playback no longer accepts `loop` (platform-driven,
  2026-11-02). It is gone from `rooms.playbackPlay`, `room.play` and
  `room.startPlaying`, the `PlayFilesLooping` type is removed, and `loop: true`
  throws a `TypeError` instead of quietly playing once. To repeat, send a new
  request on `room.playback.ended` with `reason: 'completed'`; the IVR guide
  has a helper. Not verified live: the route looks up the room before validating
  the body, so a fake room id cannot show how the gateway treats the field.
- `voice.reconcile()` also lists `connected` and `reconnecting` Sessions. Without
  this it would have missed every live WebSocket Session.

### Added

- `connected` and `reconnecting` in `SessionState` (2026-11-03). *Verified* as
  accepted list filters.
- `stereo` in `RecordingChannels` (2026-11-04). *Verified* not yet deployed: the
  gateway still answers `400` on the day it was announced.

### Documented

- WebSocket Sessions reconnect automatically for up to 30 seconds (2026-11-03).
- Use a new `Operation-UUID` for every new command (2026-11-02).
- Three concurrent `liveUrl` listeners per recording, then HTTP 429 (2026-10-25).
- SMS progress events depend on a delivery-report integration (2026-11-04).

## [0.3.0] - 2026-10-26

Six weeks of platform changes, from 2026-09-16 to 2026-10-22. Breaking only at
the type level: the recording options the types stopped admitting never worked
on the live gateway. Every claim below marked *verified* was checked against
`api.vorbal.dev` on 2026-10-26.

### Added

- `VoiceQuotaExceededError` for `429 resource_limit_exceeded`, a spent monthly
  quota (2026-10-18). It is deliberately **not** a `VoiceRateLimitError` and is
  not retried: a rate limit clears in seconds, this one clears when the month
  turns over. Before this release the transport retried it as a rate limit, and
  caller code that sleeps and retries on rate limits would have spun on it until
  the month ended.
- `VoiceRecordingLimitError` for `409 concurrent_recording_limit_reached`, a
  fifth concurrent recording on one Session (2026-10-18).
- `smsQuotaUnits(text)`: the SMS quota counts one unit per 70 Unicode code
  points since 2026-10-18, not one per message, so 71 characters cost two.
- `AppLimits` gained `monthlyCallMinutes`, `monthlyDialAttempts`,
  `monthlyMessages` and `maxConcurrentDialSetups`. For every monthly quota `0`
  now means unlimited. `maxConcurrentDialSetups` is `null` when absent, which it
  is today: the spec has required it since 2026-10-21, but the live response
  does not carry it (*verified*).
- `DialOptions.trunkId` and `DialOptions.callerIdSessionUuid` (2026-10-21).
  **The live gateway still rejects both** with
  `422 The "<field>" field is not allowed` (*verified*: a wrongly typed known
  field answers with that field's own constraint, these answer "not allowed").
  They are sent only when set, so existing dials are unaffected.
- `PlayStream.format`, `'aac' | 'hls'`, on session and room playback. The
  gateway accepts it since 2026-09-30 (*verified*).
- `PlaybackFileEndedEvent` (`playback.file.ended`) and
  `RoomPlaybackFileEndedEvent` (`room.playback.file.ended`), one per finite
  file that started, before the operation's terminal event (2026-10-18).
- `VoiceError.supportId`, the opaque `support_id` on a `500 internal_error`,
  which is what support asks for. `internal_error` joins `VoiceErrorCode`.

### Changed

- **Breaking (types):** `RecordingChannels` is `'mono'` and
  `RecordingDirection` is `'both'`. The platform withdrew `stereo`,
  `session_in` and `session_out` from its documentation on 2026-09-22, saying
  they had never been supported, and the gateway rejects all three with `400`
  (*verified*). Code that passed them always failed at runtime; it now fails
  at compile time instead.
- `SessionDetails` gained `state`, the name the detail endpoint actually uses
  per the platform's 2026-09-22 correction. `status` is kept, deprecated, and
  filled from whichever name arrives.
- `PLATFORM_EVENT_NAMES` follows the published catalogue: 41 names, adding the
  two `file.ended` events and dropping `message.queued`, which acceptance no
  longer emits. `message.queued` stays in `KNOWN_EVENT_NAMES` and its type is
  deprecated, so a late retry still arrives typed.
- The contract check reads the spec from `docs.vorbal.dev`, where the docs moved
  from `voice-platform.docs.buildwithfern.com`. The fingerprint was regenerated:
  `Authorization` left every operation's parameter list for a `bearerAppAuth`
  security scheme, which reindexed every parameter but changed nothing on the
  wire.

### Platform-driven, no code change needed

- **2026-10-21** Outbound starts are paced per route: a `202` from `dial` no
  longer means the far end is ringing. A dial beyond the application's setup
  cap (default 1) or with every eligible route saturated answers `529` with
  `Retry-After: 5`, which the transport already honours. No matching route at
  all answers `503`. Whether that 503 consumes the idempotency key the way the
  2026-09-04 admission 503 did is not known; the transport still rotates the key
  only on a 503 that names a wait.
- **2026-10-19** `websocket.connected`, and a WebSocket Session's move to
  `answered`, now wait for your server to accept the handshake. A Session that
  never connects ends with `answered: false`. Not re-verified here: on
  2026-08-31 no `websocket.*` webhook was delivered at all.
- **2026-10-18** A fresh join while a Session is still joining a Room answers
  `409 conflict` even with a new key; replay the original request instead.
- **2026-10-13** SMS after the provider switch stays `queued`/`pending` and
  closes as `unknown` after 72 hours, with no `message.sent`. Do not resend on
  `unknown`.
- **2026-10-04** `interrupt_digits` on session playback, added on 2026-10-02,
  was withdrawn two days later and is rejected (*verified*). This library never
  shipped it. Stop playback yourself on `dtmf.received`.
- **2026-09-29** Answering an already answered call answers `409`.
- **2026-09-22** Fax and the `/v1/files` uploads, added on 2026-09-16, were
  withdrawn. This library never shipped them. Room playback no longer reports
  `waiting`, a value this library never modelled.
- **2026-09-17** Recording URLs moved to `recordings.vorbal.dev` on port 443.
  The library reads URLs from events and never builds them, so nothing changed.

## [0.2.1] - 2026-09-15

No schema changes on the platform in eight days. Three behavioural ones, and a
correction to something this library claimed about its own headers.

### Platform-driven

- **2026-09-14** *Platform regression, now fixed, worth knowing about:* between
  2026-09-08 04:19 Israel time and 2026-09-14, a WebSocket session that joined a
  room could be ended about two seconds later. The join was accepted with
  `status: "joining"` and no HTTP error; the session simply reported
  `session.ended` with `hangup_cause: completed` and `duration_seconds: 0`.
  Nothing in this library needed changing, and nothing here could have detected
  it, but it is exactly the flow an AI agent uses - a standalone session joined
  to a room with the call - so a test that failed inexplicably in that window
  probably failed for this reason rather than for anything in your code.
- **2026-09-13** Seeking a hosted `type: 'stream'` playback answers
  `400 invalid_request`. It used to be admitted and then quietly do nothing,
  which is the worse of the two. Documented on `seekForward`/`seekBack`.
- **2026-09-10** A request whose `Accept` asks for `text/event-stream` without
  also permitting JSON answers `406`. This client cannot reach that state: the
  transport applies `Accept: application/json` after any caller-supplied
  headers, so it always wins, which checking the live gateway confirmed. `406`
  is nonetheless classified as a `VoiceValidationError` rather than left as a
  bare `VoiceError`, because a status the platform sends with
  `code: invalid_request` should not be the one kind of request problem that
  arrives unclassified. The header precedence is now documented on
  `TransportOptions.headers`, since silently ignoring a header you were handed
  is worth saying out loud.
- **2026-09-15** `Idempotency-Key` became an accepted header on four more
  routes: deleting a room, cancelling a DTMF collection, stopping a room
  recording, and - oddly - fetching one room participant. Additive, and the
  transport already sent it on every non-GET mutation. The published spec also
  prefixed every `operationId` with its tag, which changes nothing on the wire.

## [0.2.0] - 2026-09-07

Breaking. The platform renamed members to participants across its whole
surface, and a wrong unit on the charge amount was corrected here.

### Added

- Layer 1 coverage of every documented endpoint, minus `/health` and `/livez`
  which are infrastructure probes rather than API surface. As of 2026-09-07 that
  is 57 operations, including the SMS, payments and application-configuration
  surfaces.
- Layer 2 handles: `voice.call(uuid)` and `voice.room(roomId)`, which turn the
  accept-then-await-a-webhook dance into a single awaited call.
- Full Standard Webhooks verification: Ed25519, key rotation, mandatory `aud`
  check, replay window, deduplication, and the `425 Too Early` lease protocol.
- Adapters for Express, Fastify and Redis, each behind an optional peer.
- `AudioSource`, with `UrlAudioSource` in core and `EdgeTtsAudioSource` under
  `vorbal-sdk/tts`.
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

- Every DTMF parameter and press duration is now sent explicitly, using the
  values the platform currently applies. It announced on 2026-08-23 that omitted
  non-boolean fields will become `400`, so this changes nothing today and
  survives the change. An explicit `terminators: []` is preserved, since it
  deliberately disables terminators.
- Session correlation tolerates a missing node prefix. The platform strips it
  from `session_uuid` on its own error path, so strict matching dropped exactly
  the events that report a failure. See the pitfalls page.

### Platform-driven

- **2026-09-07** *Fixed, and it was ours:* `charge()` documented `amount` as the
  currency's smallest unit - agorot for `ils` - and required a whole number. The
  platform's field is **major currency units**: `18` is eighteen shekels. A
  caller who followed this library's own documentation and converted to agorot
  would have sent `1800` for an eighteen shekel charge and taken a hundred times
  the money, with nothing downstream to catch it, because `1800` is a perfectly
  valid amount and the success webhook would have confirmed it.

  The gateway declares `multipleOf: 0.01` with `exclusiveMinimum: 0` and
  describes the field as major units; verified live, `18`, `18.5`, `18.55` and
  `0.01` are accepted while `18.555`, `0` and negatives are not. Validation now
  matches that, so `18.50` - which the old rule rejected - works.

  The mistake was introduced on 2026-09-02, and by the same reasoning that
  refused the platform's widening from `integer` to `number`: "a fraction of an
  agora has no meaning" is sound, but it rested on a unit taken from a
  summarised documentation page and never checked against the gateway. The type
  was probed that day; the unit was not. Nedarim's whole-shekel rule is now
  documented rather than enforced, because encoding a provider constraint as a
  platform one is the same error in a different place.
- **2026-09-07** `payment.card.collection_started` and
  `payment.cvv.collection_started` were missing from the event catalogue, so
  they arrived as unknown events and could not be awaited with a typed
  `waitFor`. They are in the platform's own enum, which now lists 40 names, and
  the platform's guidance is to wait for them before sending digits.
- **2026-09-07** `PaymentChargeCompletedEvent` gained the announced-but-unmodelled
  fields: an `error` object with Stripe-compatible `type`, `code` and
  `decline_code`, plus `transactionType`, `cardClassification`, `issuer` and
  `acquirer`. All optional, because the changelog describes them and the
  published schema does not contain them. `decline_code` keeps its wire
  spelling: the normaliser camel-cases the top level of a payload only.
- **2026-09-07** Every event interface is exported from the package root. Naming
  one in a signature previously meant importing from a bundled chunk path that
  is not a public entry point. `EventOf<'payment.card.collected'>` still reaches
  the same type and remains the better choice when the name is what you have.
- **2026-09-07** *Breaking, and unannounced:* the platform replaced "member"
  with "participant" everywhere at once. The published spec no longer contains
  the word: 345 occurrences of `participant`, zero of `member`. There was no
  changelog entry.

  Verified live. `/api/v1/rooms/{room_id}/members` and its three siblings all
  answer `No route matches this path`; `/participants` answers normally. The
  payloads moved with them (`participant_count`, `participants`,
  `max_participants_per_room`), the errors did (`Participant not found in this
  room`), and so did the seven `room.member.*` event names.

  The library follows, because staying on "member" would leave every one of its
  names contradicting the platform's own events and error messages. Every
  renamed method and type keeps a deprecated alias pointing at the new one, and
  `room.member.*` stays parseable, so an existing caller upgrades without
  editing anything and a delivery caught mid-rename still arrives typed.
- **2026-09-07** *Breaking:* a `nedarim` charge requires `category`,
  `customer_name` and `customer_address`. The previous body is now rejected
  outright. `customer_email`, `customer_phone` and `note` were added as
  optional, and are omitted from the request rather than sent as null.
- **2026-09-07** *Undocumented:* `DELETE /v1/sessions/{uuid}/payment/card/collect`
  and the CVV equivalent abandon a running collection. They appear in the spec
  with no changelog entry. Worth having: an active collection holds the
  session's media controls, so before this the only ways out were the caller
  hanging up or the timeout expiring.
- **2026-09-07** `direction` on the participant volume route was renamed a
  second time in eight days: `from_member`/`to_member` became
  `from_participant`/`to_participant`, having been `in`/`out` until 2026-08-30.
  Rejected outright rather than silently misread, at both steps.
- **2026-09-04** *Platform bug, worked around:* a `503` refusing new session
  admission registers the idempotency key before declining it. Observed live
  while admission was closed: the `503` arrived with `Retry-After: 5`, no
  session was created, and every replay carrying that key answered
  `409 Request already in progress` from then on - immediately, and still six
  seconds later. The retry the platform asks for is the one its own idempotency
  layer refuses, so a transient outage became a permanent failure.

  The transport now rotates the key when, and only when, a `503` named a wait.
  That case is a stated refusal, so reusing the key cannot succeed - it can only
  fail differently. A timeout or a silent `5xx` stays indeterminate and keeps
  its key, because there the whole point is that a retry must not execute twice.
  `VoiceRequestInProgressError` was added so the stuck `409` is legible to
  anyone who hits it from their own code rather than reading as a state
  conflict.
- **2026-09-03** A decline carries no provider text. `error.message` on
  `payment.charge.completed` held the acquirer's own wording until it was
  removed; a failed charge now reports `status` and `retryable` and nothing
  written for a human. There is no field to fall back to, so supply your own
  message.
- **2026-09-03** `room.member.left` is held until the media layer confirms the
  departure. `Room.remove()` resolving is now a guarantee that the member is out
  of the mix rather than an acknowledgement that the removal was booked, and it
  can take longer. The command still returns `202 status: "leaving"` at once.
- **2026-09-03** `playback.started` for `push` playback carries `urls: []`.
  There is no URL to name, since the audio arrives through the ingest target;
  an empty array is normal rather than a source that failed to resolve.
- **2026-09-03** A secure-payment terminal webhook releases the collection's
  hold on the session's media controls before it is delivered, so a command sent
  the moment `payment.card.collected` arrives no longer races the release.
- **2026-09-02** *Breaking:* a secure-payment collection accepts at most **four**
  `prompt_files`, down from 128. Verified: four is accepted, five is not. DTMF
  collection was not narrowed with it, so this is a payments-specific cap. The
  platform's rejection is a bare `The "prompt_files" field is invalid` that never
  names a number, so `collectCard`/`collectCvv` check the length themselves and
  say what the limit is.
- **2026-09-02** *Not followed, deliberately:* the published schema stopped
  marking `Idempotency-Key` required on `POST .../payment/charges`, and the
  gateway now accepts a charge without one. This library still always sends it.
  The key is what stops a retried network failure from charging somebody twice,
  and an endpoint that moves money is the last place to give a guarantee back.
- **2026-09-02** *Not followed, deliberately:* the same schema widened `amount`
  from `integer` to `number`, and the gateway does accept `10.5`. `charge()`
  refuses a non-integer vorbal-sdkmount. The field counts the smallest
  unit of the currency - agorot for `ils` - where a fraction cannot be intended
  and is far more likely to be a units mistake that moves the wrong amount of
  money. `0` and negatives were already refused by the gateway; fractions are
  not, which is why the check is here.
- **2026-09-02** New idempotency keys draw on an application-wide allocation
  budget: a burst of high-cardinality keys can answer `429` with `Retry-After`.
  No change needed, the transport already honours the header.
- **2026-09-02** A session created by `sessions.dial()` now emits
  `session.created` with `type: "phone_out"`, the originating number in
  `callerId` and the destination in `did`. Documented on the event, because
  reading `did` as "our number" is the mistake the pair invites and it is now
  only true inbound.
- **2026-09-01** *Breaking, and unannounced:* the platform renamed its host from
  `https://api.telekesher.dev` to `https://api.vorbal.dev`. The change appeared
  in the OpenAPI's `servers` block and nowhere else: no changelog entry, and the
  hand-written prose pages still called the old name canonical. The spec stopped
  mentioning the old name entirely.

  `DEFAULT_BASE_URL` and the webhook verifier's key host now point at the new
  name. Before moving, both hosts were compared on eight endpoints - the
  application document, the webhook public keys, a not-found session, an unknown
  route, a validation failure, and the session, message and room lists - and
  every response was byte-identical, which is what distinguishes a rename from a
  migration. Both names also resolved to the same address.

  The package was renamed alongside it, from `@telekesher/voice` to
  `vorbal-sdk`, and the repository with it. That was a separate decision from
  the hostname: the host moved because the platform moved it, the package
  because the project chose to follow.
- **2026-09-01** `websocket.connected` is delivered again, 200 ms after the
  session is created. The changelog dates the outage 2026-08-21 to 08-30 and
  announced the fix on 08-31, but a live test that day still received nothing;
  it started working on 09-01. `DELETE /v1/sessions/{uuid}` still returns `202`
  without ending the session, and `GET /v1/sessions` still returns each
  WebSocket session twice.
- **2026-08-31** Secure card payments arrived: `payment/card/collect`,
  `payment/cvv/collect` and `payment/charges`. Collection returns opaque
  `card_<uuid>` / `cvv_<uuid>` references and never the digits, so
  `PaymentsResource` only ever moves references. `charge()` sends
  `maxRetries: 0` deliberately - the platform documents a charge timeout as
  `indeterminate` with `retryable: false`, and the first provider attempt
  atomically consumes both references, so an automatic replay is the one retry
  in this library that could take somebody's money twice. Two constraints that
  are invisible from the signatures are in the TSDoc instead: secure collection
  and room membership are mutually exclusive (`409`), and Nedarim takes whole
  shekels, so an amount in agorot must divide by 100.
- **2026-08-30** *Breaking:* recordings became addressable resources.
  `recording/start` is now `POST .../recordings` and returns a
  `recording_uuid`; stop, mask and unmask moved under
  `.../recordings/{recording_uuid}/`. `channels` and `direction` became
  required, so the library sends `mono` and `both` - the values the endpoint
  already applied - the same way `COLLECT_DEFAULTS` handles DTMF. `start()`
  hands back a handle that closes over the uuid, so the common path does not
  thread it by hand. Reading is new: `list()` and `get()`. On 08-29 the media
  URL was renamed `pull_url` to `media_url`, carried through to
  `RecordingHandle.mediaUrl`.
- **2026-08-30** *Breaking:* generated audio moved from `type: "stream"` to
  `type: "push"`, which returns a short-lived ingest target you stream raw
  samples to. `type: "stream"` now means a hosted live AAC stream and rejects a
  `media_format`. `push()`, `pushAudio()` and `uploadPushedAudio()` cover the
  handshake. Push accepts 8, 16, 24 and 48 kHz only - narrower than the
  WebSocket relay - and the rate must be an integer even though the spec types
  it as a string, on both the PCM and the mu-law arm. Finite playback gained
  MP3 alongside WAV, and `silence` became a bare `{ type: "silence" }`.
- **2026-08-30** *Breaking:* room member volume directions `in` and `out`
  became `from_member` and `to_member`. Rejected outright rather than silently
  misread, which is the good kind of breaking change. The volume itself is 1 to
  9; the published OpenAPI claims 0 to 200 for this route, which belongs to room
  *playback* volume instead. `setMemberVolume` now checks both locally.
- **2026-08-30** Rooms accept `voice_activity_events` at creation, sessions
  report `session.held` and `session.resumed` (observed states - there is no
  hold command), and `room/volume` reports through exactly one terminal webhook.
- **2026-08-30** *Breaking:* the WebSocket failure reason
  `relay_precondition_failed` became `connection_precondition_failed`.
- **2026-08-28** SMS: `POST /v1/messages`, plus reads for one message and the
  list. `Idempotency-Key` is required, and omitting it is reported as
  `Idempotency-Key contains invalid characters or exceeds maximum length`, which
  is wrong - the header was absent. The library requires it at the type level so
  that error is unreachable. Sending from a number outside `sms_identities`
  returns `403`.
- **2026-08-24** *Breaking:* the WebSocket events went back to `websocket.*`,
  having become `websocket_relay.*` on 08-19 - a full circle in five days.
  `normaliseEventName` was pointing the wrong way after the reversal, so a
  listener on the current name would never have fired. It now reports
  `websocket.*` and still accepts the retired spelling, because a delivery can
  be in flight across a rename.
- **2026-08-31** *Breaking, and unannounced:* `POST /v1/sessions:connectWebsocket`
  changed body shape. The flat `websocket.media_format` is rejected with
  `The "websocket.media_format.encoding" field is not allowed`; it is now
  `media_format.from_session` and `media_format.to_session`, each chosen
  independently, and a mixed pair is legal. `start_muted` and
  `connection_headers` were added at the same time, the latter being the natural
  place for your own authentication or a correlation id. Found by probing, not
  from the changelog.
- **2026-08-31** *Observed, not announced:* `GET /v1/sessions` returns every
  WebSocket session twice, once under the bare uuid with state `connecting` and
  once under the prefixed uuid with state `answered`, and the bare id `404`s on
  every other route. This is the node-prefix defect showing up in a plain REST
  read rather than in failure webhooks. `sessions.list()` returns the
  addressable rows in `sessions` and the shadow rows in `unaddressable`, so the
  default path cannot hand a caller ids that do not resolve. Two related traps
  are documented: `state: "answered"` on a WebSocket session does not mean the
  platform reached your server, and a `202` from `DELETE /v1/sessions/{uuid}` had
  not ended five sessions sixty seconds later.
- **2026-08-31** `POST /v1/sessions/{uuid}/reject` and `/cancel` refuse an
  inbound call and abandon an outbound dial before answer. Both are on `Call`.
- **2026-08-31** *Breaking:* the error envelope was restandardised on 08-27 and
  the field carrying the human-readable text is now `message`, not `error`.
  `success` is gone. This is the quietest breaking change the platform has
  shipped: nothing throws, `body.error` simply reads `undefined`, so every error
  message degrades to a generic `HTTP 404` and the prose match behind
  `VoiceRouteNotFoundError` stops firing. The library now reads `message` and
  falls back to `error`, in that order, because a shape this platform has moved
  once it may move again.
- **2026-08-31** *Breaking:* a malformed or missing `Authorization` header is now
  `400` with `code: invalid_authorization_header`, while a well-formed header
  with a bad key stays `401 unauthorized`. Left alone, the 400 landed in
  validation handling and told the caller to fix their request body when their
  credentials were the problem. The code is routed to `VoiceAuthError` ahead of
  the status switch, so both arrive as an auth failure.
- **2026-08-31** Only one validation error is returned per response now, naming
  the field: `The "channels" field is required`.
- **2026-08-28** *Breaking:* retry timing moved from a `retry_after` body field
  to the standard `Retry-After` response header, on `429` and `529` alike.
  Silent again: `retry_after` reads `undefined` and every rate limit backs off
  the 1-second default instead of what the platform asked for. `retryAfterSeconds`
  parses both RFC 9110 forms, delta-seconds and HTTP-date, clamps a past date to
  zero, and still falls back to the body field. A `529` now honours the header
  too, where it previously got the library's own backoff guess.
- **2026-08-27** *Breaking:* `GET /api/v1/app/webhook` and `PUT
  /api/v1/app/webhook` were replaced by `GET /api/v1/app` and `PATCH
  /api/v1/app`. The old paths are `404`. The replacement returns the whole
  application document - webhook URL, blocked events, inbound numbers, outbound
  caller ids, SMS identities and the room limits - so the narrow
  webhook-configuration resource became an application-configuration one.

- **2026-08-25** *Breaking, and unannounced:* the seven sidecar-relay routes
  under `/v1/sessions/{uuid}/websocket-relay` were removed. They answer
  `404 No route matches this path`, which is the body a route that never existed
  returns; every other session subroute still answers `Session not found` for a
  fake session id. They disappeared from the OpenAPI between 08-23 and 08-25
  with no changelog entry, and the platform's prose pages still document all
  seven. `/api/v1/...`, `websocket_relay`, `/relay` and a `:attachWebsocket`
  verb form were probed; none exists.

  The methods are kept, because an unannounced removal that contradicts the
  vendor's own documentation reads as a deployment regression rather than a
  decision, and deleting them would make a platform outage into a breaking
  change here. `VoiceRouteNotFoundError` was added so a withdrawn route is
  distinguishable from an expired session - the platform reports both as 404
  with `code: not_found`, differing only in the message. The coverage test now
  carries an explicit exception list that fails if the routes return, so the
  exception cannot outlive its reason. Standalone WebSocket sessions are
  unaffected.
- **2026-08-25** `mulaw` at 8000 Hz is finally accepted, on the fourth
  announcement and after three verified rejections. `sample_rate` must be the
  integer `8000`: the published OpenAPI types it as the string `"8000"`, which
  the gateway rejects.
- **2026-08-25** Relay `pcm_s16le` is wide again: any multiple of 8 kHz from
  8 kHz to 192 kHz, reversing the 08-19 narrowing. Verified at 8000, 48000 and
  192000. `RELAY_SAMPLE_RATES` is exported for a runtime list, and
  `RelaySampleRate` is derived from it.
- **2026-08-19** Correlation moved from `operation_uuid` in the body or query to
  the `Operation-Id` request header. Every command was migrated.
- **2026-08-19** Media assets are gone: playback takes direct WAV URLs, which the
  gateway fetches at the moment it plays them.
- **2026-08-19** Relay `pcm_s16le` narrowed to 8000, 16000 and 24000 Hz.
- **2026-08-23** Relay URLs accept any TCP port from 1 to 65535. The local check
  no longer constrains the port at all: three days earlier it had to be the
  scheme's default, written out explicitly, and a validator still enforcing that
  would reject URLs the platform accepts. Only the scheme, the query string and
  the non-empty path are still checked.
- **2026-08-23** *Announced, not yet enforced:* omitted non-boolean request
  fields will return `400`, and room file playback will require `type: "files"`.
  Verified against the live API on the day of the announcement; the library
  sends all of them regardless.
- **2026-08-23** `mulaw` announced as added for a third time, and still rejected
  by the gateway. See below.
- **2026-08-21** HTTP/2 on the public edge, with HTTP/1.1 still reusable. No
  client change needed.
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
  `handshake_rejected`, `relay_precondition_failed`). Typed as optional, and
  that turned out to be right: seven live `websocket_relay.failed` events
  captured on 2026-08-25 carry `error` and `http_status` and **no `reason` at
  all**, five days after the announcement. The published webhook page also still
  documents the older shape. Treat the field as absent until you see it.
- **2026-08-20** Finite PCM WAV playback starts without reading the whole file
  first, so `playback.started` can arrive sooner on large or slow sources.
- **2026-08-19 / 08-21 / 08-23** `mulaw` was typed but not usable. Announced as
  available, walked back to "coming soon", then announced as added again. The
  gateway rejected it on all three days, verified each time. It was kept in the
  union so that enabling it later would not be a breaking change, which is
  exactly what happened on 08-25. Still the single best reason in this file to
  probe the live API rather than trust the changelog - and now cuts both ways,
  since the OpenAPI is currently wrong about `sample_rate` in the other
  direction.

[Unreleased]: https://github.com/abaye123/vorbal-sdk/commits/master
