# Multiple instances

One process needs nothing extra. The moment a second one serves the same webhook
URL, two things break quietly.

---

## What actually breaks

### 1. The webhook lands on the wrong instance

Your load balancer sends each delivery to whichever instance is free. The command
was issued by instance A, and `playback.stopped` arrives at instance B.

A has a promise waiting that will never settle. B receives an event nobody is
waiting for and drops it.

This is not rare or load-dependent. With two instances it is roughly half of all
outcomes.

### 2. The same delivery is handled twice

Retries and at-least-once delivery mean the same `Webhook-Id` can arrive more
than once. An in-memory dedup store is per process, so instance B has never seen
the id that instance A already handled.

Handled twice means the caller hears the greeting twice, or the recording starts
twice, or your business logic runs twice.

---

## The fix, in two pieces

```ts
import { createClient } from 'redis'
import { VoiceClient, EventRouter } from '@abaye123/vorbal-sdk'
import { RedisEventTransport, RedisDedupStore } from '@abaye123/vorbal-sdk/redis'

const client = createClient({ url: process.env.REDIS_URL })
await client.connect()

const events = new EventRouter({
  transport: new RedisEventTransport({ client }),
})

const voice = new VoiceClient({ appUuid, apiKey, events })

app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),
  expressWebhooks({
    appUuid,
    router: events,
    dedup: new RedisDedupStore({ client }),
  }),
)
```

The two pieces solve different problems and are independently useful.

---

## The transport: pub/sub, deliberately

`RedisEventTransport` publishes every verified event to a channel and every
instance subscribes. The event reaches the instance that is waiting, whichever
one received the HTTP delivery.

**Why pub/sub and not a durable queue.** A wait is short lived and tied to a
process. If the process holding it is gone, there is nobody left to deliver to,
and a durable queue would faithfully store a message no one can act on. The cost
would be real and the benefit imaginary.

Durability is genuinely needed for deduplication, and that is a separate store.

Redis puts a subscribed connection into a mode where it cannot issue other
commands, so publishing and subscribing need two connections. The adapter calls
`client.duplicate()` for you, or takes an explicit `subscriber`.

Instances see their own published events too. That is intended: it keeps the
delivery path identical everywhere, so a bug cannot hide on the local path.

---

## The dedup store: leases, not flags

A boolean "seen" flag has a gap. Set it before processing and a crash mid-handler
loses the event permanently. Set it after, and two instances processing
concurrently both find it unset.

`RedisDedupStore` uses a lease:

| Call | Redis operation | Result |
|---|---|---|
| `claim()` | `SET NX EX <lease>` | `claimed` if won |
| `claim()` when held | `GET` returns `pending` | `in_progress` |
| `claim()` after done | `GET` returns `done` | `duplicate` |
| `complete()` | `SET EX <ttl>` | remembered for 24 h |
| `release()` | `DEL` | claim dropped, a retry may take it |

`SET NX` is atomic, so exactly one worker wins the race.

`in_progress` becomes `425 Too Early` with a `Retry-After` header. That is the
documented answer, and it is the right one: the first attempt might still fail,
and the platform should come back rather than assume success.

Two settings to think about:

- **`leaseSeconds`** (default 60) must exceed your slowest handler. Too short and
  a second instance takes over work that is still running. If a handler waits for
  a caller to finish speaking, this needs to be generous.
- **`ttlSeconds`** (default 24 h) is how long a completed delivery is remembered.
  The platform's docs ask for 24 hours. Shorter, and a late retry is processed
  again.

---

## What survives a restart, and what does not

| | Survives |
|---|---|
| The call itself | yes, it does not care about your process |
| Control over the call | yes, the session UUID is enough |
| Deduplication state | yes, with Redis |
| Pending waits | **no** |
| `onDigit` and other listeners | **no** |

So a restart does not drop calls, but it does drop every promise mid-flight. On
boot, do not assume the event stream was continuous. Webhook delivery is retried
for about five minutes; anything older is gone:

```ts
for (const session of await voice.reconcile()) {
  // still live: decide whether to resume it or hang up cleanly
}
```

`reconcile()` queries the states that mean "still live" - `answered`, `ringing`,
`early_media` and `connecting` - and returns the union.

---

## Does Redis mean the library "remembers" calls across a restart?

Partly, and it is worth being precise, because the honest answer is narrower than
it sounds.

**Yes:** deduplication survives, so a redelivery arriving after a restart is
still recognised as a duplicate. That is the durable part, and it is the part
that would otherwise cause visible double handling.

**No:** a promise that was waiting does not come back. It cannot: it was a
continuation inside a process that no longer exists, and nothing serialisable
describes "the rest of that function".

**Also yes, in the way that matters most:** control over the call never depended
on memory in the first place. A session UUID is enough to keep commanding a call.
Keep the UUIDs you care about in your own storage, and after a restart you can
pick a call back up - just not the specific `await` that was in flight.

If you want a flow to genuinely survive restarts, model it as a state machine
whose state lives in your database, and drive transitions from events. That is
outside what this library does, and Redis here is not a substitute for it.

---

## A checklist before adding a second instance

- [ ] `RedisEventTransport` on the router
- [ ] `RedisDedupStore` on the handler
- [ ] `leaseSeconds` longer than your slowest handler
- [ ] Both connections come from the same Redis, and no instance is pointed at a
      different one
- [ ] `reconcile()` on boot
- [ ] `client.close()` and `voice.close()` on shutdown

---

## Related

- [Webhooks](./webhooks.md) - where the dedup store is used
- [Async commands](./async-commands.md) - why waits are in memory in the first place
