import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  AppResource,
  MessagesResource,
  PaymentsResource,
  RecordingResource,
  VoiceClient,
} from '../src/index.js'

/**
 * API coverage.
 *
 * Every method is invoked against a fake transport and the paths it actually
 * requests are compared with the committed contract snapshot. This answers a
 * question no amount of reading can: which endpoints does the client really
 * reach, and which has the platform added that it does not?
 *
 * It fails in both directions, which is the point. A new endpoint upstream
 * shows up as uncovered, and a path we get wrong stops matching the contract.
 */

const snapshot = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'contract', 'openapi-fingerprint.json'), 'utf8'),
) as { operations: Record<string, { operationId: string }> }

const APP = 'app-1'
const UUID = 'sess-1'
const ROOM = 'room-1'
const RECORDING = 'rec-1'
const MESSAGE = 'msg-1'
const OPERATION = 'op'

/** Turns a concrete request path back into its templated form. */
function toPattern(path: string): string {
  return path
    .replace(`/v1/apps/${APP}`, '/v1/apps/{app_uuid}')
    .replace(`/${ROOM}`, '/{room_id}')
    .replace(`/${UUID}`, '/{uuid}')
    .replace(`/${RECORDING}`, '/{recording_uuid}')
    .replace(`/${MESSAGE}`, '/{message_uuid}')
    .replace(`/media-streams/${OPERATION}/`, '/media-streams/{operation_uuid}/')
    .replace(/\?.*$/, '')
}

async function exerciseEveryMethod(): Promise<Set<string>> {
  const hit = new Set<string>()

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    hit.add(`${init?.method ?? 'GET'} ${toPattern(url.pathname)}`)
    return new Response(
      JSON.stringify({
        operation_uuid: OPERATION,
        status: 'in_progress',
        sessions: [],
        rooms: [],
        members: [],
        messages: [],
        recordings: [],
        has_more: false,
        room_id: ROOM,
        session_uuid: UUID,
        recording_uuid: RECORDING,
        message_uuid: MESSAGE,
        webhook_url: null,
        // Push playback answers with the target for the raw-bytes leg, which is
        // the only way the upload route is ever reached.
        ingest: {
          url: `https://gw.test/v1/apps/${APP}/media-streams/${OPERATION}/source`,
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          expires_at: '2026-08-31T00:00:00.000Z',
        },
      }),
      { status: 200 },
    )
  }

  const voice = new VoiceClient({ appUuid: APP, apiKey: 'b', baseUrl: 'https://gw.test', fetch: fakeFetch })
  /*
   * The resources added on 2026-08-27 and later are constructed here rather
   * than read off the client, because `VoiceClient` is not this agent's file to
   * change. They take the same transport, so the paths they request are the
   * ones the client will request once it exposes them.
   */
  const messages = new MessagesResource(voice.transport)
  const payments = new PaymentsResource(voice.transport)
  const app = new AppResource(voice.transport)
  const recording = new RecordingResource(voice.transport)

  const relayFormat = {
    fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
  } as const
  await voice.sessions.list()
  await voice.sessions.get(UUID)
  await voice.sessions.answer(UUID)
  await voice.sessions.hangup(UUID)
  await voice.sessions.reject(UUID, 'busy')
  await voice.sessions.cancel(UUID)
  await voice.sessions.dial({ to: '+1', from: '+2', ringTimeoutSec: 30, maxDurationSec: 60 })
  await voice.sessions.connectWebsocket({ url: 'wss://h:443/p', mediaFormat: relayFormat })

  await voice.playback.play(UUID, { type: 'files', urls: ['a.wav'] })
  await voice.playback.pause(UUID)
  await voice.playback.resume(UUID)
  await voice.playback.restart(UUID)
  await voice.playback.stop(UUID)
  await voice.playback.seekForward(UUID, 1000)
  await voice.playback.pushAudio(UUID, new Uint8Array([0, 1]), {
    mediaFormat: { encoding: 'pcm_s16le', sampleRate: 16000 },
    credentials: { appUuid: APP, apiKey: 'b' },
    fetch: fakeFetch,
  })

  await voice.dtmf.collect(UUID)
  await voice.dtmf.cancelCollect(UUID)
  await voice.dtmf.send(UUID, [{ type: 'key', digit: '1' }])
  await voice.dtmf.cancelSend(UUID)

  const collect = { firstDigitTimeoutMs: 30_000, betweenDigitsTimeoutMs: 5000, terminators: ['#'] } as const
  await payments.collectCard(UUID, { ...collect, terminators: ['#'] })
  await payments.collectCvv(UUID, { ...collect, terminators: ['#'] })
  await payments.cancelCardCollection(UUID)
  await payments.cancelCvvCollection(UUID)
  await payments.charge(UUID, {
    cardUuid: 'card_x',
    cvvUuid: 'cvv_x',
    expMonth: 1,
    expYear: 2030,
    amount: 100,
    currency: 'ils',
    provider: 'nedarim',
    terminalNumber: '1234567',
    category: 'donation',
    customerName: 'A Payer',
    customerAddress: '1 Example Street',
  })

  await recording.start(UUID)
  await recording.list(UUID)
  await recording.get(UUID, RECORDING)
  await recording.stop(UUID, RECORDING)
  await recording.mask(UUID, RECORDING)
  await recording.unmask(UUID, RECORDING)

  await messages.send({ from: 'Example', to: '+972500000000', text: 'hi' })
  await messages.list()
  await messages.get(MESSAGE)

  await voice.rooms.list()
  await voice.rooms.create()
  await voice.rooms.get(ROOM)
  await voice.rooms.delete(ROOM)
  await voice.rooms.listParticipants(ROOM)
  await voice.rooms.getParticipant(ROOM, UUID)
  await voice.rooms.addParticipant(ROOM, UUID)
  await voice.rooms.removeParticipant(ROOM, UUID)
  await voice.rooms.mute(UUID)
  await voice.rooms.unmute(UUID)
  await voice.rooms.setParticipantVolume(UUID, 5)
  await voice.rooms.playbackPlay(ROOM, { type: 'files', urls: ['a.wav'] })
  await voice.rooms.playbackPause(ROOM)
  await voice.rooms.playbackResume(ROOM)
  await voice.rooms.playbackStop(ROOM)
  await voice.rooms.playbackSeekForward(ROOM, 1000)
  await voice.rooms.setPlaybackVolume(ROOM, 100)
  await voice.rooms.startRecording(ROOM)
  await voice.rooms.stopRecording(ROOM)

  await voice.relay.create(UUID, { url: 'wss://h:443/p', mediaFormat: relayFormat })
  await voice.relay.delete(UUID)
  await voice.relay.flush(UUID)
  await voice.relay.mute(UUID)
  await voice.relay.unmute(UUID)
  await voice.relay.pause(UUID)
  await voice.relay.resume(UUID)

  await app.get()
  await app.setWebhookUrl('https://x/hook')

  return hit
}

/**
 * Endpoints the client intentionally does not wrap.
 *
 * Keeping them listed rather than filtered out keeps the decision visible: if
 * one should be supported, it is removed from here and implemented.
 */
const INTENTIONALLY_UNWRAPPED: Record<string, string> = {
  'GET /health': 'Gateway health probe, not an application concern',
  'GET /livez': 'Kubernetes liveness probe, not an application concern',
  'GET /.well-known/webhook-public-keys': 'Fetched by the webhook verifier, not by a resource method',
}

/**
 * Routes this client calls that the published contract no longer describes.
 *
 * Normally this list must stay empty: a path the platform does not define means
 * a typo or a route that moved. These seven are the documented exception.
 *
 * All seven sidecar-relay routes disappeared from the OpenAPI between
 * 2026-08-23 and 2026-08-25 with no changelog entry, and the live API answers
 * every one of them with `404 No route matches this path` - the same body a
 * route that never existed returns, and unlike every other session subroute,
 * which still answers `Session not found`. The prose documentation continues to
 * describe them in full.
 *
 * They are listed here rather than deleted because the evidence points at a
 * deployment regression, not a decision. When they come back this entry is
 * removed and nothing else changes. If a changelog entry eventually confirms
 * the removal, the methods go instead.
 */
const WITHDRAWN_FROM_THE_CONTRACT: Record<string, string> = Object.fromEntries(
  [
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay',
    'DELETE /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay',
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay/flush',
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay/mute',
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay/unmute',
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay/pause',
    'POST /v1/apps/{app_uuid}/sessions/{uuid}/websocket-relay/resume',
  ].map((op) => [op, 'Undocumented removal on or before 2026-08-25; 404 on the live API']),
)

/**
 * Endpoints the platform added since 0.4.0 that this branch has not wrapped yet.
 *
 * Temporary, and meant to shrink to nothing: each change that wraps one removes
 * its entry here, so the suite stays green at every step and the list says what
 * is left. It must be empty, and then deleted, before a release.
 */
const NOT_YET_WRAPPED: Record<string, string> = {
  'GET /v1/apps/{app_uuid}/client_tokens': 'Browser calling, 2026-11-05',
  'POST /v1/apps/{app_uuid}/client_tokens': 'Browser calling, 2026-11-05',
  'GET /v1/apps/{app_uuid}/client_tokens/{client_token_id}': 'Browser calling, 2026-11-05',
  'DELETE /v1/apps/{app_uuid}/client_tokens/{client_token_id}': 'Browser calling, 2026-11-05',
  'GET /v1/apps/{app_uuid}/sessions/{uuid}/usage': 'Session usage, 2026-11-14',
  'POST /v1/apps/{app_uuid}/files': 'Fax documents, 2026-11-18',
  'PUT /v1/apps/{app_uuid}/sessions/{uuid}/room/audience': 'Replaces mute and unmute, 2026-11-04',
  'PATCH /v1/apps/{app_uuid}/sessions/{uuid}/room/volume': 'Was a POST until 2026-11-05',
}

/**
 * Routes this client still calls that the platform removed since 0.4.0.
 *
 * Temporary in the same way as {@link NOT_YET_WRAPPED}: each change that
 * follows a removal deletes its entry, and the list goes before a release.
 */
const REMOVED_BUT_STILL_CALLED: Record<string, string> = {
  'POST /v1/apps/{app_uuid}/sessions/{uuid}/room/mute': 'Replaced by room/audience on 2026-11-04',
  'POST /v1/apps/{app_uuid}/sessions/{uuid}/room/unmute': 'Replaced by room/audience on 2026-11-04',
  'POST /v1/apps/{app_uuid}/sessions/{uuid}/room/volume': 'A PATCH since 2026-11-05',
}

describe('API coverage', () => {
  it('reaches every endpoint in the contract that it claims to support', async () => {
    const reached = await exerciseEveryMethod()
    const uncovered = Object.keys(snapshot.operations)
      .filter((op) => !reached.has(op))
      .filter((op) => !(op in INTENTIONALLY_UNWRAPPED))
      .filter((op) => !(op in NOT_YET_WRAPPED))

    expect(uncovered).toEqual([])
  })

  it('does not request paths that are absent from the contract', async () => {
    const reached = await exerciseEveryMethod()
    const unknown = [...reached]
      .filter((op) => !(op in snapshot.operations))
      .filter((op) => !(op in WITHDRAWN_FROM_THE_CONTRACT))
      .filter((op) => !(op in REMOVED_BUT_STILL_CALLED))

    // A path the platform does not define means a typo or a stale route.
    expect(unknown).toEqual([])
  })

  it('still calls every route that was withdrawn without notice', async () => {
    const reached = await exerciseEveryMethod()
    const abandoned = Object.keys(WITHDRAWN_FROM_THE_CONTRACT).filter((op) => !reached.has(op))

    // The exception list must not outlive the methods it excuses: if a relay
    // method is ever deleted, its entry has to go with it.
    expect(abandoned).toEqual([])
  })

  it('notices when a withdrawn route comes back', async () => {
    const returned = Object.keys(WITHDRAWN_FROM_THE_CONTRACT).filter((op) => op in snapshot.operations)

    // Not a failure to fear: it means the platform restored the relay, and this
    // test is the reminder to delete the exception list above.
    expect(returned).toEqual([])
  })
})
