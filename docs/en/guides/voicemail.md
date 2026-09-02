# Guide: voicemail

Recording a message sounds simple and has three sharp edges: knowing when the
caller has finished, getting the audio before the URL expires, and not leaking
listeners on a long call.

---

## The shape of it

```ts
const call = voice.call(sessionUuid)

await call.answer()
await call.play([audio('leave-a-message-after-the-tone'), audio('beep')])

const rec = await call.record({
  enableVoiceActivityEvents: true,
  voiceActivity: {
    sensitivity: 50,
    speechDurationMs: 200,
    silenceDurationMs: 2500,
  },
})

const finished = await waitForCallerToFinish(rec, sessionUuid)

await download(finished.mediaUrl, `./messages/${finished.recordingUuid}.wav`)
await call.play([audio('message-saved')])
await call.hangup()
```

`record()` resolves on `recording.became_available`, not on the `202`. That
matters: by the time it returns, `mediaUrl` is guaranteed to be fetchable rather
than a URL that exists but is not backed by anything yet.

The handle it returns:

```ts
{
  recordingUuid: string
  mediaUrl: string        // everything so far, fetchable while recording continues
  liveUrl?: string       // a live tail that joins at the current position
  expiresAt: string
  stop(): Promise<RecordingEndedEvent>
  mask(): Promise<void>
  unmask(): Promise<void>
}
```

---

## Knowing when the caller has finished

This is the actual problem. A fixed 30-second recording gives you 25 seconds of
silence from brief callers and cuts off long ones mid-sentence.

Voice activity events solve it, and the settings are worth understanding:

| Setting | Meaning | Voicemail value |
|---|---|---|
| `sensitivity` | 25 noisy, 50 ordinary, 75 quiet | `50` |
| `speechDurationMs` | continuous speech before `speech.started` | `200` |
| `silenceDurationMs` | continuous silence before `speech.ended` | `2000`-`3000` |

`silenceDurationMs` is the one that defines the experience. Below about 1500 ms
you cut people off when they pause to think. Above about 4000 ms the caller
starts wondering whether the system is still there.

Note the platform fires `recording.speech.ended` after that silence has elapsed.
Adding your own timer on top of it, as below, means the total wait is the sum of
both. Pick one place to hold the delay and keep the other short.

```ts
function waitForCallerToFinish(rec: RecordingHandle, sessionUuid: string) {
  let silenceTimer: ReturnType<typeof setTimeout> | undefined

  const armed = events.on('recording.speech.ended', (event) => {
    if (event.sessionUuid !== sessionUuid) return
    silenceTimer = setTimeout(() => void rec.stop(), 1500)
  })

  const cancelled = events.on('recording.speech.started', (event) => {
    if (event.sessionUuid !== sessionUuid) return
    clearTimeout(silenceTimer)
  })

  const tooLong = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('recording exceeded the cap')), 120_000),
  )

  return Promise.race([rec.stop(), tooLong]).finally(() => {
    clearTimeout(silenceTimer)
    armed()
    cancelled()
  })
}
```

Three details:

**The session filter is required.** `events.on()` is global. Without
`event.sessionUuid !== sessionUuid`, one caller falling silent stops another
caller's recording.

**Cleanup goes in `.finally`.** Both `on()` calls return an unsubscribe function.
A voice application that runs for weeks accumulates these, and the failure mode
is not a crash but a slow slide into every event doing more work than it should.

**There is always an absolute cap.** Voice activity detection can be defeated by
a noisy line, a television in the background, or a caller who simply does not
hang up. Without the cap, that recording runs until the call's own
`maxDurationSec`.

---

## Getting the audio before it expires

`expiresAt` is real, and the URL is signed. Once it passes, the recording is
gone as far as you are concerned.

```ts
const finished = await rec.stop()

// Do this now, not on a nightly job
const response = await fetch(finished.mediaUrl)
if (!response.ok) throw new Error(`fetch failed: ${response.status}`)
await pipeline(response.body!, createWriteStream(path))
```

Download it as part of the call flow, while you still have the caller on the
line and a natural place to say "sorry, something went wrong" if it fails.

The format is fixed: **8 kHz mono WAV with both legs mixed**. Not configurable.
For a voicemail that is exactly right; if you need the caller's leg separate, the
platform cannot give you that and a relay is the only route.

### `mediaUrl` versus `liveUrl`

| | Use for |
|---|---|
| `mediaUrl` | everything recorded so far. Fetchable *during* the recording |
| `liveUrl` | a live tail that joins at the current position, not from the start |

`mediaUrl` mid-recording is useful for a supervisor who wants to hear what has
been left so far without waiting. `liveUrl` is for live monitoring, and it is
optional - do not assume it is present.

---

## `mask()` and `unmask()`

Pause writing without ending the recording:

```ts
await rec.mask()
const pin = await call.gather({ promptFiles: [audio('enter-your-pin')], maxDigits: 4 })
await rec.unmask()
```

This is how you keep PINs, identity numbers and other secrets out of a stored
recording. The recording continues, the masked interval simply is not written.

> **Do not use this for card numbers.** Masking keeps the digits out of the
> recording, but `gather()` still delivers them to your server, which puts you
> inside the scope this API exists to keep you out of. Since 2026-08-31 use
> `payments.collectCard()` and `payments.collectCvv()`: the digits are collected
> inside the platform's trusted path and you receive an opaque reference and the
> last four, never the number. Note that an active secure collection blocks new
> recordings and `unmask`, answering `409` - which is the constraint working, not
> a bug.

Prefer this over stopping and restarting: a second recording is a second file
with a second UUID, and you would have to stitch them together.

---

## Failure paths worth handling

```ts
try {
  const rec = await call.record({ ... })
} catch (error) {
  // record() rejects on recording.failed and on session.ended
}
```

`record()` rejects rather than hanging when the caller hangs up before the
recording is confirmed, which is the common case for someone who dials, hears
"leave a message", and thinks better of it.

A caller who hangs up *during* the recording is different: the recording ends on
its own and `recording.ended` still arrives with what was captured. A message
that ends abruptly is still a message, so save it.

---

## A note on rooms

`room.record()` records the mix, and it keeps running while the room is empty.
That is useful for a conference and wrong for a voicemail - an empty room quietly
recording silence still consumes storage and still expires on the same clock.
Delete the room when you are done with it.

---

## Related

- [IVR menu](./ivr-menu.md) - where this fits in a full flow
- [Audio](../concepts/audio.md) - formats and expiry in general
- [Pitfalls](../pitfalls.md)
