import { describe, expect, it } from 'vitest'
import {
  EventRouter,
  VoiceClient,
  VoiceNotFoundError,
  VoiceRoomNotEmptyError,
  VoiceUsageNotAvailableError,
  errorFromResponse,
} from '../src/index.js'
import { normaliseEvent } from '../src/webhooks/normalise.js'

/**
 * The platform changes between 2026-11-04 and 2026-12-08, each pinned at the
 * level where it would otherwise fail: the wire body, the path, or the typed
 * event.
 */

interface Captured {
  method: string
  path: string
  body: any
  operationId: string | undefined
}

function capturing(respondWith: unknown = { operation_uuid: 'op-1', status: 'in_progress' }) {
  const calls: Captured[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const raw = init?.body as string | undefined
    calls.push({
      method: init?.method ?? 'GET',
      path: new URL(String(input)).pathname + new URL(String(input)).search,
      body: raw ? JSON.parse(raw) : undefined,
      operationId: ((init?.headers ?? {}) as Record<string, string>)['Operation-UUID'],
    })
    return new Response(JSON.stringify(respondWith), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const events = new EventRouter()
  const client = new VoiceClient({
    appUuid: 'app_test',
    apiKey: 'sk_test',
    baseUrl: 'https://gateway.test',
    fetch: fakeFetch,
    events,
  })
  return { client, calls, events }
}

const APP = '/v1/apps/app_test'

describe('room audiences replace muting (2026-11-04)', () => {
  it('sets an audience with a PUT addressed to the session', async () => {
    const { client, calls } = capturing({ room_id: 'room-1', status: 'in_progress' })
    const ack = await client.rooms.setAudience('sess-1', { type: 'nobody' })

    expect(calls[0]).toMatchObject({
      method: 'PUT',
      path: `${APP}/sessions/sess-1/room/audience`,
      body: { type: 'nobody' },
    })
    expect(ack).toEqual({ roomId: 'room-1', status: 'in_progress' })
  })

  it('keeps mute and unmute working by translating them to audiences', async () => {
    const { client, calls } = capturing({ room_id: 'room-1', status: 'in_progress' })
    await client.rooms.mute('sess-1')
    await client.rooms.unmute('sess-1')

    // The old routes are gone, so calling them would 404.
    expect(calls.map((c) => `${c.method} ${c.path} ${JSON.stringify(c.body)}`)).toEqual([
      `PUT ${APP}/sessions/sess-1/room/audience {"type":"nobody"}`,
      `PUT ${APP}/sessions/sess-1/room/audience {"type":"everyone"}`,
    ])
  })

  it('joins with an audience, and translates the deprecated muted flag', async () => {
    const { client, calls } = capturing({ room_id: 'room-1', status: 'in_progress' })
    await client.rooms.addParticipant('room-1', 'sess-1')
    await client.rooms.addParticipant('room-1', 'sess-1', { muted: true })
    await client.rooms.addParticipant('room-1', 'sess-1', {
      audience: { type: 'participants', participants: [{ uuid: 'sess-2', volume: 7 }] },
    })

    // Omitted means everyone, the platform's default; `muted` is refused upstream.
    expect(calls.map((c) => c.body)).toEqual([
      { session_uuid: 'sess-1' },
      { session_uuid: 'sess-1', audience: { type: 'nobody' } },
      {
        session_uuid: 'sess-1',
        audience: { type: 'participants', participants: [{ uuid: 'sess-2', volume: 7 }] },
      },
    ])
    expect(calls.every((c) => !('muted' in c.body))).toBe(true)
  })

  it('refuses the whisper lists the platform refuses, naming the rule', () => {
    const { client } = capturing()
    const whisper = (participants: Array<{ uuid: string; volume?: number }>) =>
      client.rooms.setAudience('sess-1', { type: 'participants', participants: participants as never })

    expect(() => whisper([])).toThrow(/at least one/)
    expect(() => whisper([{ uuid: 'sess-1' }])).toThrow(/itself/)
    expect(() => whisper([{ uuid: 'sess-2' }, { uuid: 'sess-2' }])).toThrow(/twice/)
    expect(() => whisper([{ uuid: 'sess-2', volume: 10 }])).toThrow(/between 1 and 9/)
    expect(() =>
      client.rooms.addParticipant('room-1', 'sess-1', { muted: true, audience: { type: 'everyone' } }),
    ).toThrow(/not both/)
  })

  it('reads the audience of a participant and derives the deprecated muted from it', async () => {
    const { client } = capturing({
      room_id: 'room-1',
      has_more: false,
      participants: [
        { uuid: 'a', audience: { type: 'everyone' }, status: 'joined' },
        { uuid: 'b', audience: { type: 'nobody' }, status: 'joined' },
        {
          uuid: 'c',
          audience: { type: 'participants', participants: [{ uuid: 'a', volume: 5 }] },
          status: 'joined',
        },
      ],
    })
    const { participants } = await client.rooms.listParticipants('room-1')

    expect(participants.every((p) => p.status === 'joined')).toBe(true)
    expect(participants.map((p) => [p.uuid, p.audience.type, p.muted])).toEqual([
      ['a', 'everyone', false],
      ['b', 'nobody', true],
      ['c', 'participants', true],
    ])
  })

  it('whispers through the room handle', async () => {
    const { client, calls } = capturing({ room_id: 'room-1', status: 'in_progress' })
    await client.room('room-1').whisper('sess-1', ['sess-2', { uuid: 'sess-3', volume: 3 }])

    expect(calls[0]!.body).toEqual({
      type: 'participants',
      participants: [{ uuid: 'sess-2' }, { uuid: 'sess-3', volume: 3 }],
    })
  })

  it('types the audience events and reports both outcomes to one listener', async () => {
    const { client, events } = capturing()
    const seen: unknown[] = []
    client
      .room('room-1')
      .onAudienceChange((uuid, audience, failure) => seen.push([uuid, audience.type, failure]))

    await events.dispatch(
      normaliseEvent(
        {
          aud: 'app_test',
          event: 'room.participant.audience_changed',
          session_uuid: 'sess-1',
          room_id: 'room-1',
          audience: { type: 'nobody' },
          timestamp: '2026-11-04T10:00:00.000Z',
        },
        null,
      ),
    )
    await events.dispatch(
      normaliseEvent(
        {
          aud: 'app_test',
          event: 'room.participant.audience_change_failed',
          session_uuid: 'sess-1',
          room_id: 'room-1',
          reason: 'execution_failed',
          audience: { type: 'participants', participants: [{ uuid: 'sess-2', volume: 5 }] },
          failed_participants: ['sess-3'],
          timestamp: '2026-11-05T10:00:00.000Z',
        },
        null,
      ),
    )

    expect(seen).toEqual([
      ['sess-1', 'nobody', undefined],
      ['sess-1', 'participants', { reason: 'execution_failed', failedParticipants: ['sess-3'] }],
    ])
  })
})

describe('participant status (2026-11-24)', () => {
  it('reports a participant that is still joining', async () => {
    const { client } = capturing({ uuid: 'sess-1', audience: { type: 'everyone' }, status: 'joining' })
    const participant = await client.rooms.getParticipant('room-1', 'sess-1')

    // Listed and counted toward the cap from acceptance, before it can hear anything.
    expect(participant.status).toBe('joining')
  })

  it('is null rather than invented when a deployment leaves it out', async () => {
    const { client } = capturing({ uuid: 'sess-1', audience: { type: 'everyone' } })
    expect((await client.rooms.getParticipant('room-1', 'sess-1')).status).toBeNull()
  })
})

describe('room voice activity timing (2026-11-05)', () => {
  it('sends the timing with the flag and reads back the effective values', async () => {
    const { client, calls } = capturing({
      room_id: 'room-1',
      voice_activity_events: true,
      voice_activity_config: { speech_duration_ms: 150, silence_duration_ms: 400 },
    })
    const room = await client.rooms.create({
      voiceActivityEvents: true,
      voiceActivity: { speechDurationMs: 150, silenceDurationMs: 400 },
    })

    expect(calls[0]!.body).toEqual({
      voice_activity_events: true,
      voice_activity_config: { speech_duration_ms: 150, silence_duration_ms: 400 },
    })
    expect(room.voiceActivityConfig).toEqual({ speechDurationMs: 150, silenceDurationMs: 400 })
  })

  it('refuses timing without the flag, which the platform answers with 400', async () => {
    const { client } = capturing()
    await expect(
      client.rooms.create({ voiceActivity: { speechDurationMs: 150, silenceDurationMs: 400 } }),
    ).rejects.toThrow(/requires voiceActivityEvents/)
  })

  it('lists each room with its voice activity settings', async () => {
    const { client } = capturing({
      has_more: false,
      rooms: [{ room_id: 'r', participant_count: 0, created_at: 't', voice_activity_events: false }],
    })
    const { rooms } = await client.rooms.list()
    expect(rooms[0]).toMatchObject({ voiceActivityEvents: false, voiceActivityConfig: null })
  })
})

describe('recording layouts (2026-11-04 and 2026-11-05)', () => {
  it('records both directions on two channels as dual', async () => {
    const { client, calls } = capturing({
      operation_uuid: 'op-1',
      status: 'in_progress',
      recording_uuid: 'rec_1',
    })
    await client.recording.start('sess-1', { channels: 'dual', direction: 'both' })
    expect(calls[0]!.body).toMatchObject({ channels: 'dual', direction: 'both' })
  })

  it('records one direction in mono', async () => {
    const { client, calls } = capturing({
      operation_uuid: 'op-1',
      status: 'in_progress',
      recording_uuid: 'rec_1',
    })
    await client.recording.start('sess-1', { direction: 'session_in' })
    // Mono is the default and the only layout a single direction allows.
    expect(calls[0]!.body).toMatchObject({ channels: 'mono', direction: 'session_in' })
  })

  it('refuses the layouts the platform refuses, saying why', async () => {
    const { client } = capturing()
    await expect(client.recording.start('sess-1', { channels: 'stereo' })).rejects.toThrow(/renamed 'dual'/)
    await expect(
      client.recording.start('sess-1', { channels: 'dual', direction: 'session_out' }),
    ).rejects.toThrow(/needs direction 'both'/)
  })

  it('rejects room.record() on a room recording failure instead of timing out', async () => {
    const { client, events } = capturing({ operation_uuid: 'op-1', status: 'in_progress' })
    const recording = client.room('room-1').record({ timeoutMs: 500 })
    await new Promise((r) => setTimeout(r, 0))
    await events.dispatch(
      normaliseEvent(
        {
          aud: 'app_test',
          event: 'recording.failed',
          room_id: 'room-1',
          recording_uuid: 'rec_1',
          error: 'recording unavailable',
          media_url: '',
          timestamp: '2026-11-11T10:00:00.000Z',
        },
        null,
      ),
    )
    await expect(recording).rejects.toMatchObject({ name: 'VoiceCommandFailedError' })
  })

  it('types a room recording failure, which carries a room and no session', () => {
    const event = normaliseEvent(
      {
        aud: 'app_test',
        event: 'recording.failed',
        room_id: 'room-1',
        recording_uuid: 'rec_1',
        operation_uuid: 'op-1',
        error: 'recording unavailable',
        media_url: '',
        timestamp: '2026-11-11T10:00:00.000Z',
      },
      null,
    )
    expect(event).toMatchObject({ event: 'recording.failed', roomId: 'room-1', recordingUuid: 'rec_1' })
    expect((event as { sessionUuid?: string }).sessionUuid).toBeUndefined()
  })
})

describe('deleting an occupied room (2026-11-04)', () => {
  it('surfaces room_not_empty as its own error', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ code: 'room_not_empty', message: 'Room is not empty' }), { status: 409 })
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })

    await expect(client.rooms.delete('room-1')).rejects.toBeInstanceOf(VoiceRoomNotEmptyError)
  })

  it('evicts every participant and waits for each to leave before deleting', async () => {
    const order: string[] = []
    const events = new EventRouter()
    const fakeFetch: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname
      order.push(`${init?.method ?? 'GET'} ${path}`)
      if (init?.method === 'GET') {
        return new Response(
          JSON.stringify({
            has_more: false,
            participants: [{ uuid: 'sess-1', audience: { type: 'everyone' }, status: 'joined' }],
          }),
        )
      }
      if (init?.method === 'DELETE' && path.endsWith('/participants/sess-1')) {
        queueMicrotask(
          () =>
            void events.dispatch(
              normaliseEvent(
                {
                  aud: 'a',
                  event: 'room.participant.left',
                  session_uuid: 'sess-1',
                  room_id: 'room-1',
                  reason: 'removed',
                  timestamp: 't',
                },
                null,
              ),
            ),
        )
      }
      if (init?.method === 'DELETE' && path.endsWith('/rooms/room-1')) {
        queueMicrotask(
          () =>
            void events.dispatch(
              normaliseEvent(
                { aud: 'a', event: 'room.deleted', room_id: 'room-1', reason: 'closed', timestamp: 't' },
                null,
              ),
            ),
        )
      }
      return new Response(JSON.stringify({ room_id: 'room-1', status: 'in_progress' }), { status: 202 })
    }
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
      events,
    })

    await expect(
      client.room('room-1').delete({ evictParticipants: true, timeoutMs: 500 }),
    ).resolves.toMatchObject({
      event: 'room.deleted',
    })
    expect(order).toEqual([
      'GET /v1/apps/a/rooms/room-1/participants',
      'DELETE /v1/apps/a/rooms/room-1/participants/sess-1',
      'DELETE /v1/apps/a/rooms/room-1',
    ])
  })
})

describe('playback (2026-11-11 to 2026-11-24)', () => {
  it('plays a direct MP3 live stream', async () => {
    const { client, calls } = capturing()
    await client.playback.play('sess-1', {
      type: 'stream',
      url: 'https://radio.test/live.mp3',
      format: 'mp3',
    })
    expect(calls[0]!.body).toEqual({ type: 'stream', url: 'https://radio.test/live.mp3', format: 'mp3' })
  })

  it('reads the category from error and the finer cause from reason', () => {
    const event = normaliseEvent(
      {
        aud: 'app_test',
        event: 'playback.failed',
        session_uuid: 'sess-1',
        operation_uuid: 'op-1',
        error: 'media_unavailable',
        reason: 'unsupported_format',
        urls: ['https://radio.test/live'],
        timestamp: '2026-11-23T10:00:00.000Z',
      },
      null,
    )
    expect(event).toMatchObject({ error: 'media_unavailable', reason: 'unsupported_format' })
  })

  it('names both in the error a failed wait rejects with', async () => {
    const { client, calls, events } = capturing()
    const played = client.call('sess-1').play(['https://cdn.test/a.wav'], { timeoutMs: 500 })
    await new Promise((r) => setTimeout(r, 0))
    await events.dispatch(
      normaliseEvent(
        {
          aud: 'app_test',
          event: 'playback.failed',
          session_uuid: 'sess-1',
          operation_uuid: calls[0]!.operationId,
          error: 'media_unavailable',
          reason: 'source_unavailable',
          urls: [],
          timestamp: 't',
        },
        null,
      ),
    )
    await expect(played).rejects.toThrow('Command failed: media_unavailable (source_unavailable)')
  })
})

describe('digit collection patterns (2026-12-06)', () => {
  it('still sends ordinary digit patterns untouched', async () => {
    const { client, calls } = capturing()
    for (const regex of ['^[0-9]{4,6}$', '^\\d{4}$', '^#?[0-9]*$', '[$]\\{']) {
      await client.dtmf.collect('sess-1', { regex })
    }
    expect(calls.map((c) => c.body.validation.regex)).toEqual([
      '^[0-9]{4,6}$',
      '^\\d{4}$',
      '^#?[0-9]*$',
      '[$]\\{',
    ])
  })

  it('refuses the patterns the platform now refuses, naming the rule', async () => {
    const { client } = capturing()
    const collect = (regex: string) => client.dtmf.collect('sess-1', { regex })

    await expect(collect('^1${2}')).rejects.toThrow(/followed by '\{'/)
    await expect(collect("^1$\\'{2}")).rejects.toThrow(/followed by '\{'/)
    await expect(collect('\\Q1\\E')).rejects.toThrow(/\\Q/)
    await expect(collect('^1\n$')).rejects.toThrow(/control character/)
    // Counted in characters: 256 Hebrew letters are 512 bytes and still allowed.
    await expect(collect('א'.repeat(256))).resolves.toBeDefined()
    await expect(collect('1'.repeat(257))).rejects.toThrow(/256 characters/)
  })
})

describe('dialling (2026-11-05 to 2026-11-30)', () => {
  const timing = { ringTimeoutSec: 30, maxDurationSec: 60 }

  it('forwards a live call with the caller ID taken from it, and no from', async () => {
    const { client, calls } = capturing({ session_uuid: 's-2', status: 'in_progress' })
    await client.sessions.dial({ to: '+972500000000', forwardedSessionUuid: 'sess-in', ...timing })
    expect(calls[0]).toMatchObject({ path: `${APP}/sessions:dial` })
    expect(calls[0]!.body).toEqual({
      to: '+972500000000',
      forwarded_session_uuid: 'sess-in',
      ring_timeout_sec: 30,
      max_duration_sec: 60,
    })
  })

  it('translates the deprecated callerIdSessionUuid, dropping the from it was paired with', async () => {
    const { client, calls } = capturing({ session_uuid: 's-2', status: 'in_progress' })
    await client.sessions.dial({
      to: '+972500000000',
      from: '+972747713905',
      callerIdSessionUuid: 'sess-in',
      ...timing,
    })
    // The platform refuses from together with forwarded_session_uuid.
    expect(calls[0]!.body).toEqual({
      to: '+972500000000',
      forwarded_session_uuid: 'sess-in',
      ring_timeout_sec: 30,
      max_duration_sec: 60,
    })
  })

  it('rings a browser identity', async () => {
    const { client, calls } = capturing({ session_uuid: 's-3', status: 'in_progress' })
    await client.sessions.dial({ to: { identity: 'agent-1' }, ...timing })
    expect(calls[0]!.body).toEqual({
      to: { identity: 'agent-1' },
      ring_timeout_sec: 30,
      max_duration_sec: 60,
    })
  })

  it('refuses what the platform refuses, naming the conflict', async () => {
    const { client } = capturing()
    const dial = (options: object) => client.sessions.dial({ ...timing, ...options } as never)

    await expect(dial({ to: '+1', from: '+2', trunkId: 'hot-1' })).rejects.toThrow(/trunkId/)
    await expect(dial({ to: { identity: 'a' }, from: '+2' })).rejects.toThrow(/identity takes no from/)
    await expect(dial({ to: '+1', from: '+2', forwardedSessionUuid: 's' })).rejects.toThrow(/leave from off/)
  })
})

describe('app configuration (2026-11-08 to 2026-11-29)', () => {
  it('reads the fax numbers and a room cap that may be null', async () => {
    const { client, calls } = capturing({
      app_uuid: 'app_test',
      webhook_url: null,
      blocked_webhook_events: [],
      inbound_phone_numbers: [],
      outbound_caller_ids: [],
      sms_identities: [],
      fax_numbers: ['+97231234567'],
      inbound_fax_numbers: ['+97231234568'],
      limits: {
        max_rooms: null,
        max_participants_per_room: null,
        monthly_call_minutes: 0,
        monthly_dial_attempts: 0,
        monthly_messages: 0,
      },
    })
    const app = await client.app.get()

    expect(calls[0]).toMatchObject({ method: 'GET', path: APP })
    expect(app.faxNumbers).toEqual(['+97231234567'])
    expect(app.inboundFaxNumbers).toEqual(['+97231234568'])
    expect(app.limits.maxRooms).toBeNull()
    // Removed with the limit itself on 2026-11-08.
    expect(app.limits.maxConcurrentDialSetups).toBeNull()
  })

  it('refuses an empty webhook URL, which the platform answers with 400', async () => {
    const { client, calls } = capturing()
    await expect(client.app.setWebhookUrl('')).rejects.toThrow(/null to stop webhooks/)
    expect(calls).toHaveLength(0)
  })
})

describe('the paginated message list (2026-11-28)', () => {
  function pages(...bodies: unknown[]) {
    const asked: string[] = []
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input))
      asked.push(url.search)
      return new Response(JSON.stringify(bodies[asked.length - 1]), { status: 200 })
    }
    const client = new VoiceClient({
      appUuid: 'a',
      apiKey: 'b',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })
    return { client, asked }
  }
  const msg = (id: string) => ({
    message_uuid: id,
    channel: 'sms',
    direction: 'outbound',
    content: { type: 'text', text: 'x' },
  })

  it('reads one page and hands back the token', async () => {
    const { client, asked } = pages({ messages: [msg('m1')], next_page_token: 'tok' })
    const page = await client.messages.listPage({ pageSize: 1 })
    expect(asked).toEqual(['?page_size=1'])
    expect(page.messages.map((m) => m.messageUuid)).toEqual(['m1'])
    expect(page.nextPageToken).toBe('tok')
  })

  it('keeps list() meaning every message, across short and empty pages', async () => {
    const { client, asked } = pages(
      { messages: [msg('m1')], next_page_token: 't1' },
      { messages: [], next_page_token: 't2' },
      { messages: [msg('m2')] },
    )
    const all = await client.messages.list()

    // An empty page with a token is not the end; only a missing token is.
    expect(all.map((m) => m.messageUuid)).toEqual(['m1', 'm2'])
    expect(asked).toEqual(['?page_size=200', '?page_size=200&page_token=t1', '?page_size=200&page_token=t2'])
  })
})

describe('fax (2026-11-18 to 2026-11-20)', () => {
  it('uploads a PDF as multipart with no JSON content type and no idempotency key', async () => {
    let seen: { headers: Record<string, string>; body: unknown; url: string } | undefined
    const fakeFetch: typeof fetch = async (input, init) => {
      seen = { url: String(input), headers: init?.headers as Record<string, string>, body: init?.body }
      return new Response(
        JSON.stringify({
          file_uuid: 'file_1',
          media_type: 'application/pdf',
          size_bytes: 4,
          expires_at: 'later',
        }),
        { status: 201 },
      )
    }
    const client = new VoiceClient({
      appUuid: 'app_test',
      apiKey: 'k',
      baseUrl: 'https://gw.test',
      fetch: fakeFetch,
    })
    const file = await client.files.upload(new Uint8Array([37, 80, 68, 70]), { filename: 'menu.pdf' })

    expect(seen!.url).toBe('https://gw.test/v1/apps/app_test/files')
    expect(seen!.headers['Content-Type']).toBeUndefined()
    expect(seen!.headers['Idempotency-Key']).toBeUndefined()
    const part = (seen!.body as FormData).get('file') as File
    expect(part.name).toBe('menu.pdf')
    expect(part.type).toBe('application/pdf')
    expect(file).toEqual({
      fileUuid: 'file_1',
      mediaType: 'application/pdf',
      sizeBytes: 4,
      expiresAt: 'later',
    })
  })

  it('sends a fax as a document message', async () => {
    const { client, calls } = capturing({
      message_uuid: 'msg_1',
      channel: 'fax',
      direction: 'outbound',
      sending_status: 'queued',
      delivery_status: 'pending',
      pages: 3,
      created_at: 't',
    })
    const sent = await client.messages.sendFax({
      from: '+97231234567',
      to: '+97237654321',
      fileUuid: 'file_1',
    })

    expect(calls[0]).toMatchObject({ method: 'POST', path: `${APP}/messages` })
    expect(calls[0]!.body).toEqual({
      channel: 'fax',
      from: '+97231234567',
      to: '+97237654321',
      content: { type: 'document', file_uuid: 'file_1' },
    })
    expect(sent).toMatchObject({ channel: 'fax', pages: 3, sendingStatus: 'queued', to: '+97237654321' })
  })

  it('still sends a plain SMS when no channel is named', async () => {
    const { client, calls } = capturing({ message_uuid: 'msg_2', channel: 'sms', sending_status: 'queued' })
    await client.messages.send({ from: 'Example', to: '+972500000000', text: 'hi' })
    expect(calls[0]!.body).toEqual({
      channel: 'sms',
      from: 'Example',
      to: '+972500000000',
      content: { type: 'text', text: 'hi' },
    })
  })

  it('reads a received fax with its document', async () => {
    const { client } = capturing({
      message_uuid: 'msg_3',
      channel: 'fax',
      direction: 'inbound',
      to: '+97237654321',
      content: {
        type: 'document',
        file_uuid: 'file_9',
        media_url: 'https://files.test/x',
        expires_at: 'soon',
      },
      created_at: 't',
    })
    const message = await client.messages.get('msg_3')
    expect(message.document).toEqual({
      fileUuid: 'file_9',
      mediaUrl: 'https://files.test/x',
      expiresAt: 'soon',
    })
    expect(message.text).toBeUndefined()
    expect(message.from).toBeUndefined()
  })

  it('types the fax events', () => {
    const progress = normaliseEvent(
      {
        aud: 'app_test',
        event: 'message.progress',
        message_uuid: 'msg_1',
        channel: 'fax',
        direction: 'outbound',
        pages: 25,
        pages_delivered: 10,
        timestamp: 't',
      },
      null,
    )
    expect(progress).toMatchObject({ event: 'message.progress', pages: 25, pagesDelivered: 10 })

    const received = normaliseEvent(
      {
        aud: 'app_test',
        event: 'message.received',
        message_uuid: 'msg_3',
        channel: 'fax',
        direction: 'inbound',
        to: '+97237654321',
        content: { type: 'document', file_uuid: 'file_9' },
        timestamp: 't',
      },
      null,
    )
    expect(received.event).toBe('message.received')
    expect('raw' in received).toBe(false)
  })
})

describe('browser calling (2026-11-05 to 2026-12-06)', () => {
  it('creates a token and hands back the connection details', async () => {
    const { client, calls } = capturing({
      client_token_id: 'ct_1',
      identity: 'agent-1',
      protocol: 'sip_wss',
      ws_url: 'wss://sip.test',
      sip_uri: 'sip:agent-1@sip.test',
      username: 'ct_1',
      password: 'secret',
      ice_servers: [],
      created_at: 'a',
      expires_at: 'b',
    })
    const token = await client.clientTokens.create({ identity: 'agent-1', ttlSeconds: 600 })

    expect(calls[0]).toMatchObject({ method: 'POST', path: `${APP}/client_tokens` })
    expect(calls[0]!.body).toEqual({ identity: 'agent-1', ttl_seconds: 600 })
    expect(token).toMatchObject({
      clientTokenId: 'ct_1',
      wsUrl: 'wss://sip.test',
      password: 'secret',
      iceServers: [],
    })
  })

  it('refuses an identity the platform refuses', async () => {
    const { client, calls } = capturing()
    await expect(client.clientTokens.create({ identity: 'Agent 1' })).rejects.toThrow(/identity must be/)
    expect(calls).toHaveLength(0)
  })

  it('lists, reads and revokes tokens', async () => {
    const listed = {
      client_token_id: 'ct_1',
      identity: 'agent-1',
      registered: true,
      last_used_at: null,
      created_at: 'a',
      expires_at: 'b',
    }
    const { client, calls } = capturing({ client_tokens: [listed], ...listed })

    expect(await client.clientTokens.list({ identity: 'agent-1' })).toEqual([
      {
        clientTokenId: 'ct_1',
        identity: 'agent-1',
        registered: true,
        lastUsedAt: null,
        createdAt: 'a',
        expiresAt: 'b',
      },
    ])
    await client.clientTokens.get('ct_1')
    await client.clientTokens.revoke('ct_1')

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET ${APP}/client_tokens?identity=agent-1`,
      `GET ${APP}/client_tokens/ct_1`,
      `DELETE ${APP}/client_tokens/ct_1`,
    ])
  })

  it('types the online status events and the identity of a browser session', () => {
    const offline = normaliseEvent(
      { aud: 'app_test', event: 'client.offline', identity: 'agent-1', reason: 'replaced', timestamp: 't' },
      null,
    )
    expect(offline).toMatchObject({ event: 'client.offline', identity: 'agent-1', reason: 'replaced' })

    const created = normaliseEvent(
      {
        aud: 'app_test',
        event: 'session.created',
        session_uuid: 's',
        type: 'webrtc',
        identity: 'agent-1',
        caller_id: '',
        did: '',
        timestamp: 't',
      },
      null,
    )
    expect(created).toMatchObject({ type: 'webrtc', identity: 'agent-1' })
  })
})

describe('session usage (2026-11-14)', () => {
  it('reads what an ended session measured', async () => {
    const { client, calls } = capturing({
      session_uuid: 'sess-1',
      direction: 'outbound',
      leg: 'phone',
      outcome: 'answered',
      created_at: 'a',
      answered_at: 'b',
      ended_at: 'c',
      setup_ms: 1200,
      connected_ms: 60_000,
      usage_ms: 0,
      billable: true,
    })
    const usage = await client.sessions.usage('sess-1')

    expect(calls[0]).toMatchObject({ method: 'GET', path: `${APP}/sessions/sess-1/usage` })
    // 0, not null: an answered outbound call is billed in outbound minutes only.
    expect(usage).toMatchObject({
      leg: 'phone',
      outcome: 'answered',
      connectedMs: 60_000,
      usageMs: 0,
      billable: true,
    })
    expect(usage).not.toHaveProperty('notBillableReason')
  })

  it('reports usage not yet recorded as a retryable not-found', () => {
    const error = errorFromResponse({
      method: 'GET',
      path: '/v1/apps/app_test/sessions/sess-1/usage',
      status: 404,
      body: { code: 'usage_not_available', message: 'Usage is not available yet' },
    })
    expect(error).toBeInstanceOf(VoiceUsageNotAvailableError)
    expect(error).toBeInstanceOf(VoiceNotFoundError)
    expect(error.retryable).toBe(true)
  })
})

/**
 * Found on a live call on 2026-12-10: every recording event carries the id of
 * the command that started the recording, so a stop that waited for its own id
 * timed out while the event had long arrived.
 */
describe('stopping a recording (live, 2026-12-10)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0))
  const recordingEvent = (event: string, fields: Record<string, unknown>) =>
    normaliseEvent(
      { aud: 'app_test', event, media_url: 'm', expires_at: 'e', timestamp: 't', ...fields },
      null,
    )

  for (const [kind, scope] of [
    ['session', { session_uuid: 'sess-1' }],
    ['room', { room_id: 'room-1' }],
  ] as const) {
    it(`resolves a ${kind} recording's stop on the event that carries the start id`, async () => {
      const { client, calls, events } = capturing()
      const owner = kind === 'session' ? client.call('sess-1') : client.room('room-1')

      const starting = owner.record()
      await tick()
      const startId = calls[0]!.operationId
      expect(startId).toBeDefined()
      const ids = { ...scope, operation_uuid: startId, recording_uuid: 'rec_1' }
      await events.dispatch(recordingEvent('recording.became_available', ids))
      const recording = await starting

      let settled = false
      const stopping = recording.stop().finally(() => (settled = true))
      await tick()
      expect(calls[1]!.operationId).not.toBe(startId)

      // Another recording of the same owner ending is not this one ending.
      await events.dispatch(
        recordingEvent('recording.ended', { ...scope, operation_uuid: 'other', recording_uuid: 'rec_2' }),
      )
      await tick()
      expect(settled).toBe(false)

      await events.dispatch(recordingEvent('recording.ended', { ...ids, duration: 12 }))
      await expect(stopping).resolves.toMatchObject({ recordingUuid: 'rec_1', duration: 12 })
    })
  }
})
