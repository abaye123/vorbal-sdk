# Webhooks

Your webhook endpoint is not a notification feed. It is the return channel for
every command you send, and it is a public URL that drives a phone line. Both
facts shape how it has to be built.

---

## The five steps, in order

```
1. verify the Ed25519 signature over the raw bytes
2. parse the JSON, only now that the bytes are trusted
3. require the signed `aud` to match this application
4. claim the delivery so it is handled exactly once
5. dispatch
```

`WebhookHandler` does all five. If you write your own, keep the order: each step
depends on the one before it being true.

---

## Step 1: the signature covers exact bytes

The signing input is:

```
<webhook-id>.<webhook-timestamp>.<raw-body>
```

Literal `.` separators, and the body exactly as received.

This is why `express.raw({ type: 'application/json' })` is required rather than
recommended. `express.json()` parses the body and throws the original bytes
away. Re-serialising gives you a JSON document with the same meaning but
different whitespace, key order or escaping, and the signature will not match.

The Fastify adapter installs a content-type parser that keeps the raw bytes on
`request.rawBody` while still giving Fastify a parsed body, so both work.

Both adapters answer `500` with an explicit message when the raw body is missing,
rather than failing verification with a confusing `400`. The failure mode of a
misconfigured body parser is otherwise indistinguishable from an attack.

### Keys

Public keys come from an unauthenticated endpoint:

```
GET /.well-known/webhook-public-keys
```

They are Ed25519, cached for ten minutes, and there can be several at once so
that rotation does not break in-flight deliveries. The verifier tries each and
accepts any match.

### The dotted id

The Standard Webhooks spec discourages a `.` inside `webhook-id`, and the
platform emits ids that contain one, particularly for relay events. Rejecting
them drops real events.

The library accepts them and sets `unusualId: true`. This is safe: the rule
exists so the signing input can be *parsed* unambiguously, and this code never
parses it. It rebuilds the input from the received header values and verifies
the signature over the result.

---

## Step 3: `aud` is not optional

This is the one step people skip, and the one that matters most.

**Verification keys are shared across the entire cluster.** They are not per
application. A delivery addressed to somebody else's application carries a
perfectly valid signature by the same keys as yours.

Without an `aud` check, any other tenant's traffic - or a replay of it aimed at
your endpoint - verifies successfully and gets dispatched into your call flow.
The claim is inside the signed payload, so it cannot be altered.

```ts
// This is the whole check, and it is done for you
if (payload.aud !== appUuid) reject()
```

That is why `appUuid` is a required option on the handler. There is no default
and no way to omit it.

---

## Step 4: exactly once

Deliveries are retried. The same `Webhook-Id` can arrive several times, and the
retry is indistinguishable from the original apart from that id.

A dedup store claims each id before the event is dispatched:

| Result | Meaning |
|---|---|
| `claimed` | first time, go ahead |
| `in_progress` | another worker holds the lease right now |
| `duplicate` | already completed |

`in_progress` produces `425 Too Early` with a `Retry-After` header. That is a
deliberate answer, not a failure: it tells the platform to redeliver shortly,
which is exactly right when the first attempt is still being processed and might
yet fail.

The default store is in memory, which is correct for one instance and wrong for
several. See [Multiple instances](./multi-instance.md).

---

## What to answer

| Status | When | Platform's reaction |
|---|---|---|
| `200` | verified, deduplicated, dispatched | done |
| `400` | verification failed | no retry |
| `425` | a lease is held elsewhere | retry shortly |
| `5xx` | your handler threw | retry with backoff |

Returning `200` to a delivery you did not actually process throws it away
permanently. Prefer letting an exception surface as `5xx`: a retry is nearly
always better than a lost event.

`onRejected` receives every rejection with a reason, which is worth logging.
A sudden run of `signature_mismatch` is either a rotation you have not picked up
or someone probing the endpoint, and both are worth knowing about.

---

## Timestamps and replay

Deliveries more than five minutes away from now are rejected as
`stale_timestamp`. That bounds the replay window; deduplication closes it.

Both matter. The timestamp check alone lets a captured delivery be replayed
within five minutes; the dedup store alone lets an old delivery through if its id
has aged out.

---

## Retry window, and what it means for downtime

The platform retries a failed delivery for roughly five minutes. Past that, the
event is gone.

So an outage shorter than five minutes is self-healing, and a longer one is not.
After a longer one, ask the API what is still live rather than assuming your
event stream was complete:

```ts
for (const session of await voice.reconcile()) {
  // a call that outlived the process
}
```

---

## A complete endpoint

```ts
import express from 'express'
import { VoiceClient, EventRouter } from '@abaye123/vorbal-sdk'
import { expressWebhooks } from '@abaye123/vorbal-sdk/express'

const events = new EventRouter()
const voice = new VoiceClient({ appUuid, apiKey, events })

const app = express()

app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),
  expressWebhooks({
    appUuid,
    router: events,
    onRejected: (info) => logger.warn(info, 'webhook rejected'),
  }),
)
```

Fastify is the same shape:

```ts
import { fastifyWebhooks } from '@abaye123/vorbal-sdk/fastify'

await app.register(fastifyWebhooks, {
  path: '/webhooks/voice',
  appUuid,
  router: events,
})
```

---

## `skipVerification`

It exists for testing against a fake gateway. Leaving it on in production makes
the endpoint forgeable by anyone who knows the URL, and the URL is not a secret:
you registered it with the platform.

If verification is failing, the cause is nearly always the raw body. Check that
first.

---

## Related

- [Async commands](./async-commands.md) - what these events are actually for
- [Multiple instances](./multi-instance.md) - shared dedup and event fan-out
- [Pitfalls](../pitfalls.md) - "Webhook security has a required order"
