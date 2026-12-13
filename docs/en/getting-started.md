# Getting started

From an empty directory to a call that answers, greets the caller and hangs up.

Everything here runs on Node 20 or newer. The library has no runtime
dependencies: `fetch` and `node:crypto` are built in.

---

## 1. What you need before any code

Three things, all from the Voice Platform console:

| | Looks like | Used for |
|---|---|---|
| App UUID | `app_01J...` | the first half of the auth header |
| API key | `sk_...` | the second half |
| A DID | `+972...` | the number callers dial |

Auth is a single header, with the two halves joined by a colon:

```
Authorization: Bearer <app-uuid>:<api-key>
```

The library builds it for you. You never assemble it by hand.

---

## 2. A public address, before anything else

This trips up more first attempts than any other step.

The platform is not a request-response API. You send a command, it answers
`202 Accepted`, and the real outcome arrives **later, as a webhook, at a URL you
host**. Without a public address:

- you can still send commands
- you will never learn whether any of them worked
- every awaiting call in layer 2 will hang until it times out

For local development, a tunnel is enough:

```bash
npx ngrok http 3000
# or
cloudflared tunnel --url http://localhost:3000
```

Take the `https://` address it prints and register it:

```ts
await voice.webhookConfig.set('https://your-tunnel.example.dev/webhooks/voice')
```

A tunnel address usually changes on every restart, so re-register on boot rather
than pasting it into a config file once.

---

## 3. Install

```bash
npm install @abaye123/vorbal-sdk
```

The web-framework and Redis adapters are optional peers. Install only the one
you use:

```bash
npm install express       # or fastify
npm install redis         # only for more than one instance
```

---

## 4. The smallest thing that works

```ts
import express from 'express'
import { VoiceClient, EventRouter } from '@abaye123/vorbal-sdk'
import { expressWebhooks } from '@abaye123/vorbal-sdk/express'

const events = new EventRouter()
const voice = new VoiceClient({
  appUuid: process.env.VOICE_APP_UUID!,
  apiKey: process.env.VOICE_API_KEY!,
  events,
})

const app = express()

app.post(
  '/webhooks/voice',
  // The signature covers the exact bytes that were sent. A parsed and
  // re-serialised body is a different string, and verification fails.
  express.raw({ type: 'application/json' }),
  expressWebhooks({ appUuid: process.env.VOICE_APP_UUID!, router: events }),
)

events.on('session.created', async ({ sessionUuid }) => {
  const call = voice.call(sessionUuid)

  await call.answer()
  await call.play(['https://cdn.example.com/hello.wav'])
  await call.hangup()
})

app.listen(3000)
```

Dial the DID. You should hear the greeting and the line should drop.

Three details in that snippet are doing real work:

- **`express.raw`** is required, not a preference. See
  [Webhooks](./concepts/webhooks.md).
- **`events` on the client** is what makes `await call.answer()` resolve. Without
  it the same code throws a `MissingRouterError` with the wiring you are
  missing.
- **`await` on each step** means the greeting starts after the call is genuinely
  answered. Playing to a ringing call plays to nobody.

---

## 5. Reading a keypress

```ts
events.on('session.created', async ({ sessionUuid }) => {
  const call = voice.call(sessionUuid)
  await call.answer()

  const result = await call.gather({
    promptFiles: ['https://cdn.example.com/menu.wav'],
    minDigits: 1,
    maxDigits: 1,
    firstDigitTimeoutMs: 5000,
  })

  if (result.status === 'success') {
    await call.play([`https://cdn.example.com/option-${result.digits}.wav`])
  } else {
    await call.play(['https://cdn.example.com/no-input.wav'])
  }

  await call.hangup()
})
```

`status` is worth branching on properly. The platform never retries a collection
on its own, and each non-success status usually deserves a different prompt:

| Status | What happened |
|---|---|
| `success` | digits collected, and matched `regex` if you set one |
| `invalid` | digits collected but rejected by `regex` |
| `no_input` | nothing was pressed |
| `partial_then_timeout` | some digits, then the caller stopped |
| `cancelled` | you cancelled it, or the call ended |

If you want retries, `gather()` takes `retries` and `onInvalid`, which is a
loop the library runs for you rather than platform behaviour.

---

## 6. Where the audio comes from

The platform plays **WAV files that it fetches from a URL you provide**, at the
moment it plays them. There is no upload step and no built-in text-to-speech.

That leaves a gap between "the sentence I want the caller to hear" and "a public
WAV URL". `AudioSource` is that gap:

```ts
import { EdgeTtsAudioSource } from '@abaye123/vorbal-sdk/tts'

const audio = new EdgeTtsAudioSource({
  cacheDir: './public/tts',
  publicBaseUrl: 'https://your-tunnel.example.dev/tts',
})

await call.play(await audio.resolve({ text: 'שלום, הגעתם למוקד' }))
```

See [Audio](./concepts/audio.md) for what the format constraints actually mean in
practice.

---

## 7. Going to production

Four things change:

1. **A stable public address.** A tunnel is for development only.
2. **Signature verification stays on.** It is on by default. Turning it off to
   make something work is how a stranger ends up driving your phone line.
3. **More than one instance** needs a shared dedup store, otherwise the same
   webhook is handled twice. See [Multiple instances](./concepts/multi-instance.md).
4. **Reconcile after downtime.** Webhook delivery is retried for about five
   minutes. If you were down longer than that, ask the API what is still live
   rather than assuming you saw everything:

   ```ts
   for (const session of await voice.reconcile()) {
     // decide what to do with a call that outlived your process
   }
   ```

---

## Next

- [Async commands](./concepts/async-commands.md) - the model everything rests on
- [Webhooks](./concepts/webhooks.md) - verification, in the required order
- [Pitfalls](./pitfalls.md) - the things that cost real debugging time
