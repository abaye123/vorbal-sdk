# Async commands

Everything else in this library is a consequence of one design decision in the
platform: **a command's HTTP response tells you the command was accepted, not
what happened.**

Understanding that fully is the difference between code that works and code that
appears to work.

---

## The shape of a command

```
POST /v1/sessions/{uuid}/answer
Authorization: Bearer <app-uuid>:<api-key>
Operation-UUID: 9c4b...             <- your correlation id
                                     (no body at all for this command)

202 Accepted
{ "operation_uuid": "9c4b..." }
```

Then, some time later, at your webhook endpoint:

```json
{ "event": "session.established", "session_uuid": "...", "operation_uuid": "9c4b..." }
```

The `202` means the gateway validated your request and queued the work. Between
that and the webhook, the command can still fail: the callee can hang up, an
audio file can turn out to be unreachable, the session can end.

---

## Why the correlation id matters

A busy call has several commands in flight. `playback.stopped` on its own does
not tell you *which* playback stopped. The `Operation-UUID` you sent comes back as
`operation_uuid` on the event, and that is the only reliable link.

Two rules follow:

- **Send it on every command.** The library generates one per command
  automatically; you only pass your own when you have a reason.
- **It is a request header, not a body field.** This changed on 2026-08-19.
  Sending `operation_uuid` in the body now fails with a flat
  `400 Invalid request body` that does not name the offending field.

Not every event carries one. `session.established` and `session.ended` describe the
call rather than a command, so they are correlated by session UUID instead. The
router handles both.

---

## Doing this by hand

```ts
const operationId = crypto.randomUUID()

const done = new Promise((resolve) => {
  events.on('playback.stopped', (event) => {
    if (event.operationUuid === operationId) resolve(event)
  })
})

await voice.playback.play(uuid, { type: 'files', urls: [file] }, { operationId })
await done
```

That is roughly forty lines once you add timeouts, failure events, and cleanup so
the listener does not leak. Multiply by every command in an IVR flow.

---

## Doing this with layer 2

```ts
await voice.call(uuid).play([file])
```

Same thing. `play()` resolves on `playback.stopped`, rejects on
`playback.failed` or `session.ended`, times out, and removes its listener.

---

## The ordering rule

There is a real race here, and it is the reason `runCommand()` exists.

The platform can emit the terminal event **before your process finishes reading
the HTTP response to the command**. Code written in the obvious order:

```ts
// Wrong. Works in testing, drops events under load.
const { operationUuid } = await voice.playback.play(...)
await waitFor('playback.stopped', operationUuid)
```

registers its listener after the event may already have arrived and been
discarded.

`runCommand()` inverts it: register the wait, then dispatch.

```ts
await router.runCommand(
  (operationId) => voice.playback.play(uuid, source, { operationId }),
  { resolveOn: ['playback.stopped'], rejectOn: ['playback.failed', 'session.ended'] },
)
```

The callback receives the id the router already registered, so there is no
window in which an event can arrive unclaimed. Every layer 2 method is built on
this. If you build your own correlation, keep the same order.

---

## What a wait resolves, rejects and times out on

| | Behaviour |
|---|---|
| resolves | the first event in `resolveOn` carrying a matching id |
| rejects | any event in `rejectOn`, most often `session.ended` |
| times out | after `timeoutMs`, with the command name in the message |

`session.ended` belongs in `rejectOn` on nearly every wait. Without it, a caller
hanging up mid-prompt leaves a promise pending until the timeout, and the rest of
your flow keeps sending commands to a call that no longer exists.

---

## Idempotency is a separate concern

`Operation-UUID` correlates a command with its outcome. `Idempotency-Key` stops a
retried request from being executed twice. They are different headers with
different jobs and both can be present.

The transport serialises the body once and reuses those exact bytes across
retries, because an idempotency key binds to the bytes it was first seen with. A
re-serialised body with keys in a different order is a different request.

---

## What survives a restart

Nothing that is waiting. Every pending promise lives in memory, and a restart
rejects them all.

Control does survive: a session UUID is all you need to keep commanding a call,
and the call itself does not care that your process was replaced. After an outage
longer than the roughly five-minute webhook retry window, ask the platform what
is still live:

```ts
const live = await voice.reconcile()
```

See [Multiple instances](./multi-instance.md) for what changes when there is more
than one process.

---

## Related

- [Webhooks](./webhooks.md) - how those events are verified before they are trusted
- [Pitfalls](../pitfalls.md) - "The 202 does not mean it worked" and its neighbours
