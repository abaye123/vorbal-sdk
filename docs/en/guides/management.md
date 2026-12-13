# Guide: the Management API

The Voice API runs calls inside one application. The Management API runs the
account around them: the organization, its apps, keys, numbers, sender IDs,
members, audit log, support tickets, usage and billing. This library wraps it
as a separate entry point, `@abaye123/vorbal-sdk/management`, so code that only places
calls never loads it.

---

## Connecting

```ts
import { ManagementClient } from '@abaye123/vorbal-sdk/management'

const mgmt = new ManagementClient({ apiKey: process.env.VORBAL_ORG_KEY! })
```

The credential is an **organization key** (`sk_...`), or a signed-in person's
access token passed as `accessToken`. An application key, the one the Voice API
takes, cannot call these endpoints.

A key belongs to one organization, and listing organizations needs no
permission, so this is how a key finds out where it belongs:

```ts
const { items: [org] } = await mgmt.organizations.list()
const acme = mgmt.organization(org!.id)
```

`organization(id)` sends nothing. It returns a scope that holds every resource
under that organization, so the id is not repeated on each call:
`acme.apps`, `acme.keys`, `acme.numbers`, `acme.senderIds`,
`acme.verifications`, `acme.members`, `acme.invitations`, `acme.auditEvents`,
`acme.tickets`, `acme.usage` and `acme.billing`.

Two operations live outside any organization and accept only a person's access
token: `mgmt.user.get()` and `mgmt.user.acceptInvitation(id)`.

---

## Changes are synchronous

A successful response means the change is already in effect. There is no
webhook to wait for and no job to poll. The one exception is a number's
`inboundStatus`, which can read `pending` for a few seconds after its inbound
app changes.

---

## Lists and pages

Every list returns one page:

```ts
const page = await acme.numbers.list({ type: 'phone', pageSize: 100 })
page.items          // PhoneNumber[]
page.nextPageToken  // pass back as pageToken, or null on the last page
```

and has a `listAll` twin that follows the tokens for you:

```ts
for await (const number of acme.numbers.listAll({ unassigned: true })) {
  console.log(number.number)
}
```

Only a missing token ends a list. A page can be short or even empty with more
to come, so do not stop on that. A token is valid only with the filters that
produced it.

---

## Updates are merge patches

`update()` methods send JSON Merge Patch (RFC 7396): a field you leave out is
not touched, `null` clears it, and an array replaces the whole list.

```ts
await acme.apps.update(appId, { webhookUrl: null })          // webhooks off
await acme.numbers.update('+97221234567', { smsSenderApps: [appId] })  // replaces only that list
```

`undefined` and a missing field mean the same thing, so spreading a partial
object is safe.

---

## Retries and idempotency

Every `POST` carries an `Idempotency-Key`, generated per call and reused, with
the same body bytes, on every retry. The platform keeps it for 24 hours: a retry
returns the original result instead of creating a second app or key. Pass your
own key to make a retry across process restarts safe:

```ts
await acme.apps.create({ description: 'IVR' }, { idempotencyKey: 'create-ivr-app-1' })
```

The transport retries `429`, `503`, `529` and `409 number_pending`, waiting as
long as the platform asks. A wait longer than `maxRetryDelayMs` (30 seconds by
default) is thrown instead: the caller ID verification limits answer `429` with
waits of hours, and that is a decision for you, not a sleep.

Two cases deserve care:

- **A key's secret is shown once.** If the answer to `keys.create()` or
  `keys.rotate()` is lost and the retry is answered from the idempotency
  record, the platform returns the key **without** its secret. The client then
  reports `secret: null`. The key exists but its value is gone: rotate it.
- **Verifications are not resent after a lost answer.** Starting one places a
  call or sends an SMS, and confirming one spends an attempt. The published
  contract does not declare an idempotency key on them, so a timeout surfaces as
  an error rather than a possible second call.

---

## Errors

Errors are the same classes the Voice API client throws, re-exported from this
entry, so one `catch` handles both. Branch on `error.code`, never on the
message. Every Management API error carries a `support_id`, which is on
`error.supportId`, and a ticket can quote it directly:

```ts
import { VoiceError } from '@abaye123/vorbal-sdk/management'

try {
  await acme.verifications.create({ number: '+18005550100' })
} catch (error) {
  if (error instanceof VoiceError && error.code === 'number_not_verifiable') {
    await acme.tickets.create({
      type: 'question',
      subject: 'Verifying a toll-free caller ID',
      message: 'Is there a way to present this number?',
      supportId: error.supportId ?? undefined,
    })
  }
}
```

Codes only the Management API returns: `mfa_required`, `number_pending`,
`organization_not_empty`, `sms_not_receivable` and `number_not_verifiable`.

Since 2026-12-11 a caller id verification that nothing can pay for answers
**402** with `package_required`, `package_exhausted`, `spending_limit_reached`
or `payment_overdue`, raised as `VoiceBillingBlockedError`, instead of
`403 minutes_required`, which is no longer returned.

---

## Keys, permissions and scope

```ts
const key = await acme.keys.create({
  name: 'IVR production',
  permissions: ['voice_api'],
  scope: [appId],
  expiresAt: '2027-12-31T00:00:00Z',
})
store(key.secret)  // shown only here
```

- `voice_api`, `sms` and `fax` are the data-plane permissions. Since
  2026-11-18 reading any resource needs its own `:read` permission; grant the
  read permission of everything the key reads, or those reads answer `403`.
- `scope` lists organization and app ids. `null` covers everything the
  organization reaches, but data-plane access then stays on its own apps. An
  empty list is refused, by this client and by the platform; a scope the
  platform *returns* empty means the key applies to nothing.

---

## Numbers and caller IDs

Phone and fax numbers share one collection, told apart by `type`. Each number
has an `inboundApp` and three app lists: `callerIdApps`, `smsSenderApps` and
`faxSenderApps`. A fax number accepts only empty caller ID and SMS lists, and a
phone number an empty fax list.

A number you hold with another carrier becomes a caller ID by verification:

```ts
const v = await acme.verifications.create({ number: '+97231234567', method: 'sms' })
// ...the code arrives by SMS...
const done = await acme.verifications.confirm(v.id, '123456')
```

With `method: 'call'` (the default) the platform calls the number and `v.code`
holds the code to key in during the call; poll `verifications.get()`. Only
Israeli landline and mobile numbers can be verified. The verified number then
appears in `senderIds.list()`, with a `status` per use: send from it only when
that use is `active`.

---

## Billing amounts are in agorot

Every amount under `billing` is an integer number of agorot, with or without VAT
as each field says. This is **not** the unit of the Voice API's card charge,
which takes shekels. Plan tiers work like tax brackets: each license or extra
number costs the tier its own position reaches.

---

## Not covered: the Restricted API

Entitlements, SIP devices, available numbers, acquiring a number, billing grants
and adding a sender ID belong to the Restricted API. It needs approval from
Vorbal, and this client does not wrap it.

---

## Keeping up with the contract

```sh
npm run check:contract -- --spec management
```

compares the published Management API contract with
`contract/management-fingerprint.json` and prints every change. The platform's
changelog has been more reliable than the contract: on 2026-12-09 the contract
still did not declare `Idempotency-Key` on verifications or on closing a ticket,
while the conventions say every create and colon-named method accepts it.
