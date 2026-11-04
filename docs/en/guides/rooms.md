# Guide: rooms

A room is a shared audio mix. Everyone in it hears everyone else, plus whatever
the room itself is playing.

Rooms are how you do conferences, but they are also how you do a *two-party
transfer*, and that is the use most people reach first.

---

## Why a room for a simple transfer

Bridging two calls directly hands them to each other and takes you out of the
picture. A room keeps both legs addressable:

- either side can be muted independently
- volumes are adjustable per participant and per direction
- the mix can be recorded as one file
- one party can be removed and replaced without the other noticing

For a "connect the caller to an agent" flow, that difference shows up the first
time you need a supervisor to listen in, or to hold the caller while the agent
steps away.

---

## The layer 2 handle

```ts
const { roomId } = await voice.rooms.create()
const room = voice.room(roomId)

await room.add(callerSession)      // resolves on room.participant.joined
await room.add(agentSession)

room.onTalking((sessionUuid, talking) => {
  dashboard.setSpeaking(sessionUuid, talking)
})

await room.play([audio('this-call-is-recorded')])   // resolves on room.playback.ended
```

Correlation in rooms differs from calls, and it is worth knowing why: room
lifecycle events carry no session UUID and often no operation id either, so waits
here are keyed by **room**. Membership events do carry a session, which is what
`add()` and `remove()` match on.

---

## Members

```ts
await room.add(sessionUuid)
await room.add(sessionUuid, { muted: true })   // joins silent, e.g. a supervisor
await room.remove(sessionUuid)

const people = await room.participants()       // [{ uuid, muted }]
```

A session already in another room is **moved**, not rejected. That is convenient
for a "move this caller to the escalation room" flow, and surprising if you were
expecting an error.

Adding beyond the participant cap gives `409 room_full`. Creating beyond the per-app
room cap gives `403`. Both are count caps, not rate limits: staying under your
request rate does nothing to protect you from them.

---

## Two volume scales, and they are not interchangeable

This is the single most common room bug.

| | Range | Unchanged | Applies to |
|---|---|---|---|
| Member volume | **1 to 9** | 5 | one participant |
| Room playback volume | **0 to 200** | 100 | the room's own audio |

```ts
room.setMemberVolume(sessionUuid, 7, 'out')   // they hear the room louder
room.setMemberVolume(sessionUuid, 3, 'in')    // they are heard more quietly
room.setPlaybackVolume(40)                    // background music under speech
```

Passing 100 where 1-9 is expected is silently wrong rather than rejected. The
types catch it: `MemberVolume` is a union of the nine literals, so `setMemberVolume(uuid, 100)`
does not compile.

`direction` is worth using deliberately: `'out'` is how loudly they hear the
room, `'in'` is how loudly they are heard, `'both'` is the default.

---

## Room playback

```ts
await room.play([audio('announcement')])                       // waits for the end
const opId = await room.startPlaying([audio('hold-music')])     // does not wait
room.stopPlaying()
room.pausePlaying()
room.resumePlaying()
```

Each request plays once. **`loop` was removed on 2026-11-02**: to repeat, send a
new request when `room.playback.ended` arrives with `reason: 'completed'`. The
[IVR guide](./ivr-menu.md) has a hold music helper that does this. The library
throws on `loop: true` rather than dropping it, because hold music that quietly
plays once and stops is worse than an error.

Playback mixes with speech rather than replacing it, which is what makes
background music work. Set the playback volume low - around 30 to 50 - or the
music competes with the people.

Within room playback the usual rule still applies: a new playback replaces the
running one. There is no queue.

---

## Talking indicators

```ts
const stop = room.onTalking((sessionUuid, talking) => {
  ...
})
```

This is `room.participant.voice_activity_changed` with the session and a boolean. It
is what drives a speaking indicator in a UI, and it is also a cheap way to detect
that a leg has gone silent for suspicious reasons.

`room.onMembershipChange((sessionUuid, joined) => ...)` covers joins and leaves in
one listener.

Both return an unsubscribe function. Call it when the room is done, or you
accumulate listeners for every conference your service has ever hosted.

---

## Recording the mix

```ts
const rec = await room.record()
// rec.mediaUrl, rec.expiresAt
const ended = await rec.stop()
```

One file, both sides mixed, 8 kHz mono WAV.

**A room recording keeps running while the room is empty.** That is deliberate -
a conference where everyone briefly drops should not lose its recording - but it
means an abandoned room quietly records silence, consumes storage, and expires on
the same clock as anything else. Delete rooms you are finished with.

---

## Deleting, and why it is not instant

```ts
await room.delete()
```

The request is acknowledged immediately, and `room.deleted` follows when teardown
finishes. `room.delete()` in layer 2 waits for that event, and the event carries a
`reason` - which may be `"timeout"` if confirmation never arrives.

The reason to wait: **the room's slot against the per-app cap frees only when
teardown completes.** A service that deletes and immediately creates can hit the
cap on a room it believes it has already released.

---

## A worked example: supervisor listening in

```ts
const room = voice.room(roomId)

// Supervisor joins muted, so nobody hears them
await room.add(supervisorSession, { muted: true })

// Turn the agent down slightly for the supervisor only
room.setMemberVolume(agentSession, 4, 'out')

// Whisper coaching: supervisor unmuted, but the caller cannot hear them.
// The platform has no whisper primitive, so this needs a second room:
// caller + agent in room A, agent + supervisor in room B.
```

That last comment is a real limitation worth stating plainly. Per-participant routing
within a single mix does not exist, so true whisper coaching means the agent's
session participating in two rooms - and a session can only be in one room at a
time. The practical workaround is a WebSocket session bridging the two, which is
covered in [AI agent](./ai-agent.md).

---

## Related

- [IVR menu](./ivr-menu.md) - a room used for a transfer
- [Outbound](./outbound.md) - dialling the second leg
- [AI agent](./ai-agent.md) - a WebSocket session as a room participant
