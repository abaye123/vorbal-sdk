# @telekesher/voice

Typed Node client for the Voice Platform telephony API.

[עברית](./README.he.md) · [Documentation](./docs/en/) · [תיעוד בעברית](./docs/he/)

```bash
npm install @telekesher/voice
```

Node 20 or newer. No runtime dependencies: `fetch` and `node:crypto` are built in.

---

## Two layers

**Layer 1** maps one to one onto the HTTP API. No magic, full control.

```ts
import { VoiceClient } from '@telekesher/voice'

const voice = new VoiceClient({ appUuid, apiKey })

await voice.sessions.answer(sessionUuid)
await voice.playback.play(sessionUuid, { type: 'files', urls: ['https://cdn.example.com/hello.wav'] })
```

**Layer 2** waits for the real outcome, which arrives as a webhook rather than
in the HTTP response.

```ts
const call = voice.call(sessionUuid)

await call.answer()          // resolves on session.answered
await call.play([greeting])  // resolves on playback.stopped

const result = await call.gather({
  promptFiles: [menu],
  minDigits: 4, maxDigits: 4,
  regex: '^[0-9]{4}$',
  retries: 2,
  onInvalid: [invalidPin],
})

if (result.status === 'success') console.log(result.digits)
await call.hangup()
```

---

## Wiring, and why it is explicit

Layer 2 needs webhooks, and a library cannot receive them for you. Connect your
endpoint to an `EventRouter` and hand the same router to the client:

```ts
import express from 'express'
import { VoiceClient, EventRouter } from '@telekesher/voice'
import { expressWebhooks } from '@telekesher/voice/express'

const events = new EventRouter()
const voice = new VoiceClient({ appUuid, apiKey, events })

const app = express()
app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),   // required
  expressWebhooks({ appUuid, router: events }),
)
```

`express.raw()` is not optional. Signatures cover the exact bytes received, and
`express.json()` discards them; re-encoding can reorder keys or change escaping
and a valid signature then fails.

Without a router, awaiting methods throw an error that shows this snippet
rather than hanging until timeout.

---

## What the library handles for you

**The command/event race.** Every awaiting method registers its listener before
dispatching the command. The platform can emit a terminal event before the
command's HTTP response has been read, so registering afterwards loses the race
intermittently, under load, in production.

**Webhook security, in the documented order.** Verify the Ed25519 signature over
the raw bytes, parse only once trusted, require the signed `aud` to match your
application, claim the delivery for exactly-once processing, then dispatch.
The `aud` check matters: verification keys are shared across the cluster, so a
valid delivery addressed to another application would otherwise pass.

**Correlation and retries.** `Operation-Id` on every command, `Idempotency-Key`
on every mutation with byte-identical retries, and `429` handling that honours
the platform's `retry_after`.

**Sharp edges, encoded in the types.**

| Edge | What the library does |
|---|---|
| `seek_ms` is relative, and zero jumps forward one second | Only `seekForward()` / `seekBack()`; zero is rejected |
| A new playback replaces the active one | No stop-first dance; documented on the method |
| Relay audio profiles | `pcm_s16le` at 8/16/24 kHz, as a union. `mulaw` is typed but the gateway rejects it |
| Two different volume scales | `MemberVolume` (1-9) and room playback volume (0-200) are separate |
| Relay URL must be `wss://host:443/path` | Checked locally, before the platform rejects it |
| DTMF collection is single-shot | `gather()` owns the retry loop the platform expects of you |

---

## Errors

Typed by the platform's stable `code`, never by the message text, which the
docs say may change without notice.

```ts
import { VoiceRateLimitError, VoiceRoomFullError } from '@telekesher/voice'

try {
  await voice.rooms.addMember(roomId, sessionUuid)
} catch (error) {
  if (error instanceof VoiceRoomFullError) {
    // A count cap, not a rate limit: there is no retry_after. Free a slot.
  } else if (error instanceof VoiceRateLimitError) {
    await sleep(error.retryAfter * 1000)
  }
}
```

---

## Restarts

A pending `await` is a promise in process memory. It does not survive a restart,
and no adapter changes that. What does survive:

- **Control over live calls.** A session UUID is all you need to keep commanding
  one. `voice.reconcile()` lists the calls the platform still considers live,
  which the docs ask you to do after any outage longer than the five-minute
  webhook delivery window.
- **Deduplication**, when backed by Redis rather than memory.

For flows that must survive restarts, use listeners plus your own persisted
state rather than a chain of awaits.

---

## Running across several instances

Default behaviour is correct for a single process. With more than one, the
command may be issued by instance A while the delivery lands on instance B:

```ts
import { createClient } from 'redis'
import { RedisEventTransport, RedisDedupStore } from '@telekesher/voice/redis'

const redis = createClient(); await redis.connect()

const events = new EventRouter({ transport: new RedisEventTransport({ client: redis }) })
expressWebhooks({ appUuid, router: events, dedup: new RedisDedupStore({ client: redis }) })
```

---

## Development

```bash
npm run build            # ESM + CJS + types
npm test                 # 116 tests
npm run test:coverage    # the same, with a v8 report and a floor
npm run typecheck
npm run lint             # oxlint
npm run format:check     # prettier
npm run check:contract   # fails if the published API drifted from the snapshot
npm run docs:dev         # the bilingual site, with the API reference regenerated
npm run docs:build
```

### Reading the documentation

The pages under `docs/` are plain Markdown and read fine on GitHub. For the
searchable site with the generated API reference:

```bash
npm run docs:dev         # localhost:5173
npm run docs:build && npm run docs:preview
```

The site is not published anywhere while this repository is private. CI builds
it on every push and keeps it as a downloadable `docs-site` artifact.

---

`check:contract` exists because this contract moves quickly. Within two days of
writing this library the media-asset endpoints were replaced by plain URLs, and
the correlation id moved from the request body to a header. Both were breaking.
