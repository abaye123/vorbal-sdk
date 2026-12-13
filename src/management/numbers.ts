import {
  orgPath,
  pageQuery,
  paginate,
  segment,
  toPage,
  type CallOptions,
  type ManagementTransport,
  type Page,
  type PageOptions,
  type PostOptions,
} from './transport.js'

// ------------------------------------------------------------------- types

/**
 * `phone` receives and places calls and sends text messages; `fax` receives
 * and sends faxes. Since 2026-11-30 fax numbers live in the same collection,
 * and the `/fax-numbers` routes are gone.
 */
export type NumberType = 'phone' | 'fax'

/** One of the organization's numbers. */
export interface PhoneNumber {
  /** E.164, such as `+97221234567`. Also the id in the path. */
  number: string
  type: NumberType
  /** The app that receives its calls, or for a fax number its faxes. Null when none does. */
  inboundApp: string | null
  /**
   * `pending` while the latest change to `inboundApp` is still being applied;
   * it becomes `active` within seconds.
   */
  inboundStatus: 'active' | 'pending'
  /**
   * Apps that may present it as caller ID. Replaced `outbound_apps` on
   * 2026-11-13. Always empty for a fax number.
   */
  callerIdApps: string[]
  /** Apps that may send text messages from it (2026-11-13). Always empty for a fax number. */
  smsSenderApps: string[]
  /** Apps that may send faxes from it (2026-11-30). Always empty for a phone number. */
  faxSenderApps: string[]
  /** When the organization received the number. */
  createdAt: string
  /**
   * When the number is released, which is the start of the next billing cycle.
   * Null when no release is set, and always for a fax number.
   */
  releasesAt: string | null
}

/** The filters {@link ListNumbersOptions} shares with every list. */
export interface ListNumbersBase extends PageOptions, CallOptions {
  /** Only numbers of this type. Without it fax numbers are listed too, since 2026-11-30. */
  type?: NumberType
}

/**
 * Filters for {@link NumbersResource.list}.
 *
 * `app` and `unassigned` (2026-12-07) cannot be combined: the platform answers
 * `400`, and the type makes the combination unrepresentable.
 */
export type ListNumbersOptions = ListNumbersBase &
  (
    | {
        /**
         * Only numbers this app uses: as `inbound_app` or in any of the three
         * app lists. An app outside the organization or the key's scope answers
         * `404`.
         */
        app?: string
        unassigned?: never
      }
    | {
        app?: never
        /** Only numbers no app uses. A key limited to some apps lists none. */
        unassigned?: boolean
      }
  )

/**
 * A JSON Merge Patch on a number. Each list replaces the current list as a
 * whole and leaves the other lists alone; `null` or an empty list allows none.
 *
 * A fax number accepts only empty `callerIdApps` and `smsSenderApps`, and a
 * phone number only an empty `faxSenderApps`; anything else answers `400`.
 * The patch field `outbound_apps` is refused since 2026-11-13.
 */
export interface UpdateNumberPatch {
  /** Null stops delivering calls, or faxes, to any app. */
  inboundApp?: string | null
  callerIdApps?: string[] | null
  smsSenderApps?: string[] | null
  faxSenderApps?: string[] | null
}

export type SenderIdKind = 'caller_ids' | 'sms_senders'

/**
 * Whether a sender ID can be used, separately as a caller ID and as an SMS
 * sender. `pending_approval`: no app can use it yet; `rejected`: see
 * `rejectionReason`. Introduced on 2026-11-29; the platform asks clients to
 * handle every value because a use may need approval in the future.
 */
export type SenderIdStatus = 'active' | 'pending_approval' | 'rejected' | (string & {})

/** A caller ID or SMS sender the organization may use besides its own numbers. */
export interface SenderId {
  /** E.164, or for an SMS sender also a name of 1 to 11 English letters and digits with a letter. */
  value: string
  /** The apps given this sender ID. */
  apps: string[]
  status: SenderIdStatus
  /** Present when `status` is `rejected`. */
  rejectionReason: string | null
  /**
   * Whether the organization verified the number by call or SMS (2026-12-01).
   * Only these can be removed with `numbers:write`. Use this, not the presence
   * of `expiresAt`, to tell them apart: a sender ID Vorbal adds can lapse too.
   */
  verified: boolean
  /** When it lapses and its apps stop using it. Null when it does not lapse. */
  expiresAt: string | null
}

export interface SenderIds {
  /** Numbers the apps may present as caller ID besides the organization's own. */
  callerIds: SenderId[]
  /** Senders the apps may send text messages from besides the organization's own numbers. */
  smsSenders: SenderId[]
}

export type VerificationMethod = 'call' | 'sms' | (string & {})

/**
 * `calling` and `answered` belong to a call, `sent` to an SMS; both end as
 * `verified` or `failed`. The platform added `sent` on 2026-11-28 and asks
 * clients to expect more.
 */
export type VerificationStatus = 'calling' | 'answered' | 'sent' | 'verified' | 'failed' | (string & {})

export type VerificationFailureReason =
  | 'no_answer'
  | 'call_failed'
  | 'wrong_code'
  | 'no_input'
  | 'code_expired'
  | 'not_recorded'
  | 'not_activated'
  | 'call_ended'
  | 'not_delivered'
  | 'unavailable'
  | (string & {})

export interface Verification {
  id: string
  /** E.164. */
  number: string
  method: VerificationMethod
  status: VerificationStatus
  /**
   * The code to key in during the call, present while a verification by call
   * is in progress. A code sent by SMS is never returned.
   */
  code: string | null
  codeExpiresAt: string
  /** How many codes can still be tried, while an SMS verification waits for one. */
  attemptsLeft: number | null
  failureReason: VerificationFailureReason | null
  /** When the verified number lapses. */
  expiresAt: string | null
  createdAt: string
}

export interface CreateVerificationOptions {
  /**
   * An Israeli landline or mobile number in E.164. Since 2026-12-08 anything
   * else, such as a 1-800 number, an M2M number or a number outside Israel, is
   * refused with `400 number_not_verifiable`.
   */
  number: string
  /**
   * `call` (the default) calls the number and returns the code to key in
   * within two minutes; the call is recorded. `sms` texts a code to confirm
   * within 10 minutes with {@link VerificationsResource.confirm}. Since
   * 2026-12-08 a landline may be verified by SMS too; a number whose carrier
   * cannot deliver it is refused with `422 sms_not_receivable`, uncharged.
   */
  method?: 'call' | 'sms'
  /**
   * The apps to give the number to, for calls and text messages. Omit it to
   * give it to every app of the organization (since 2026-11-28); an empty list
   * gives it to none. A use the number already has keeps its apps.
   */
  apps?: string[]
}

// --------------------------------------------------------------- resources

/** The organization's phone and fax numbers. */
export class NumbersResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /**
   * Requires `numbers:read`. A key limited to some apps sees only the numbers
   * those apps use.
   */
  async list(options?: ListNumbersOptions): Promise<Page<PhoneNumber>> {
    if (options?.app !== undefined && options.unassigned !== undefined) {
      throw new TypeError('numbers.list(): app and unassigned cannot be combined')
    }
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/numbers'), {
      ...options,
      query: {
        ...pageQuery(options),
        type: options?.type,
        app: options?.app,
        unassigned: options?.unassigned,
      },
    })
    return toPage(raw, 'numbers', toNumber)
  }

  /** Every number, page after page. */
  listAll(options?: ListNumbersOptions): AsyncGenerator<PhoneNumber, void, undefined> {
    return paginate(
      (pageToken) => this.list({ ...options, pageToken } as ListNumbersOptions),
      options?.pageToken,
    )
  }

  /**
   * Gives one of the parent's numbers to this organization, which must be its
   * child: call it on the child, as a member or key of the parent. Any use of
   * the number by the parent's apps is cleared first. A key limited to some
   * apps answers `403` (since 2026-11-18). Only Vorbal gives fax numbers.
   * Requires `numbers:write`.
   *
   * Acquiring a new number is part of the Restricted API, which this client
   * does not wrap.
   */
  async add(number: string, options?: { type?: NumberType }, request?: PostOptions): Promise<PhoneNumber> {
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/numbers'), {
      ...request,
      body: { number, type: options?.type },
    })
    return toNumber(raw)
  }

  /** Requires `numbers:read`. */
  async get(number: string, options?: CallOptions): Promise<PhoneNumber> {
    return toNumber(
      await this.t.request<any>('GET', orgPath(this.organization, `/numbers/${segment(number)}`), options),
    )
  }

  /**
   * Sets which app receives the number's calls or faxes and which apps may
   * use it. Returns after the change is applied. Requires `numbers:write`; a
   * key limited to some apps can assign only those apps.
   *
   * While the number's previous change is still being applied the platform
   * answers `409 number_pending` with `retry_after`, and repeating the request
   * completes the change. The transport does that within `maxRetryDelayMs`.
   */
  async update(number: string, patch: UpdateNumberPatch, options?: CallOptions): Promise<PhoneNumber> {
    const raw = await this.t.request<any>(
      'PATCH',
      orgPath(this.organization, `/numbers/${segment(number)}`),
      {
        ...options,
        body: {
          inbound_app: patch.inboundApp,
          caller_id_apps: patch.callerIdApps,
          sms_sender_apps: patch.smsSenderApps,
          fax_sender_apps: patch.faxSenderApps,
        },
      },
    )
    return toNumber(raw)
  }

  /**
   * Takes a number back from this child organization to its parent, after
   * clearing its use by the child's apps. Call it on the child, as a member or
   * key of the parent; to move a number between two children, remove it from
   * one and add it to the other. A key limited to some apps answers `403`.
   * Only Vorbal takes fax numbers back. Requires `numbers:write`.
   */
  async remove(number: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/numbers/${segment(number)}`), options)
  }

  /**
   * Releases the number when the next billing cycle starts; until then it
   * works as before. Holding fewer app licenses or extra numbers needs the
   * numbers they no longer cover released first. A fax number cannot be
   * released. Requires `numbers:write`, and `billing:write` on the paying
   * organization. Added 2026-11-24.
   */
  async setRelease(number: string, options?: CallOptions): Promise<PhoneNumber> {
    const raw = await this.t.request<any>(
      'PUT',
      orgPath(this.organization, `/numbers/${segment(number)}/release`),
      options,
    )
    return toNumber(raw)
  }

  /**
   * Keeps a number that was to be released. Answers `409` while a reduction
   * set for the next cycle needs the release: cancel that first. Same
   * permissions as {@link setRelease}.
   */
  async cancelRelease(number: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/numbers/${segment(number)}/release`), options)
  }
}

/**
 * Caller IDs and SMS senders besides the organization's own numbers. They
 * belong to the organization and are given to apps since 2026-11-22.
 */
export class SenderIdsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /**
   * Requires `sender_ids:read`. A number verified by call or SMS lapses in
   * both uses a year after verification. Its status as a caller ID and as an
   * SMS sender can differ.
   */
  async list(options?: CallOptions): Promise<SenderIds> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/sender_ids'), options)
    return {
      callerIds: (raw?.caller_ids ?? []).map(toSenderId),
      smsSenders: (raw?.sms_senders ?? []).map(toSenderId),
    }
  }

  /**
   * Sets the complete list of apps that may use the sender ID, as caller ID
   * (`caller_ids`) or to send text messages (`sms_senders`); an empty list
   * allows none. Returns once those apps can use an `active` sender ID; one
   * that is not active keeps the list for when it is approved. Requires
   * `numbers:write`; a key limited to some apps changes only those apps.
   */
  async setApps(kind: SenderIdKind, value: string, apps: string[], options?: CallOptions): Promise<SenderId> {
    const raw = await this.t.request<any>(
      'PATCH',
      orgPath(this.organization, `/sender_ids/${segment(kind)}/${segment(value)}`),
      { ...options, body: { apps } },
    )
    return toSenderId(raw)
  }

  /**
   * Removes one use of a sender ID; a value that is both a caller ID and an SMS
   * sender stays in the other list, so send one request per kind to remove
   * both. Returns once its apps can no longer use it. With `numbers:write` this
   * removes only a number the organization verified (`verified: true`); any
   * other needs `sender_ids:write`, which only Vorbal grants. Added 2026-11-29.
   */
  async remove(kind: SenderIdKind, value: string, options?: CallOptions): Promise<void> {
    await this.t.request(
      'DELETE',
      orgPath(this.organization, `/sender_ids/${segment(kind)}/${segment(value)}`),
      options,
    )
  }
}

/**
 * Caller ID verification: proving the organization may present a number it
 * holds with another carrier. With the right code the number joins its caller
 * IDs and SMS senders for one year; verifying again extends the year.
 *
 * Every operation here requires `numbers:write`. By default an organization
 * may verify each number up to 10 times and up to 50 different numbers in 24
 * hours, both methods together, and a number is sent at most one SMS code a
 * minute; beyond that the platform answers `429` with the time until the limit
 * next allows it (since 2026-11-29). That wait is usually far longer than the
 * transport's `maxRetryDelayMs`, so the error is thrown rather than slept on.
 */
export class VerificationsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /**
   * Starts a verification by call or SMS.
   *
   * Costs outbound minutes: an answered call uses its duration, at least one
   * minute, and an SMS uses a message from an SMS package or, without one, an
   * outbound minute. When nothing can pay for it the platform answers `402`
   * with `package_required`, `package_exhausted`, `spending_limit_reached` or
   * `payment_overdue`, raised as `VoiceBillingBlockedError`; its `message`
   * says what to fix. Before 2026-12-11 this was `403 minutes_required`.
   *
   * Not resent after a timeout or a dropped connection: the published
   * contract does not declare `Idempotency-Key` on this operation, although
   * the platform's conventions say every create accepts it, so a blind resend
   * could call the number twice. The key is sent anyway.
   */
  async create(options: CreateVerificationOptions, request?: PostOptions): Promise<Verification> {
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/verifications'), {
      ...request,
      retryIndeterminate: false,
      body: { number: options.number, method: options.method, apps: options.apps },
    })
    return toVerification(raw)
  }

  /** Where a verification stands. Poll this while a call is in progress. */
  async get(verification: string, options?: CallOptions): Promise<Verification> {
    const raw = await this.t.request<any>(
      'GET',
      orgPath(this.organization, `/verifications/${segment(verification)}`),
      options,
    )
    return toVerification(raw)
  }

  /**
   * Confirms the code an SMS verification sent. The right code makes it
   * `verified`; a wrong one leaves it `sent` with fewer `attemptsLeft`, and the
   * third makes it `failed`. Answers `409 conflict` when the verification is
   * not waiting for an SMS code. Not resent after a lost answer, because a
   * resend would spend an attempt or meet that `409`.
   */
  async confirm(verification: string, code: string, request?: PostOptions): Promise<Verification> {
    const raw = await this.t.request<any>(
      'POST',
      orgPath(this.organization, `/verifications/${segment(verification)}:confirm`),
      { ...request, retryIndeterminate: false, body: { code } },
    )
    return toVerification(raw)
  }
}

// ----------------------------------------------------------------- mapping

function toNumber(raw: any): PhoneNumber {
  return {
    number: raw.number,
    type: raw.type ?? 'phone',
    inboundApp: raw.inbound_app ?? null,
    inboundStatus: raw.inbound_status,
    callerIdApps: raw.caller_id_apps ?? [],
    smsSenderApps: raw.sms_sender_apps ?? [],
    faxSenderApps: raw.fax_sender_apps ?? [],
    createdAt: raw.created_at,
    releasesAt: raw.releases_at ?? null,
  }
}

function toSenderId(raw: any): SenderId {
  return {
    value: raw.value,
    apps: raw.apps ?? [],
    status: raw.status,
    rejectionReason: raw.rejection_reason ?? null,
    verified: Boolean(raw.verified),
    expiresAt: raw.expires_at ?? null,
  }
}

function toVerification(raw: any): Verification {
  return {
    id: raw.id,
    number: raw.number,
    method: raw.method ?? 'call',
    status: raw.status,
    code: raw.code ?? null,
    codeExpiresAt: raw.code_expires_at,
    attemptsLeft: raw.attempts_left ?? null,
    failureReason: raw.failure_reason ?? null,
    expiresAt: raw.expires_at ?? null,
    createdAt: raw.created_at,
  }
}
