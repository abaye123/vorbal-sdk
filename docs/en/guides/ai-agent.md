# Guide: an AI voice agent

Everything else in this library sends commands and waits for events. A relay is
different: the platform opens a WebSocket to **your** server and streams raw
audio both ways, twenty milliseconds at a time.

That is what makes a conversational agent possible, and it is also where all the
real-time problems live.

> **Status, 2026-08-31. The sidecar relay is gone, and that is now official.**
> All seven routes under `/v1/sessions/{uuid}/websocket-relay` answer
> `404 No route matches this path` - the same body a route that never existed
> returns, and unlike every other session subroute, which still answers
> `Session not found`. Re-probed today: still gone. A changelog entry dated
> 2026-08-23 now describes the removal as intentional; that entry was not there
> on 08-25 when the routes were first found missing.
>
> The event names moved too. `websocket_relay.*` went back to `websocket.*` on
> 2026-08-24, and the failure reason `relay_precondition_failed` became
> `connection_precondition_failed` on 08-30.
>
> Before that they were reachable but never worked: attaching produced
> `websocket.failed` with `connection_failed` and `http_status: 0`, with no
> inbound connection attempt visible from our side, through two independent
> tunnels both provably reachable over WSS from the public internet. On
> 2026-08-31 the platform reported fixing delivery of the standalone WebSocket
> lifecycle webhooks, which is a different claim from fixing the connection
> itself - verify before you trust it.
>
> **The standalone WebSocket session is unaffected** and creates successfully.
> Use it, and put it in a room with the call. That is the first section below.
>
> This library keeps the sidecar methods and reports the failure as
> `VoiceRouteNotFoundError`, which you can tell apart from an expired session.
> Everything else below is written against the documented contract.
>
> Since 2026-11-05 a session reaches `established`, and emits
> `session.established`, only once your server accepts the WebSocket
> connection. A session that never connects ends instead, and
> `websocket.failed` says why. (Before, a standalone session reported
> `answered` even with no server behind the URL.)

---

## Two ways to attach

### Sidecar relay: your server listens in on one call

**Currently returns 404.** Kept here because the removal was never announced and
the platform's own documentation still describes it; see the status note above.

```ts
await voice.call(sessionUuid).attachRelay({
  url: 'wss://agent.example.com:443/stream',
  mediaFormat: {
    fromSession: { encoding: 'pcm_s16le', sampleRate: 8000 },
    toSession: { encoding: 'pcm_s16le', sampleRate: 8000 },
  },
})
```

One relay per session; a second returns `409`.

**While a relay is attached you cannot play a file into that session.** This is
the constraint that shapes most designs. If your agent needs both streamed speech
and a pre-recorded prompt, you need the second approach.

### Standalone WebSocket session: your server is a participant

```ts
const { sessionUuid: botSession } = await voice.sessions.connectWebsocket({ ... })

const room = voice.room(roomId)
await room.add(callerSession)
await room.add(botSession)
```

A session with no phone leg. It joins rooms, accepts ordinary session commands,
and its life is bound to the socket - when the socket closes, the session ends.

This is the way around the playback restriction: the *room* plays the file, and
the room is not the session the relay is attached to. It also lets an agent move
between calls without reconnecting.

---

## The URL must be canonical

```
wss://host/path            encrypted
wss://host:8443/path       any port from 1 to 65535
ws://host:3000/path        plaintext, since 2026-08-21
```

A `ws://` or `wss://` scheme, any TCP port, a non-empty path, and no query
string. That is the whole rule as of 2026-08-23.

It was much stricter three days earlier - default port only, written out
explicitly - so if you are working from an older example or your own validator,
check it. The library only rejects what the platform actually refuses, because a
client that rejects a working URL is worse than one that checks nothing.

Plaintext no longer needs an operator opt-in, but the relay carries live call
audio, so `wss://` is the right default on any network you do not control.

Per-connection data goes in `connectionHeaders`, not in a query string.
Platform-owned header names are rejected.

---

## When it fails, read `reason` first

> **`reason` is announced but not yet sent.** Seven live `websocket.failed`
> events captured on 2026-08-25 carried `error: connection_failed` and
> `http_status: 0` and no `reason` field, five days after it was announced. The
> library types it optional for exactly this reason. Read it if it is there;
> do not build a branch that assumes it.

`websocket.failed` carries `error` and `http_status`, and since
2026-08-20 also a **`reason`**, a closed enum that says what actually went
wrong. This matters more than it sounds: `http_status` is `0` for anything that
fails before a handshake response, so before `reason` existed a DNS failure, a
TLS failure and a codec mismatch were indistinguishable.

| `reason` | What to check |
|---|---|
| `session_codec_unsupported` | the `mediaFormat` you asked for against the call's own codec |
| `destination_unreachable` | DNS, and whether anything is listening on that host and port |
| `tls_failed` | the certificate chain, and that the host is not behind a tunnel that terminates TLS oddly |
| `handshake_rejected` | your own server: it answered the upgrade and said no |
| `connection_precondition_failed` | the session state. Renamed from `relay_precondition_failed` on 2026-08-30 |

```ts
events.on('websocket.failed', (event) => {
  logger.error({ reason: event.reason, error: event.error, status: event.httpStatus }, 'websocket failed')
})
```

`reason` is optional in the types on purpose. The platform may still emit events
without it, and the published webhook reference page had not caught up at the
time of writing, so treat a missing value as "not classified" rather than
assuming one. Keep whatever handling of `error` you already have.

---

## The wire format

- **`pcm_s16le`** at any multiple of 8 kHz from 8 kHz to 192 kHz, chosen
  independently per direction
- **`mulaw`** at 8000 Hz, for Twilio Media Streams compatibility
- frames are exactly **20 ms**, raw audio, **no WAV header**
- **text frames are not part of the contract**: sending one closes the connection
  with code 1003

`mulaw` finally works. It was announced on 2026-08-19, walked back to "coming
soon", announced again on 2026-08-23, and rejected at body validation on every
one of those days. It was accepted for the first time on **2026-08-25**.

One trap if you build the body yourself: `sample_rate` must be the **integer**
`8000`. The published OpenAPI types it as the string `"8000"`, and the gateway
rejects the string with `400 Invalid request body`.

The `pcm_s16le` range moved too. It was any multiple of 8 kHz, narrowed to
8000/16000/24000 for a few days in August 2026, and is wide again: 48000 and
192000 were both accepted on 2026-08-25. `RELAY_SAMPLE_RATES` is exported if you
want the list at runtime.

At 8 kHz, 20 ms is 160 samples, which is 320 bytes. At 16 kHz it is 640 bytes.
Get this wrong and the audio still arrives, just at the wrong speed - which
sounds like a chipmunk or a drunk and is oddly hard to diagnose from a
description.

---

## Pacing matters more than throughput

The instinct is to generate a reply and write it to the socket in one go. Do not.

Sending a five-second reply as one burst means the platform now holds five
seconds of buffered audio. When the caller interrupts a second in, there is no
way to make those four remaining seconds disappear quickly, and the agent talks
over them.

Send it paced, one 20 ms frame every 20 ms:

```ts
async function speak(socket: WebSocket, pcm: Buffer, epoch: number) {
  const FRAME = 320                     // 20 ms at 8 kHz, 16-bit mono
  for (let at = 0; at < pcm.length; at += FRAME) {
    if (epoch !== currentEpoch) return  // a newer turn started; abandon this one
    socket.send(pcm.subarray(at, at + FRAME))
    await sleep(20)
  }
}
```

The epoch counter is the important part. Without it, an abandoned reply keeps
writing frames from an async loop that nobody cancelled, and the caller hears two
overlapping answers.

---

## Barge-in

Two things have to happen the moment the caller starts talking over the agent:

```ts
// 1. Stop generating and sending. That is the epoch check above.
currentEpoch += 1

// 2. Discard what the platform has buffered but not yet played.
await voice.relay.flush(sessionUuid)
```

`flush()` is the one that is easy to miss. Stopping your own sending leaves
whatever is already in the platform's jitter buffer, and the caller hears the
agent continue for a beat after they interrupted - which is exactly the thing
that makes an agent feel like it is not listening.

`mute()` and `unmute()` control the caller's audio reaching you, and
`startMuted: true` holds it back until you are ready. Useful when your model
takes a moment to warm up and you would rather not process the first two seconds
of a greeting badly.

---

## Detecting speech and silence

The relay gives you raw audio and nothing else. Voice activity detection is
yours to do.

A simple energy threshold over 20 ms frames goes a surprisingly long way at 8 kHz
telephony quality:

```ts
function isSpeech(frame: Buffer, threshold = 500): boolean {
  let sum = 0
  for (let at = 0; at + 1 < frame.length; at += 2) {
    const sample = frame.readInt16LE(at)
    sum += sample * sample
  }
  return Math.sqrt(sum / (frame.length / 2)) > threshold
}
```

What you do with the result is where the behaviour lives. Silence duration is a
useful signal in its own right, not just an end-of-turn marker:

| Silence after the caller stops | Reasonable behaviour |
|---|---|
| under ~700 ms | still their turn, keep listening |
| ~700 ms to 2 s | ordinary end of turn, reply |
| 2 s to 5 s | they may be thinking. A short prompt beats an answer |
| over 5 s | check whether they are still there |

Speech duration matters too: a 200 ms burst is usually a cough or a line noise
spike, not a turn.

---

## A minimal server

```ts
import { WebSocketServer } from 'ws'

const wss = new WebSocketServer({ server, path: '/stream' })

wss.on('connection', (socket) => {
  let epoch = 0
  let silentFrames = 0
  const heard: Buffer[] = []

  socket.on('message', async (frame: Buffer) => {
    if (isSpeech(frame)) {
      if (silentFrames > 0 && heard.length === 0) epoch += 1   // barge-in
      silentFrames = 0
      heard.push(frame)
      return
    }

    silentFrames += 1
    if (heard.length === 0 || silentFrames < 35) return        // 35 * 20 ms = 700 ms

    const utterance = Buffer.concat(heard.splice(0))
    const mine = ++epoch

    const reply = await respondTo(utterance)                   // your STT + LLM + TTS
    await speak(socket, reply, mine)
  })
})
```

Roughly a hundred lines with error handling. The shape - accumulate, detect
end-of-turn, bump the epoch, generate, send paced - is the part worth copying.

---

## Latency budget

A conversation feels natural under about 800 ms from the caller finishing to the
agent starting. That budget goes fast:

| | Typical |
|---|---|
| End-of-turn detection | 700 ms |
| Speech to text | 150-400 ms |
| The model | 300-1500 ms |
| Text to speech, first audio | 100-500 ms |

End-of-turn detection alone can eat most of it, which is why streaming
recognition and streaming synthesis matter more than raw model speed. Start
sending audio as soon as the first sentence is ready rather than waiting for the
whole reply.

The cheapest win is a filler: play a short acknowledgement immediately while the
model works. It costs nothing and buys you a second of budget.

---

## Related

- [Rooms](./rooms.md) - the way around the playback restriction
- [Audio](../concepts/audio.md) - relay formats in context
- [Pitfalls](../pitfalls.md) - the relay entries in short form
