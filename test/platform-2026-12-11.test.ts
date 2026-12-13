import { describe, expect, it } from 'vitest'
import {
  VoiceBillingBlockedError,
  VoiceClient,
  VoiceQuotaExceededError,
  VoiceRateLimitError,
  errorFromResponse,
} from '../src/index.js'
import {
  ManagementClient,
  VoiceBillingBlockedError as ManagementBillingBlockedError,
} from '../src/management/index.js'

/**
 * The platform changes of 2026-12-11: billing blocks answer `402`, a monthly
 * fax limit answers `429`, and billing gains fax lines.
 */

function failing(status: number, body: Record<string, unknown>) {
  let attempts = 0
  const fakeFetch: typeof fetch = async () => {
    attempts++
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }
  const client = new VoiceClient({
    appUuid: 'app_test',
    apiKey: 'sk_test',
    baseUrl: 'https://gateway.test',
    fetch: fakeFetch,
  })
  return { client, attempts: () => attempts }
}

const dial = { to: '+972500000000', from: '+972747713905', ringTimeoutSec: 30, maxDurationSec: 60 }

describe('billing blocks outbound calls with 402 (2026-12-11)', () => {
  for (const code of ['package_required', 'package_exhausted', 'spending_limit_reached', 'payment_overdue']) {
    it(`raises ${code} as a billing block, once`, async () => {
      const { client, attempts } = failing(402, {
        code,
        message: 'You have used all the outbound minutes in your package for this billing cycle.',
      })
      const error = await client.sessions.dial(dial).catch((cause: unknown) => cause)

      expect(error).toBeInstanceOf(VoiceBillingBlockedError)
      expect((error as VoiceBillingBlockedError).code).toBe(code)
      expect((error as VoiceBillingBlockedError).retryable).toBe(false)
      // The platform's message is meant for the account owner, so it must survive.
      expect((error as Error).message).toContain('used all the outbound minutes')
      expect(attempts()).toBe(1)
    })
  }

  it('classifies a 402 with an unknown code as a billing block too', () => {
    const error = errorFromResponse({
      method: 'POST',
      path: '/v1/apps/app_test/sessions:dial',
      status: 402,
      body: { code: 'something_new', message: 'blocked' },
    })
    expect(error).toBeInstanceOf(VoiceBillingBlockedError)
  })

  it('still treats other monthly limits as a quota', () => {
    const error = errorFromResponse({
      method: 'POST',
      path: '/v1/apps/app_test/sessions:dial',
      status: 429,
      body: { code: 'resource_limit_exceeded', message: 'Monthly limit' },
    })
    expect(error).toBeInstanceOf(VoiceQuotaExceededError)
  })
})

describe('the monthly fax limit is a quota, not a rate limit (2026-12-11)', () => {
  it('does not retry a 429 from sending a fax, whatever its code', async () => {
    const { client, attempts } = failing(429, {
      code: 'too_many_requests',
      message: 'The monthly fax limit is reached',
    })
    const error = await client.messages
      .sendFax({ from: '+972747713905', to: '+97221234567', fileUuid: 'file-1' })
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(VoiceQuotaExceededError)
    expect(error).not.toBeInstanceOf(VoiceRateLimitError)
    expect(attempts()).toBe(1)
  })

  it('treats a 429 on sending a message as a quota when no code is sent', () => {
    const error = errorFromResponse({
      method: 'POST',
      path: '/v1/apps/app_test/messages',
      status: 429,
      body: { message: 'Limit reached' },
    })
    expect(error).toBeInstanceOf(VoiceQuotaExceededError)
  })

  it('keeps an explicit rate_limited on sending a message as a rate limit', () => {
    const error = errorFromResponse({
      method: 'POST',
      path: '/v1/apps/app_test/messages',
      status: 429,
      body: { code: 'rate_limited', message: 'Slow down' },
    })
    expect(error).toBeInstanceOf(VoiceRateLimitError)
  })

  it('keeps a 429 elsewhere a rate limit', () => {
    const error = errorFromResponse({
      method: 'GET',
      path: '/v1/apps/app_test/messages',
      status: 429,
      body: { message: 'Slow down' },
    })
    expect(error).toBeInstanceOf(VoiceRateLimitError)
  })
})

describe('Management API (2026-12-11)', () => {
  function management(status: number, body: unknown) {
    const sent: string[] = []
    let attempts = 0
    const fakeFetch: typeof fetch = async (_input, init) => {
      attempts++
      sent.push((init?.body as string | undefined) ?? '')
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
    }
    const client = new ManagementClient({ apiKey: 'sk_test', baseUrl: 'https://gw.test', fetch: fakeFetch })
    return { org: client.organization('org_1'), sent, attempts: () => attempts }
  }

  it('raises a verification nothing can pay for as a billing block', async () => {
    const { org, attempts } = management(402, { code: 'package_required', message: 'Your trial has ended.' })
    const error = await org.verifications.create({ number: '+97221234567' }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ManagementBillingBlockedError)
    expect(attempts()).toBe(1)
  })

  it('sends the fax lines to hold and a fax_line overage', async () => {
    const { org, sent } = management(200, { billed: true })
    await org.billing.update({
      nextCycle: { faxLines: ['plan_fax', 'plan_fax_in'] },
      overage: [{ meter: 'fax_line', policy: 'block' }],
    })
    expect(JSON.parse(sent[0]!)).toEqual({
      next_cycle: { fax_lines: ['plan_fax', 'plan_fax_in'] },
      overage: [{ meter: 'fax_line', policy: 'block' }],
    })
  })

  it('sends null to renew the fax lines held', async () => {
    const { org, sent } = management(200, { billed: true })
    await org.billing.update({ nextCycle: { faxLines: null } })
    expect(JSON.parse(sent[0]!)).toEqual({ next_cycle: { fax_lines: null } })
  })
})
