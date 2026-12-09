import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ManagementClient } from '../src/management/index.js'

/**
 * Management API coverage, the counterpart of `coverage.test.ts`.
 *
 * Every method is invoked against a fake fetch and the operations it actually
 * requests are compared with `contract/management-fingerprint.json`, which
 * `node scripts/check-contract.mjs --spec management` maintains. It fails in
 * both directions: an operation the platform added shows up as unreached, and
 * a path the client gets wrong stops matching the contract.
 *
 * The Restricted API is a separate contract and is not in that snapshot.
 */

const snapshot = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'contract', 'management-fingerprint.json'), 'utf8'),
) as { operations: Record<string, { operationId: string }> }

const IDS: Record<string, string> = {
  org_1: '{organization}',
  app_1: '{app}',
  ak_1: '{key}',
  '%2B97221234567': '{number}',
  usr_1: '{user}',
  inv_1: '{invitation}',
  ev_1: '{event}',
  tk_1: '{ticket}',
  ver_1: '{verification}',
  'caller_ids/Sender1': '{kind}/{value}',
}

function toPattern(path: string): string {
  let out = path
  for (const [id, placeholder] of Object.entries(IDS)) out = out.replaceAll(id, placeholder)
  return out
}

async function exerciseEveryMethod(): Promise<Set<string>> {
  const hit = new Set<string>()
  const fakeFetch: typeof fetch = async (input, init) => {
    hit.add(`${init?.method ?? 'GET'} ${toPattern(new URL(String(input)).pathname)}`)
    return new Response(JSON.stringify({ id: 'x' }), { status: 200 })
  }

  const client = new ManagementClient({ apiKey: 'sk_test', baseUrl: 'https://gw.test', fetch: fakeFetch })
  const org = client.organization('org_1')
  const period = { startTime: '2026-11-01T00:00:00Z', endTime: '2026-12-01T00:00:00Z' }
  const number = '+97221234567'

  await client.organizations.list()
  await client.organizations.create({ name: 'Child' })
  await org.get()
  await org.update({ name: 'Renamed' })
  await org.delete()
  await org.listChildren()

  await org.apps.list()
  await org.apps.create({ description: 'x' })
  await org.apps.get('app_1')
  await org.apps.update('app_1', { disabled: true })
  await org.apps.delete('app_1')

  await org.keys.list()
  await org.keys.create({ name: 'k', permissions: ['voice_api'] })
  await org.keys.get('ak_1')
  await org.keys.update('ak_1', { name: 'k2' })
  await org.keys.revoke('ak_1')
  await org.keys.rotate('ak_1')

  await org.numbers.list()
  await org.numbers.add(number)
  await org.numbers.get(number)
  await org.numbers.update(number, { inboundApp: 'app_1' })
  await org.numbers.remove(number)
  await org.numbers.setRelease(number)
  await org.numbers.cancelRelease(number)

  await org.senderIds.list()
  await org.senderIds.setApps('caller_ids', 'Sender1', ['app_1'])
  await org.senderIds.remove('caller_ids', 'Sender1')

  await org.verifications.create({ number })
  await org.verifications.get('ver_1')
  await org.verifications.confirm('ver_1', '123456')

  await client.user.get()
  await client.user.acceptInvitation('inv_1')
  await org.members.list()
  await org.members.get('usr_1')
  await org.members.setRole('usr_1', 'viewer')
  await org.members.remove('usr_1')
  await org.invitations.list()
  await org.invitations.create({ email: 'a@example.com', role: 'viewer' })
  await org.invitations.get('inv_1')
  await org.invitations.revoke('inv_1')
  await org.invitations.resend('inv_1')

  await org.auditEvents.list()
  await org.auditEvents.get('ev_1')

  await org.tickets.list()
  await org.tickets.create({ type: 'question', subject: 's', message: 'm' })
  await org.tickets.get('tk_1')
  await org.tickets.close('tk_1')
  await org.tickets.listMessages('tk_1')
  await org.tickets.reply('tk_1', 'text')

  await org.usage.listCurrent()
  await org.usage.listSummaries(period)
  await org.usage.listSessions('app_1', period)
  await org.usage.listRooms('app_1', period)
  await org.usage.listRecordings('app_1', period)
  await org.usage.getPerformance('app_1')

  await org.billing.get()
  await org.billing.update({ overage: [{ meter: 'sms', policy: 'block' }] })
  await org.billing.listPlans()

  return hit
}

describe('Management API coverage', () => {
  it('reaches every operation in the management contract', async () => {
    const reached = await exerciseEveryMethod()
    const unreached = Object.keys(snapshot.operations).filter((op) => !reached.has(op))
    expect(unreached).toEqual([])
  })

  it('requests no path that is absent from the management contract', async () => {
    const reached = await exerciseEveryMethod()
    const unknown = [...reached].filter((op) => !(op in snapshot.operations))
    expect(unknown).toEqual([])
  })

  it('wraps nothing from the Restricted API', () => {
    const restricted = Object.keys(snapshot.operations).filter((op) =>
      /available-numbers|numbers:acquire|entitlements|sip|grants/.test(op),
    )
    expect(restricted).toEqual([])
  })
})
