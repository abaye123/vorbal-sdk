# Audio

Three facts, and everything else follows from them:

1. The platform plays **WAV**, and only WAV.
2. It **fetches from a URL you host**, at the moment it plays.
3. There is **no text-to-speech** in the platform.

---

## Playback is usually a pull

There is no media library. For finite audio you give the gateway URLs and it
fetches the files itself. **WAV and MP3 are both accepted** since 2026-08-30;
before that it was WAV only.

Since the same date there is also a push path, for audio you generate rather than
host. It is covered below under "The gap: text to a URL".

```ts
await call.play([
  'https://cdn.example.com/greeting.wav',
  'https://cdn.example.com/menu.wav',
])
```

Several URLs are one continuous playlist, played back to back, and the whole
playlist is a single operation that ends with a single `playback.stopped`.

Two consequences that catch people out:

- **The URL must stay reachable for the whole call**, not just at the moment you
  send the command. A signed URL expiring mid-call cuts the caller off in the
  middle of a sentence.
- **An unreachable file fails synchronously.** The gateway validates each URL
  before admitting the command, so you get an HTTP error from `play()` itself
  and no webhook at all. That is genuinely helpful: it is one of the few failures
  in this API you learn about immediately.

---

## Live streams behave differently

```ts
await call.startPlaying({ type: 'stream', url: 'https://radio.example.com/live' })
```

A stream is **not** validated up front. The command is accepted and any failure
arrives later as `playback.failed`. Silence with no error means you should be
looking at the event stream.

`type: 'stream'` means a hosted live AAC stream specifically. It used to be the
mechanism for generated audio as well; that role moved to `type: 'push'` on
2026-08-30, and a `stream` request carrying a `media_format` is now rejected
outright. A stream that is the right shape can still be the wrong codec, and the
only symptom is that nothing plays.

A stream never ends on its own, so `play()` (which waits for the end) is the
wrong method. Use `startPlaying()`, which returns as soon as playback is running.

---

## Silence

```ts
await call.startPlaying({ type: 'silence' })
```

Indefinite. Useful for holding the line open while your application decides what
to do, without the caller hearing dead air that they might mistake for a dropped
call.

---

## A new playback replaces the old one

There is no queue. Starting a playback while another is running stops the first
one immediately.

This is the mechanism behind barge-in, and it is also the reason a "sorry, that
was not a valid choice" prompt sent as a separate command right before a new
collection is never heard: the collection's own prompt replaces it the instant it
starts.

`gather()` handles this by **prepending** the retry prompt to the next round's
prompt rather than playing it separately.

---

## Seeking is relative, and zero is a trap

The API's `seek_ms` is relative to the current position, not an absolute point,
and `0` does not mean "stay where you are" - it jumps roughly one second.

The library does not expose a single `seek(ms)` for that reason. It exposes two
methods whose names carry the direction, and both reject zero:

```ts
await voice.playback.seekForward(uuid, 5000)
await voice.playback.seekBack(uuid, 5000)
```

If you are building a UI with a seek control, make sure a no-op change does not
turn into a call at all.

---

## The gap: text to a URL

Nothing above helps with "I want the caller to hear this sentence". That gap
belongs to your application, and every integration ends up filling it.

`AudioSource` is that gap, expressed as one method:

```ts
interface AudioSource {
  resolve(spec: AudioSpec): Promise<string[]>
}
```

An `AudioSpec` is a URL, a list of URLs, a sentence to speak, or any nesting of
those. It resolves in order into a flat playlist:

```ts
await call.play(await audio.resolve([
  'https://cdn.example.com/chime.wav',
  { text: 'You have three new messages' },
  'https://cdn.example.com/menu.wav',
]))
```

### Why the core library does not pick an engine

A client library is the wrong place to bind an application to one speech vendor.
Voices, pricing and licensing are product decisions with a long life, and they
should not be inherited from a transport library.

So core ships `UrlAudioSource`, which accepts URLs and **throws** on a
`SpeechSpec` rather than silently playing nothing. A caller hearing silence is
much harder to diagnose than an error at the call site.

### A working implementation

`EdgeTtsAudioSource`, under `@abaye123/vorbal-sdk/tts`, uses the Microsoft Edge
read-aloud voices. Free, no API key, and genuinely good Hebrew voices, which is
why it is the one that ships.

```bash
npm install msedge-tts ffmpeg-static
```

```ts
import { EdgeTtsAudioSource } from '@abaye123/vorbal-sdk/tts'

const audio = new EdgeTtsAudioSource({
  cacheDir: './public/tts',
  publicBaseUrl: 'https://example.com/tts',
  voice: 'he-IL-AvriNeural',
})

await call.play(await audio.resolve({ text: 'שלום, הגעתם למוקד' }))
```

Two conversions happen behind the scenes, both forced by the constraints above:

- the engine emits MP3 and Opus, and the platform plays WAV, so ffmpeg
  transcodes every clip
- output is resampled to 8 kHz mono, which is the telephony format the platform
  records in anyway, and keeps the files small

Results are cached by a hash of the text and voice settings, so repeating a
prompt costs nothing and the URL stays stable across restarts. Concurrent calls
for the same sentence are deduplicated in flight, so two callers hitting the same
menu at once do not race onto the same file.

It is an unofficial endpoint. Fine for internal tools and prototypes; worth
replacing with a contracted provider for anything you depend on commercially.
Because it is behind `AudioSource`, that replacement is one class.

### Writing your own

```ts
class MyTts implements AudioSource {
  async resolve(spec: AudioSpec): Promise<string[]> {
    return flatten(spec, async (speech) => {
      const wav = await myProvider.synthesize(speech.text, speech.voice)
      return await this.publish(wav)   // must return a public URL
    })
  }
}
```

`flatten()` is exported so nesting and ordering behave identically whichever
engine is plugged in. The only contract you must honour is that the URLs stay
reachable for as long as the call might play them.

---

## Recording

Output is **8 kHz mono WAV with both legs mixed**, and the format is not
configurable.

```ts
const rec = await call.record({
  enableVoiceActivityEvents: true,
  voiceActivity: { sensitivity: 50, speechDurationMs: 300, silenceDurationMs: 2000 },
})

// rec.mediaUrl  - everything recorded so far, fetchable while recording continues
// rec.liveUrl  - a live tail that joins at the current position
// rec.expiresAt

const ended = await rec.stop()
```

`sensitivity` is roughly 25 for noisy environments, 50 for ordinary calls, and 75
for quiet ones. `silenceDurationMs` is what turns a recording into a voicemail:
it is how long the caller has to stop talking before `recording.speech.ended`
fires.

`expiresAt` is real. Copy anything you need to keep to your own storage before
it passes.

---

## WebSocket audio is a different world

The WebSocket session does not use WAV at all. It carries raw audio bytes with no
header, in `pcm_s16le` at any multiple of 8 kHz from 8 kHz to 192 kHz, or `mulaw`
at 8000 Hz.

The two directions are configured **separately and independently**, from the
session's point of view:

- `media_format.from_session` - audio the platform sends you
- `media_format.to_session` - audio you send the platform

Both are required, and a mixed pair is legal: `pcm_s16le` at 16 kHz coming out
and `mulaw` at 8 kHz going in is accepted. mu-law changes how a sample is
represented, not how many there are, so a mu-law direction is always exactly
8 kHz.

`mulaw` was announced as available three times and rejected at body validation
each of those days; it was **accepted for the first time on 2026-08-25**. If you
build the request yourself, `sample_rate` must be an integer - the published
OpenAPI types the mu-law rate as the string `"8000"`, which the gateway rejects
with `field must be a number`.

Message sizes are bounded. A PCM16 message may carry at most **64 KiB** and must
contain whole 16-bit samples; a `to_session` mu-law message may carry at most
**32 KiB**, so that its PCM16 expansion still fits inside the same bound.

The URL takes `ws://` or `wss://`, any port from 1 to 65535, and a non-empty
path. No query string. Two options are worth knowing: `start_muted`, and
`connection_headers`, a header map the platform sends when it opens the
connection - the natural place to put your own authentication or a correlation
id. The platform owns `User-Agent`, `Origin`, `Host`, `Connection`, `Upgrade`,
`Sec-WebSocket-*`, `Content-Length`, `Transfer-Encoding`, `Proxy-*`, `Forwarded`,
`X-Forwarded-*`, `X-Real-IP` and `CF-Connecting-IP`.

Raw audio is the whole protocol. There are no JSON envelopes, no base64, and no
Twilio-style control messages, in either direction. A text frame that is not a
platform-reserved control **closes the connection with code 1003**, which makes
a well-meant JSON hello a silent connection killer.

To play a file to a caller and carry their audio over a WebSocket at the same
time, put the call and a standalone WebSocket session in a room and use room
playback. That is now the only route, because the seven sidecar relay endpoints
answer `404 No route matches this path` - see [Pitfalls](../pitfalls.md).
Standalone WebSocket sessions are unaffected.

Since 2026-11-05 a WebSocket session's `state` reaching `established` does mean
the platform reached your server: it gets there only once your server accepts
the connection, and a session that never connects ends, with `websocket.failed`
saying why. Before that date, `answered` proved nothing of the kind.

---

## Related

- [Getting started](../getting-started.md)
- [Pitfalls](../pitfalls.md) - the playback and seek traps in short form
