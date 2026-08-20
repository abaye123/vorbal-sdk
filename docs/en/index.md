# @telekesher/voice

Typed Node client for the Voice Platform telephony API.

[עברית](../he/index.md) · [README](https://github.com/abaye123/telekesher-voice/blob/main/README.md)

---

## Start here

- **[Getting started](./getting-started.md)** - from an empty directory to a call
  that answers, greets and hangs up
- **[Pitfalls](./pitfalls.md)** - every entry cost real debugging time. Worth
  skimming before you write anything, and worth re-reading when something is
  silently not working

## Concepts

The four ideas the rest of the API rests on.

- **[Async commands](./concepts/async-commands.md)** - a `202` means accepted,
  not done. Everything else follows from this
- **[Webhooks](./concepts/webhooks.md)** - the five verification steps, in the
  order that makes them meaningful
- **[Audio](./concepts/audio.md)** - WAV only, fetched from your URL, no built-in
  speech. What that means in practice
- **[Multiple instances](./concepts/multi-instance.md)** - what breaks with a
  second process, and what Redis does and does not fix

## Guides

- **[IVR menu](./guides/ivr-menu.md)** - the shipped example, walked through and
  explained
- **[Voicemail](./guides/voicemail.md)** - silence detection, masking, and
  getting the file before it expires
- **[Outbound](./guides/outbound.md)** - dialling out, and which hangup causes
  are worth a retry
- **[Rooms](./guides/rooms.md)** - conferences, transfers, two volume scales
- **[AI agent](./guides/ai-agent.md)** - the WebSocket relay, pacing, and
  barge-in

## Reference

Generated API reference is not yet published. In the meantime the source carries
full TSDoc, and your editor will show it inline.

---

## The two layers, in one screen

```ts
// Layer 1: one method per endpoint, no magic
await voice.sessions.answer(uuid)
await voice.playback.play(uuid, { type: 'files', urls: [file] })

// Layer 2: the same thing, waiting for the real outcome
const call = voice.call(uuid)
await call.answer()
await call.play([file])
```

Layer 2 needs an `EventRouter` fed by your webhook endpoint. Without it, the
methods that wait throw a `MissingRouterError` whose message contains the wiring
you are missing.
