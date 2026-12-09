import { describe, expect, it } from 'vitest'
import {
  ManagementClient,
  VoiceConflictError,
  VoiceConnectionError,
  VoiceError,
  VoiceRateLimitError,
  VoiceRouteNotFoundError,
  VoiceUnavailableError,
  VoiceValidationError,
  type ManagementRequestRecord,
} from '../src/management/index.js'

/**
 * Wire-level tests of the Management API client: what goes out on the socket
 * and how answers come back, without touching the platform.
 */

interface Captured {
  method: string
  url: string
  headers: Record<string, string>
  rawBody: string | undefined
}

type Reply = { status?: number; body?: unknown; text?: string; headers?: Record<string, string> } | Error

function clientWith(replies: Reply[] | ((call: Captured, n: number) => Reply), extra = {}) {
  const calls: Captured[] = []
  const records: ManagementRequestRecord[] = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const call: Captured = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: { ...((init?.headers ?? {}) as Record<string, string>) },
      rawBody: init?.body as string | undefined,
    }
    calls.push(call)
    const reply =
      typeof replies === 'function' ? replies(call, calls.length) : (replies[calls.length - 1] ?? {})
    if (reply instanceof Error) throw reply
    const status = reply.status ?? 200
    const text = reply.text ?? (reply.body === undefined ? '' : JSON.stringify(reply.body))
    return new Response(status === 204 ? null : text, { status, headers: reply.headers })
  }
  const client = new ManagementClient({
    apiKey: 'sk_test',
    baseUrl: 'https://gw.test/',
    fetch: fakeFetch,
    onRequest: (r) => records.push(r),
    ...extra,
  })
  return { client, calls, records, org: client.organization('org_1') }
}

const APP = {
  id: 'app_1',
  description: 'd',
  webhook_url: null,
  blocked_events: [],
  created_at: '2026-12-01T00:00:00Z',
}

describe('authentication and addressing', () => {
  it('sends the organization key as a bearer token, under /api/v1/organizations', async () => {
    const { org, calls } = clientWith([{ body: APP }])
    await org.apps.get('app_1')
    expect(calls[0]!.url).toBe('https://gw.test/api/v1/organizations/org_1/apps/app_1')
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk_test')
    expect(calls[0]!.headers['Operation-UUID']).toBeUndefined()
  })

  it('accepts an access token instead, and refuses both or neither', () => {
    expect(() => new ManagementClient({ accessToken: 'tok' })).not.toThrow()
    expect(() => new ManagementClient({})).toThrow(TypeError)
    expect(() => new ManagementClient({ apiKey: 'sk', accessToken: 'tok' })).toThrow(TypeError)
    expect(() => new ManagementClient({ apiKey: 'sk' }).organization('')).toThrow(TypeError)
  })

  it('encodes the + of an E.164 number in the path', async () => {
    const { org, calls } = clientWith([{ body: { number: '+97221234567' } }])
    await org.numbers.get('+97221234567')
    expect(calls[0]!.url).toBe('https://gw.test/api/v1/organizations/org_1/numbers/%2B97221234567')
  })

  it('addresses colon methods on the resource segment', async () => {
    const { org, calls } = clientWith([{ body: { id: 'ak_1', secret: 'sk_new' } }])
    await org.keys.rotate('ak_1')
    expect(calls[0]!.url).toBe('https://gw.test/api/v1/organizations/org_1/keys/ak_1:rotate')
    expect(calls[0]!.rawBody).toBeUndefined()
  })
})

describe('idempotency', () => {
  it('puts a key on POST and on nothing else', async () => {
    const { org, calls } = clientWith(() => ({ body: APP }))
    await org.apps.create({ description: 'd' })
    await org.apps.get('app_1')
    await org.apps.update('app_1', { description: 'e' })
    await org.apps.delete('app_1')
    expect(calls[0]!.headers['Idempotency-Key']).toMatch(/^[A-Za-z0-9._-]{1,128}$/)
    for (const call of calls.slice(1)) expect(call.headers['Idempotency-Key']).toBeUndefined()
  })

  it('uses a caller key, or none when given null', async () => {
    const { org, calls } = clientWith(() => ({ body: APP }))
    await org.apps.create({}, { idempotencyKey: 'mine-1' })
    await org.apps.create({}, { idempotencyKey: null })
    expect(calls[0]!.headers['Idempotency-Key']).toBe('mine-1')
    expect(calls[1]!.headers['Idempotency-Key']).toBeUndefined()
  })

  it('reuses the key and the exact bytes across a retried 503', async () => {
    const { org, calls } = clientWith([
      { status: 503, body: { code: 'unavailable', message: 'x' }, headers: { 'Retry-After': '0' } },
      { status: 201, body: APP },
    ])
    await org.apps.create({ description: 'd', blockedEvents: ['dtmf.received'] })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.headers['Idempotency-Key']).toBe(calls[0]!.headers['Idempotency-Key'])
    expect(calls[1]!.rawBody).toBe(calls[0]!.rawBody)
  })

  it('reports a key replayed without its secret as a null secret', async () => {
    const { org } = clientWith([
      { status: 201, body: { id: 'ak_1', name: 'k', permissions: [], scope: null } },
    ])
    const key = await org.keys.create({ name: 'k', permissions: ['voice_api'] })
    expect(key.secret).toBeNull()
  })
})

describe('JSON Merge Patch', () => {
  it('sends PATCH as merge-patch, omits undefined and keeps null', async () => {
    const { org, calls } = clientWith([{ body: APP }])
    await org.apps.update('app_1', { webhookUrl: null, description: undefined })
    expect(calls[0]!.headers['Content-Type']).toBe('application/merge-patch+json')
    expect(JSON.parse(calls[0]!.rawBody!)).toEqual({ webhook_url: null })
  })

  it('sends nested billing changes in wire names', async () => {
    const { org, calls } = clientWith([{ body: { billed: true } }])
    await org.billing.update({
      nextCycle: { extraNumbers: null, appLicenses: 3 },
      overage: [{ meter: 'call_minutes', policy: 'continue', cap: 10_000 }],
    })
    expect(JSON.parse(calls[0]!.rawBody!)).toEqual({
      next_cycle: { app_licenses: 3, extra_numbers: null },
      overage: [{ meter: 'call_minutes', policy: 'continue', cap: 10_000 }],
    })
  })
})

describe('retries', () => {
  it('honours Retry-After on a rate limit', async () => {
    const { org, calls } = clientWith([
      { status: 429, body: { code: 'rate_limited', message: 'slow' }, headers: { 'Retry-After': '0' } },
      { body: APP },
    ])
    await expect(org.apps.get('app_1')).resolves.toMatchObject({ id: 'app_1' })
    expect(calls).toHaveLength(2)
  })

  it('throws a wait longer than maxRetryDelayMs instead of sleeping', async () => {
    const { org, calls } = clientWith(
      [{ status: 429, body: { code: 'rate_limited', message: 'daily', retry_after: 3600 } }],
      { maxRetryDelayMs: 1000 },
    )
    const error = await org.verifications.create({ number: '+97221234567' }).catch((e) => e)
    expect(error).toBeInstanceOf(VoiceRateLimitError)
    expect(error.retryAfter).toBe(3600)
    expect(calls).toHaveLength(1)
  })

  it('repeats a PATCH that met number_pending', async () => {
    const { org, calls } = clientWith([
      { status: 409, body: { code: 'number_pending', message: 'pending', retry_after: 0 } },
      { body: { number: '+97221234567', inbound_app: 'app_1' } },
    ])
    const number = await org.numbers.update('+97221234567', { inboundApp: 'app_1' })
    expect(number.inboundApp).toBe('app_1')
    expect(calls).toHaveLength(2)
  })

  it('does not retry an ordinary conflict', async () => {
    const { org, calls } = clientWith([
      { status: 409, body: { code: 'organization_not_empty', message: 'no' } },
    ])
    await expect(org.delete()).rejects.toBeInstanceOf(VoiceConflictError)
    expect(calls).toHaveLength(1)
  })

  it('reads a plain-text 503 and backs off on its own schedule', async () => {
    const { org, calls } = clientWith([{ status: 503, text: 'Service Unavailable' }, { body: APP }])
    await org.apps.get('app_1')
    expect(calls).toHaveLength(2)
  })

  it('retries a lost answer to a read, but not to a verification', async () => {
    const read = clientWith([new TypeError('socket hang up'), { body: APP }])
    await read.org.apps.get('app_1')
    expect(read.calls).toHaveLength(2)

    const verify = clientWith([new TypeError('socket hang up'), { body: {} }])
    await expect(verify.org.verifications.create({ number: '+97221234567' })).rejects.toBeInstanceOf(
      VoiceConnectionError,
    )
    expect(verify.calls).toHaveLength(1)
  })

  it('gives up after maxRetries', async () => {
    const { org, calls } = clientWith(() => ({ status: 503, body: { code: 'unavailable', message: 'x' } }), {
      maxRetries: 1,
    })
    await expect(org.apps.get('app_1')).rejects.toBeInstanceOf(VoiceUnavailableError)
    expect(calls).toHaveLength(2)
  })
})

describe('errors', () => {
  it('surfaces support_id on every error and in the request record', async () => {
    const { org, records } = clientWith([
      { status: 400, body: { code: 'number_not_verifiable', message: 'no', support_id: 'sup_123' } },
    ])
    const error = await org.verifications.create({ number: '+18005550100' }).catch((e) => e)
    expect(error).toBeInstanceOf(VoiceValidationError)
    expect(error).toBeInstanceOf(VoiceError)
    expect(error.code).toBe('number_not_verifiable')
    expect(error.supportId).toBe('sup_123')
    expect(records[0]).toMatchObject({ status: 400, ok: false, supportId: 'sup_123' })
  })

  it('tells an unknown path from a missing resource', async () => {
    const { org } = clientWith([
      { status: 404, body: { code: 'not_found', message: 'No route matches this path' } },
    ])
    await expect(org.apps.get('app_1')).rejects.toBeInstanceOf(VoiceRouteNotFoundError)
  })

  it('refuses an empty key scope before sending', async () => {
    const { org, calls } = clientWith([])
    await expect(org.keys.update('ak_1', { scope: [] as unknown as [string] })).rejects.toThrow(TypeError)
    expect(calls).toHaveLength(0)
  })

  it('refuses app together with unassigned before sending', async () => {
    const { org, calls } = clientWith([])
    const both = { app: 'app_1', unassigned: true } as never
    await expect(org.numbers.list(both)).rejects.toThrow(TypeError)
    expect(calls).toHaveLength(0)
  })
})

describe('mapping and pagination', () => {
  it('maps snake_case to camelCase and fills the absent optional fields', async () => {
    const { org } = clientWith([
      {
        body: {
          number: '+97221234567',
          type: 'fax',
          inbound_app: null,
          inbound_status: 'pending',
          caller_id_apps: [],
          sms_sender_apps: [],
          fax_sender_apps: ['app_1'],
          created_at: '2026-12-01T00:00:00Z',
        },
      },
    ])
    expect(await org.numbers.get('+97221234567')).toEqual({
      number: '+97221234567',
      type: 'fax',
      inboundApp: null,
      inboundStatus: 'pending',
      callerIdApps: [],
      smsSenderApps: [],
      faxSenderApps: ['app_1'],
      createdAt: '2026-12-01T00:00:00Z',
      releasesAt: null,
    })
  })

  it('passes list filters as wire names', async () => {
    const { org, calls } = clientWith([{ body: { numbers: [] } }])
    await org.numbers.list({ type: 'phone', unassigned: true, pageSize: 10 })
    const url = new URL(calls[0]!.url)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      page_size: '10',
      type: 'phone',
      unassigned: 'true',
    })
  })

  it('follows next_page_token through an empty page until there is none', async () => {
    const { org, calls } = clientWith([
      { body: { apps: [APP], next_page_token: 't1' } },
      { body: { apps: [], next_page_token: 't2' } },
      { body: { apps: [{ ...APP, id: 'app_2' }] } },
    ])
    const ids: string[] = []
    for await (const app of org.apps.listAll({ pageSize: 1 })) ids.push(app.id)
    expect(ids).toEqual(['app_1', 'app_2'])
    expect(calls.map((c) => new URL(c.url).searchParams.get('page_token'))).toEqual([null, 't1', 't2'])
  })

  it('returns a page with a null token on the last page and on a null list', async () => {
    const { client } = clientWith([{ body: { organizations: null } }])
    expect(await client.organizations.list()).toEqual({ items: [], nextPageToken: null })
  })

  it('sends a usage period as start_time and end_time', async () => {
    const { org, calls } = clientWith([{ body: { sessions: [] } }])
    await org.usage.listSessions('app_1', { startTime: 'a', endTime: 'b' })
    const url = new URL(calls[0]!.url)
    expect(url.pathname).toBe('/api/v1/organizations/org_1/apps/app_1/usage/sessions')
    expect(url.searchParams.get('start_time')).toBe('a')
    expect(url.searchParams.get('end_time')).toBe('b')
  })

  it('resolves a 204 to undefined', async () => {
    const { org } = clientWith([{ status: 204 }])
    await expect(org.keys.revoke('ak_1')).resolves.toBeUndefined()
  })
})
