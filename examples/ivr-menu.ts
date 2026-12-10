/**
 * A working IVR menu: answer, offer options, route on the digit pressed.
 *
 * Run it against a real application and call the number. Everything the caller
 * hears is a WAV file you host yourself; the platform fetches each URL at the
 * moment it plays it, so they must be publicly reachable for the whole call.
 *
 *   npx tsx examples/ivr-menu.ts
 */

import express from 'express'
import { EventRouter, VoiceClient } from '../src/index.js'
import { expressWebhooks } from '../src/adapters/express.js'

const APP_UUID = process.env.VOICE_APP_UUID!
const API_KEY = process.env.VOICE_API_KEY!
/** Public base for both the webhook endpoint and the audio files. */
const PUBLIC_URL = process.env.PUBLIC_URL!

const audio = (name: string) => `${PUBLIC_URL}/audio/${name}.wav`

// The router is what connects incoming webhooks to the awaiting API. Without
// it, every `await` below would hang until it timed out.
const events = new EventRouter()
const voice = new VoiceClient({ appUuid: APP_UUID, apiKey: API_KEY, events })

const app = express()
app.post(
  '/webhooks/voice',
  // Signatures cover the exact bytes received, so the raw parser is required.
  express.raw({ type: 'application/json' }),
  expressWebhooks({ appUuid: APP_UUID, router: events }),
)

/**
 * Each inbound call gets its own async flow.
 *
 * Note there is no `await` on `handleCall`: the webhook handler must return
 * promptly so the platform is not left waiting on the delivery while a whole
 * conversation plays out.
 */
events.on('session.created', (event) => {
  console.log(`Incoming call from ${event.callerId}`)
  void handleCall(event.sessionUuid).catch((error) => {
    console.error(`Call ${event.sessionUuid} failed:`, error.message)
  })
})

async function handleCall(sessionUuid: string): Promise<void> {
  const call = voice.call(sessionUuid)

  await call.answer()
  await call.play([audio('welcome')])

  const choice = await call.gather({
    promptFiles: [audio('menu')],
    minDigits: 1,
    maxDigits: 1,
    // Anything outside the menu is rejected here rather than after the fact.
    regex: '^[123]$',
    firstDigitTimeoutMs: 6000,
    retries: 2,
    onInvalid: [audio('not-an-option')],
    onNoInput: [audio('still-there')],
  })

  if (choice.status !== 'success') {
    // Ran out of attempts, or the caller stayed silent.
    await call.play([audio('goodbye')])
    await call.hangup()
    return
  }

  switch (choice.digits) {
    case '1':
      await call.play([audio('opening-hours')])
      break

    case '2': {
      // Take a message. Waiting for the recording to become available means the
      // URLs below are guaranteed to be fetchable.
      await call.play([audio('leave-a-message')])
      const recording = await call.record({
        enableVoiceActivityEvents: true,
        voiceActivity: { sensitivity: 50, speechDurationMs: 200, silenceDurationMs: 2500 },
      })

      // Stop once the caller has been quiet for a while, or after two minutes.
      const stopOnSilence = events.on('recording.speech.ended', (speech) => {
        if (speech.sessionUuid !== sessionUuid) return
        silenceTimer = setTimeout(() => void recording.stop(), 2500)
      })
      const cancelOnSpeech = events.on('recording.speech.started', (speech) => {
        if (speech.sessionUuid === sessionUuid) clearTimeout(silenceTimer)
      })
      let silenceTimer: ReturnType<typeof setTimeout>

      const finished = await Promise.race([
        recording.stop(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('too long')), 120_000)),
      ]).finally(() => {
        clearTimeout(silenceTimer)
        stopOnSilence()
        cancelOnSpeech()
      })

      // The URL is signed and expires, so download it if you need to keep it.
      console.log(`Message recorded: ${finished.pullUrl}`)
      await call.play([audio('message-saved')])
      break
    }

    case '3':
      // Hand the caller to a human by dialling out and bridging in a room.
      await call.play([audio('connecting-you')])
      await transferToAgent(sessionUuid)
      return
  }

  await call.play([audio('goodbye')])
  await call.hangup()
}

/**
 * Bridges the caller to an agent.
 *
 * A room is used rather than a direct transfer because it keeps both legs under
 * your control: either can be muted, have its volume adjusted, or be removed.
 */
async function transferToAgent(callerSession: string): Promise<void> {
  const { roomId } = await voice.rooms.create()
  await voice.rooms.addParticipant(roomId, callerSession)

  const { sessionUuid: agentSession } = await voice.sessions.dial({
    to: process.env.AGENT_NUMBER!,
    from: process.env.CALLER_ID!,
    // Measured from admission, not from first ring, so allow a little extra.
    ringTimeoutSec: 30,
    maxDurationSec: 3600,
  })

  try {
    await events.waitFor({
      sessionUuid: agentSession,
      resolveOn: ['session.established'],
      rejectOn: ['session.ended'],
      timeoutMs: 45_000,
    }).promise

    await voice.rooms.addParticipant(roomId, agentSession)
    // Music while both sides settle in.
    await playHoldMusic(roomId)
  } catch {
    // Nobody picked up. Put the caller back rather than leaving them in silence.
    await voice.call(callerSession).play([audio('no-agent-available')])
    await voice.call(callerSession).hangup()
    await voice.rooms.delete(roomId)
  }
}

// A pending await does not survive a restart, but control over a live call
// does: reconciling tells you what is still up so you can take over again.
const active = await voice.reconcile()
if (active.length) console.log(`Resuming with ${active.length} live call(s)`)

app.listen(3000, () => {
  console.log(`Listening on ${PUBLIC_URL}/webhooks/voice`)
})

/** Room playback stopped looping on 2026-11-02, so each completed pass starts the next. */
async function playHoldMusic(roomId: string) {
  const source = { type: 'files' as const, urls: [audio('hold-music')] }
  const stop = events.on('room.playback.ended', (event) => {
    if (event.roomId !== roomId || event.reason !== 'completed') return
    // Fails once the room is gone, which is the signal to stop.
    voice.rooms.playbackPlay(roomId, source).catch(() => stop())
  })
  await voice.rooms.playbackPlay(roomId, source)
}
