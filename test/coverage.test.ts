import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VoiceClient } from '../src/index.js'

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

const UUID = 'sess-1'
const ROOM = 'room-1'

/** Turns a concrete request path back into its templated form. */
function toPattern(path: string): string {
  return path.replace(`/${ROOM}`, '/{room_id}').replace(`/${UUID}`, '/{uuid}').replace(/\?.*$/, '')
}

async function exerciseEveryMethod(): Promise<Set<string>> {
  const hit = new Set<string>()

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    hit.add(`${init?.method ?? 'GET'} ${toPattern(url.pathname)}`)
    return new Response(
      JSON.stringify({
        operation_uuid: 'op',
        status: 'in_progress',
        sessions: [],
        rooms: [],
        members: [],
        has_more: false,
        room_id: ROOM,
        session_uuid: UUID,
        webhook_url: null,
      }),
      { status: 200 },
    )
  }

  const voice = new VoiceClient({ appUuid: 'a', apiKey: 'b', baseUrl: 'https://gw.test', fetch: fakeFetch })
  const relayFormat = {
    fromSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
    toSession: { encoding: 'pcm_s16le', sampleRate: 16000 },
  } as const
  await voice.sessions.list()
  await voice.sessions.get(UUID)
  await voice.sessions.answer(UUID)
  await voice.sessions.hangup(UUID)
  await voice.sessions.dial({ to: '+1', from: '+2', ringTimeoutSec: 30, maxDurationSec: 60 })
  await voice.sessions.connectWebsocket({ url: 'wss://h:443/p', mediaFormat: relayFormat })

  await voice.playback.play(UUID, { type: 'files', urls: ['a.wav'] })
  await voice.playback.pause(UUID)
  await voice.playback.resume(UUID)
  await voice.playback.restart(UUID)
  await voice.playback.stop(UUID)
  await voice.playback.seekForward(UUID, 1000)

  await voice.dtmf.collect(UUID)
  await voice.dtmf.cancelCollect(UUID)
  await voice.dtmf.send(UUID, [{ type: 'key', digit: '1' }])
  await voice.dtmf.cancelSend(UUID)

  await voice.recording.start(UUID)
  await voice.recording.stop(UUID)
  await voice.recording.mask(UUID)
  await voice.recording.unmask(UUID)

  await voice.rooms.list()
  await voice.rooms.create()
  await voice.rooms.get(ROOM)
  await voice.rooms.delete(ROOM)
  await voice.rooms.listMembers(ROOM)
  await voice.rooms.getMember(ROOM, UUID)
  await voice.rooms.addMember(ROOM, UUID)
  await voice.rooms.removeMember(ROOM, UUID)
  await voice.rooms.mute(UUID)
  await voice.rooms.unmute(UUID)
  await voice.rooms.setMemberVolume(UUID, 5)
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

  await voice.webhookConfig.get()
  await voice.webhookConfig.set('https://x/hook')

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
}

describe('API coverage', () => {
  it('reaches every endpoint in the contract that it claims to support', async () => {
    const reached = await exerciseEveryMethod()
    const uncovered = Object.keys(snapshot.operations)
      .filter((op) => !reached.has(op))
      .filter((op) => !(op in INTENTIONALLY_UNWRAPPED))

    expect(uncovered).toEqual([])
  })

  it('does not request paths that are absent from the contract', async () => {
    const reached = await exerciseEveryMethod()
    const unknown = [...reached].filter((op) => !(op in snapshot.operations))

    // A path the platform does not define means a typo or a stale route.
    expect(unknown).toEqual([])
  })
})
