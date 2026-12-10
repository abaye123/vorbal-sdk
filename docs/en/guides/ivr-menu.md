# Guide: an IVR menu

A complete menu that answers, offers three options, and routes on the digit
pressed. The full source is [`examples/ivr-menu.ts`](https://github.com/abaye123/vorbal-sdk/blob/main/examples/ivr-menu.ts)
and it compiles as part of the build, so it cannot drift from the API.

This page walks through it and explains the parts that are decisions rather than
boilerplate.

```bash
npx tsx examples/ivr-menu.ts
```

---

## The scaffolding

```ts
const events = new EventRouter()
const voice = new VoiceClient({ appUuid: APP_UUID, apiKey: API_KEY, events })

const app = express()
app.post(
  '/webhooks/voice',
  express.raw({ type: 'application/json' }),
  expressWebhooks({ appUuid: APP_UUID, router: events }),
)
```

Three things are load-bearing here:

- `events` passed to the client is what lets `await call.answer()` resolve
- `express.raw` preserves the bytes the signature covers
- the same router instance appears in both places

Get one of these wrong and the symptom is the same: everything hangs. See
[Webhooks](../concepts/webhooks.md).

---

## Do not await the call flow inside the handler

```ts
events.on('session.created', (event) => {
  void handleCall(event.sessionUuid).catch((error) => {
    console.error(`Call ${event.sessionUuid} failed:`, error.message)
  })
})
```

`void`, deliberately.

The webhook handler has to return promptly. `handleCall` is a whole conversation
that might last minutes; awaiting it inside the listener would leave the platform
holding an open HTTP request for the duration, and it would eventually time out
and redeliver, starting the conversation a second time.

The `.catch` is not optional either. An unhandled rejection in a detached promise
takes the process down on modern Node.

---

## Answer before you speak

```ts
await call.answer()
await call.play([audio('welcome')])
```

`answer()` resolves on `session.established` (named `session.answered` before
2026-11-05), which is a real SIP 200 OK. Playing
before that plays into a ringing call, and the caller hears nothing.

This is the whole argument for layer 2 in one line. The layer 1 equivalent is
`sessions.answer()` returning `202`, which tells you the request was accepted and
nothing about whether the call is up.

---

## The menu itself

```ts
const choice = await call.gather({
  promptFiles: [audio('menu')],
  minDigits: 1,
  maxDigits: 1,
  regex: '^[123]$',
  firstDigitTimeoutMs: 6000,
  retries: 2,
  onInvalid: [audio('not-an-option')],
  onNoInput: [audio('still-there')],
})
```

**`regex` rejects at the platform.** `^[123]$` means a `4` comes back as
`status: 'invalid'` rather than as a successful collection you then have to
validate yourself. RE2 syntax, no whitespace, 256 characters maximum.

**`retries` is the library, not the platform.** The platform never retries a
collection on its own. `gather()` runs the loop for you, and the distinction
matters when you are reading the API docs and wondering where the retry setting
went.

**`onInvalid` and `onNoInput` are prepended, not played separately.** This is
worth understanding, because doing it the obvious way silently fails:

```ts
// Broken. The caller never hears this.
await call.play([audio('not-an-option')])
await call.gather({ promptFiles: [audio('menu')] })
```

A new playback replaces the running one, so the collection's own prompt cuts off
the apology the instant it starts. `gather()` instead builds
`[...retryPrompt, ...promptFiles]` into one playlist for the next round.

**Separate prompts for separate failures.** A caller who pressed `4` and a caller
who pressed nothing need different things said to them. Collapsing both into one
"please try again" is the most common way an IVR ends up feeling broken.

---

## Branching on the outcome

```ts
if (choice.status !== 'success') {
  await call.play([audio('goodbye')])
  await call.hangup()
  return
}
```

After the retries are exhausted, `status` is whatever the last attempt produced.
Hanging up politely is better than looping forever: a caller who has failed three
times is usually not going to succeed on the fourth, and an IVR that will not let
go is worse than one that gives up.

---

## Option 2: taking a message

```ts
const recording = await call.record({
  enableVoiceActivityEvents: true,
  voiceActivity: { sensitivity: 50, speechDurationMs: 200, silenceDurationMs: 2500 },
})
```

Voice activity events are what make this a voicemail rather than a fixed-length
recording. The example arms a timer on `recording.speech.ended` and cancels it on
`recording.speech.started`, so a caller who pauses to think is not cut off, but
one who has finished is.

There is also an absolute cap:

```ts
await Promise.race([
  recording.stop(),
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error('too long')), 120_000)),
])
```

Both listeners and the timer are cleaned up in `.finally`. Listener leaks in a
long-running voice application are subtle: nothing breaks, memory just grows, and
every event does more work than it should.

The recording URL is signed and expires. Download anything you want to keep. See
[Voicemail](./voicemail.md) for the full treatment.

---

## Option 3: transferring to a human

```ts
const { roomId } = await voice.rooms.create()
await voice.rooms.addMember(roomId, callerSession)

const { sessionUuid: agentSession } = await voice.sessions.dial({
  to: AGENT_NUMBER,
  from: CALLER_ID,
  ringTimeoutSec: 30,
  maxDurationSec: 3600,
})
```

**Why a room and not a direct transfer.** A room keeps both legs under your
control. You can mute either side, adjust volumes independently, record the mix,
or remove one party and keep the other. A direct bridge hands the call away.

**The caller joins first.** They are already on the line; putting them in the
room before dialling means there is somewhere for the audio to go the moment the
agent answers.

**`ringTimeoutSec` starts at admission, not at first ring.** Call setup eats part
of the budget, so 30 seconds is fewer rings than you would expect. Allow more
than feels necessary.

Then wait for the agent, with a fallback:

```ts
try {
  await events.waitFor({
    sessionUuid: agentSession,
    resolveOn: ['session.established'],
    rejectOn: ['session.ended'],
    timeoutMs: 45_000,
  }).promise

  await voice.rooms.addMember(roomId, agentSession)
  await playHoldMusic(roomId)
} catch {
  await voice.call(callerSession).play([audio('no-agent-available')])
  await voice.call(callerSession).hangup()
  await voice.rooms.delete(roomId)
}
```

`rejectOn: ['session.ended']` is what turns "the agent declined" into an
immediate branch instead of a 45-second wait. `session.ended` belongs in
`rejectOn` on nearly every wait you write.

The `catch` covers declined, busy, unreachable and timed out with one path,
because from the caller's point of view they are the same event. Cleaning up the
room matters: rooms count against a per-app cap, and the slot frees only when
deletion completes.

Room playback stopped looping on 2026-11-02, so the hold music repeats itself by
starting a new pass each time one completes:

```ts
async function playHoldMusic(roomId: string) {
  const source = { type: 'files' as const, urls: [audio('hold-music')] }
  const stop = events.on('room.playback.ended', (event) => {
    if (event.roomId !== roomId || event.reason !== 'completed') return
    // Fails once the room is gone, which is the signal to stop.
    voice.rooms.playbackPlay(roomId, source).catch(() => stop())
  })
  await voice.rooms.playbackPlay(roomId, source)
}
```

The listener goes in before the first request, and `reason: 'completed'` is what
keeps a deliberate stop from restarting the music.

---

## Reconciling on boot

```ts
const active = await voice.reconcile()
if (active.length) console.log(`Resuming with ${active.length} live call(s)`)
```

A restart drops every pending `await`, but not the calls themselves. Webhook
delivery is retried for about five minutes; after a longer outage, this is how
you find out what is still up.

What to do with them is application-specific. Playing an apology and hanging up
is often more honest than pretending the flow survived.

---

## Where to go next

- [Voicemail](./voicemail.md) - silence detection and storage, properly
- [Outbound](./outbound.md) - dialling out and which failures deserve a retry
- [Rooms](./rooms.md) - conferences, volumes, recording the mix
- [Pitfalls](../pitfalls.md)
