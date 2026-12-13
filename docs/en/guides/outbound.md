# Guide: outbound calls

Dialling out inverts the model. Inbound, the platform tells you a call exists.
Outbound, you create one and then have to work out whether it went anywhere.

---

## Placing the call

```ts
const { sessionUuid } = await voice.sessions.dial({
  to: '+972501234567',
  from: '+97239999999',       // must be on your caller-ID allow-list
  ringTimeoutSec: 30,
  maxDurationSec: 600,
})
```

This returns as soon as the dial is admitted. The phone has not rung yet.

`from` has to be on the application's allow-list. A number that is not is
rejected with `403` immediately, which is one of the few synchronous failures in
this API - so a configuration mistake surfaces at once rather than as a silent
non-delivery.

---

## `ringTimeoutSec` is measured from admission

Not from the first ring. Call setup - routing, carrier handoff, the callee's
network locating the handset - happens inside that budget.

So `ringTimeoutSec: 20` gives the callee noticeably fewer than 20 seconds of
actual ringing, and how many fewer depends on the carrier and the destination.
Allow more than feels necessary: 30 seconds is a reasonable floor for a mobile,
and international destinations want more.

`maxDurationSec` is a post-answer cap on the whole call. It is a safety net
against a call that never hangs up, not a business rule.

---

## Following the call

Three events tell the story:

```ts
const wait = events.waitFor({
  sessionUuid,
  resolveOn: ['session.established'],
  rejectOn: ['session.ended'],
  timeoutMs: (30 + 15) * 1000,     // ring timeout plus setup headroom
})

try {
  await wait.promise
  // Answered. The call is live.
} catch (error) {
  // Not answered, and `error` carries why.
}
```

`session.ringing_started` sits between them and is useful for a dashboard, but
you rarely need to branch on it.

`rejectOn: ['session.ended']` is what makes a declined call an immediate branch
instead of a full timeout wait. Without it you sit there for 45 seconds after the
callee has already pressed decline.

The `timeoutMs` is a backstop for the case where no event arrives at all. Set it
above `ringTimeoutSec` plus setup, or it fires while the phone is still ringing.

---

## Not every failure deserves a retry

`session.ended` carries `hangupCause`, and this is the field to branch on.
`hangupDescription` is human-readable and explicitly subject to change.

```ts
import { HANGUP_CAUSES, type HangupCause } from '@abaye123/vorbal-sdk'
```

| Cause | Retry? | Why |
|---|---|---|
| `completed` | n/a | the call happened |
| `busy` | later | genuinely busy, try in a few minutes |
| `rejected` | **no** | they pressed decline. Calling straight back is harassment |
| `not_answered` | later | nobody picked up |
| `timeout` | later | ring timeout elapsed |
| `invalid_number` | **no** | it will never work. Fix the data |
| `cancelled` | n/a | you cancelled it |
| `carrier_congested` | **yes, soon** | transient network congestion, retry-safe |
| `carrier_unreachable` | **no** | permanent carrier or configuration fault |
| `failed` | with care | unspecified. Treat as a bounded retry |

The two that look alike and are opposite:

- **`carrier_congested`** is transient. The carrier is momentarily overloaded.
  Backing off a few seconds and retrying is exactly right.
- **`carrier_unreachable`** is permanent. Routing to that destination is broken
  or not configured. Retrying achieves nothing except burning your rate limit,
  and it is a signal worth alerting on rather than absorbing.

Treat anything you do not recognise as `failed`. `HangupCause` is deliberately
widened with `(string & {})` so a newly added cause flows through your code
instead of breaking the build - which means your `default` branch has to be safe.

```ts
function shouldRetry(cause: HangupCause): boolean {
  switch (cause) {
    case 'carrier_congested':
      return true
    case 'busy':
    case 'not_answered':
    case 'timeout':
      return true            // but with a much longer delay
    case 'rejected':
    case 'invalid_number':
    case 'carrier_unreachable':
      return false
    default:
      return false           // unknown causes do not get retried blindly
  }
}
```

`answered: false` on the event distinguishes "never connected" from "connected
and then ended", and `durationSeconds` is zero for anything pre-answer.

---

## Doing something once they pick up

The obvious mistake:

```ts
// Wrong. The first second of your message is lost.
await wait.promise
await voice.call(sessionUuid).play([announcement])
```

There is real audio latency between the SIP answer and the callee actually
holding the phone to their ear, particularly on mobile. A short lead-in fixes it:

```ts
await wait.promise
await voice.call(sessionUuid).play([audio('chime'), announcement])
```

Answering machines are the other half of this problem. The platform has no
machine detection, so a voicemail greeting looks exactly like a person to your
code. If it matters, the practical options are to require a keypress before
delivering anything:

```ts
const confirm = await voice.call(sessionUuid).gather({
  promptFiles: [audio('press-1-to-hear-this-message')],
  minDigits: 1,
  maxDigits: 1,
  regex: '^1$',
  firstDigitTimeoutMs: 8000,
  retries: 1,
})

if (confirm.status !== 'success') {
  await voice.call(sessionUuid).hangup()
  return
}
```

An answering machine never presses 1. This also gives you a delivery receipt,
which is often what you actually wanted.

---

## Campaigns

Two limits shape any bulk dialling:

- **Rate limits are per command.** Dialling has its own bucket. A `429` carries
  a `Retry-After` header, which the transport honours automatically - so a burst
  does not fail, it slows down.
- **Count caps are not rate limits.** Concurrent-call and room caps are separate
  from request rates. Staying under the rate limit does not stop you hitting the
  concurrency cap.

Pace the campaign against concurrency, not against the request rate:

```ts
const IN_FLIGHT = 10
const live = new Set<string>()

async function dialNext(number: string) {
  const { sessionUuid } = await voice.sessions.dial({ ... })
  live.add(sessionUuid)

  events.on('session.ended', (event) => {
    if (event.sessionUuid === sessionUuid) live.delete(sessionUuid)
  })
}
```

A real campaign wants that state in a database rather than a `Set`, since a
restart drops it. See [Multiple instances](../concepts/multi-instance.md).

---

## Cancelling a call in progress

```ts
await voice.sessions.hangup(sessionUuid)
```

Works before answer too, which cancels the dial. The resulting `session.ended`
carries `hangupCause: 'cancelled'`, so your own cancellations are distinguishable
from the callee's actions in reporting.

---

## Related

- [IVR menu](./ivr-menu.md) - `transferToAgent` is an outbound call inside an inbound flow
- [Rooms](./rooms.md) - bridging the two legs
- [Async commands](../concepts/async-commands.md)
