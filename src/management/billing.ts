import { orgPath, type CallOptions, type ManagementTransport } from './transport.js'

// ------------------------------------------------------------------- types
//
// Every amount in this module is an integer number of **agorot**, the
// hundredth part of a shekel, as the platform documents it. Whether VAT is
// included differs by field and is stated on each one. This is not the unit of
// the Voice API's card charge, whose `amount` is in shekels: do not pass one
// to the other.

/**
 * The pools a billing cycle meters. `fax_line` (2026-12-11) is the sent faxes
 * of the fax lines held, shared by the account; its overage can `block` or
 * `continue` but not `upgrade`.
 */
export type BillingMeter = 'call_minutes' | 'outbound_minutes' | 'sms' | 'fax_line'

/**
 * What happens when a pool runs out (2026-11-18): `block` stops usage and cuts
 * calls in progress; `continue` goes on until the overage reaches `cap` and
 * charges it with the next renewal; `upgrade` buys the next larger package on
 * the card on file, and blocks when that fails.
 */
export type OveragePolicy = 'block' | 'continue' | 'upgrade'

/**
 * What a plan sells. `monthly_fee` and `one_time_fee` are charges with nothing
 * metered (2026-11-19); a monthly fee renews like a package.
 */
export type PlanProduct =
  | 'call_minutes'
  | 'outbound_minutes'
  | 'sms'
  | 'app_license'
  | 'extra_number'
  | 'monthly_fee'
  | 'one_time_fee'
  /**
   * A monthly line for one fax number (2026-12-11): `fax_line` receives without
   * limit and adds sent faxes to the account's pool, `fax_inbound_line` only
   * receives. Adding a fax number needs a free line, and letting an app send
   * from one needs a free sending line, or the request answers `409 conflict`.
   */
  | 'fax_line'
  | 'fax_inbound_line'
  | (string & {})

export interface BillingPackage {
  /** The plan id it was bought on. */
  plan: string
  /** The plan's name, when it has one. */
  name: string | null
  product:
    'call_minutes' | 'outbound_minutes' | 'monthly_fee' | 'fax_line' | 'fax_inbound_line' | (string & {})
  /**
   * Minutes it adds to the cycle; sent faxes for a `fax_line`; 1 for a monthly
   * fee and a `fax_inbound_line`.
   */
  quantity: number
  /** Agorot, before VAT. */
  amount: number
}

export interface CurrentCycle {
  startedAt: string
  /** When it ends and its monthly packages lapse. */
  endsAt: string
  /** Each lets one app be active and brings one number and 200 call minutes. */
  appLicenses: number
  /** Bought in this cycle. Use `appLicensePurchaseQuota.used` for the quota, since Vorbal can reset it. */
  appLicensesAdded: number
  /** Numbers beyond one per license. Each brings 200 call minutes too, since 2026-12-07. */
  extraNumbers: number
  /** What the next cycle keeps when no other quantity is chosen (2026-11-29). */
  extraNumbersKept: number
  /** Numbers the account and the organizations below it hold. */
  numbers: number
  meters: { meter: BillingMeter; included: number; used: number }[]
  packages: BillingPackage[]
  /** The renewal that pays for this cycle, while it is unpaid. */
  pastDue: {
    /** Agorot, including VAT. */
    amount: number
    becameDueAt: string
    /** Whether use stopped until it is paid. Message bundles keep working. */
    stopped: boolean
  } | null
  /**
   * When a number acquired now would be released because the next cycle does
   * not cover it. Null when it would stay, or cannot be acquired.
   */
  nextNumberReleasesAt: string | null
}

export interface NextCycle {
  startsAt: string
  appLicenses: number
  extraNumbers: number
  /** Those held now except the ones set to be released. */
  numbers: number
  /** Plan ids of the monthly packages it holds. Granted packages lapse. */
  packages: string[]
  /** What its renewal charges, in agorot including VAT. Null while no plan on sale prices it. */
  amount: number | null
  coupon: string | null
  /** What the coupon takes off, in agorot before VAT. */
  discount: number | null
}

export interface Overage {
  meter: BillingMeter
  policy: OveragePolicy
  /** Most overage charged in a cycle, in agorot before VAT. */
  cap: number
  /** Units used past the pool this cycle. */
  used: number
  /** What that costs, in agorot before VAT, up to `cap`. */
  amount: number
}

export interface Billing {
  /** Whether the organization has a billing account. Until it does, its apps keep the limits Vorbal sets. */
  billed: boolean
  /** Whether packages and licenses are bought here: only in the customer organization at the top. */
  purchasable: boolean
  /** Apps not disabled, here and below. The first purchase needs a license for each. */
  activeApps: number
  /**
   * How many app licenses can be bought in the current cycle. Replaced
   * `app_license_add_limit` on 2026-11-29. `value` is null when unlimited;
   * `resetsAt` is null before the first purchase starts a cycle; `adjustable`
   * means an increase can be requested by opening a ticket.
   */
  appLicensePurchaseQuota: {
    value: number | null
    used: number
    period: 'billing_cycle' | (string & {})
    resetsAt: string | null
    adjustable: boolean
  }
  /** Message bundles that still have messages and have not expired. */
  bundles: { id: string; messages: number; used: number; expiresAt: string }[]
  /** The card renewals are charged to; `updateUrl` appears after a refused charge. */
  card: { last4: string; updateUrl: string | null } | null
  /** Null until the organization is billed. */
  currentCycle: CurrentCycle | null
  /** Null until billed, and during a trial, which does not renew. */
  nextCycle: NextCycle | null
  /** Phone numbers no longer paid for and about to be lost. Null when none are. */
  numbersRelease: { count: number; releasesAt: string } | null
  overage: Overage[]
  /** The trial a new account starts with (2026-11-24). Null once it has bought. */
  trial: {
    state: 'active' | 'ended'
    dialAttempts: number
    /** Null when Vorbal granted outbound minutes, which lift the limit. */
    dialAttemptLimit: number | null
  } | null
}

/**
 * A JSON Merge Patch on billing. Requires `billing:write`. Takes effect from
 * the next renewal; packages and licenses are bought in the console.
 */
export interface UpdateBillingPatch {
  nextCycle?: {
    /**
     * Licenses to hold: no more than held and at least the active apps.
     * Numbers they no longer cover must first be released with
     * `numbers.setRelease()`, or this answers `409 conflict`. Null cancels a
     * pending change.
     */
    appLicenses?: number | null
    /**
     * Extra numbers to keep, no more than held (2026-11-29). Same release rule.
     * Null cancels the choice and keeps `extraNumbersKept`.
     */
    extraNumbers?: number | null
    /**
     * Plan ids of the minute packages to hold, at most one per product and
     * none larger than held. Null renews what is held. Monthly fees renew
     * either way.
     */
    packages?: string[] | null
    /**
     * Plan ids of the fax lines to hold, one per line, among those bought for
     * this cycle: enough for every fax number, and sending lines for every fax
     * number apps send from. Null renews the lines held. Since 2026-12-11.
     */
    faxLines?: string[] | null
  }
  /**
   * Per pool. `cap` is in agorot before VAT, kept when omitted, and cannot go
   * below the overage already used this cycle (`409`). During a trial any
   * change answers `409 conflict`.
   */
  overage?: { meter: BillingMeter; policy: OveragePolicy; cap?: number }[]
}

export interface Plan {
  id: string
  product: PlanProduct
  /**
   * Minutes or messages it holds; sent faxes for a `fax_line`; 1 for a fee and
   * for a `fax_inbound_line`. For `app_license` and
   * `extra_number`, the first license or number of the tier it applies to.
   */
  quantity: number
  /**
   * Agorot, before VAT; for licenses and extra numbers, per unit per month.
   *
   * Since 2026-11-30 tiers work like tax brackets: each license or extra
   * number costs the tier its own position reaches, not the tier the total
   * reaches. To estimate a charge, add up each position's tier.
   */
  amount: number
  /** Agorot per 1000 units beyond the package. */
  overagePer1000: number | null
  /** Sold only to the organizations it is assigned to, or through a coupon. */
  private: boolean
  name: string | null
  createdAt: string
  /** When it was taken off sale. Packages bought on it keep it until renewal. */
  retiredAt: string | null
  /** Months a message bundle stays usable. */
  validityMonths: number | null
}

export interface PlanList {
  /** Public plans by product and quantity, then private ones, then those the coupon sells. */
  plans: Plan[]
  /** VAT added to every plan amount when charged. */
  vatPercent: number
}

// --------------------------------------------------------------- resources

/** The organization's billing account. */
export class BillingResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /**
   * The current cycle, its licenses, packages and bundles, and the use of each
   * pool. Requires `billing:read`.
   */
  async get(options?: CallOptions): Promise<Billing> {
    return toBilling(await this.t.request<any>('GET', orgPath(this.organization, '/billing'), options))
  }

  /** Changes what the next renewal holds and the overage policies. Requires `billing:write`. */
  async update(patch: UpdateBillingPatch, options?: CallOptions): Promise<Billing> {
    const next = patch.nextCycle
    const raw = await this.t.request<any>('PATCH', orgPath(this.organization, '/billing'), {
      ...options,
      body: {
        next_cycle: next && {
          app_licenses: next.appLicenses,
          extra_numbers: next.extraNumbers,
          packages: next.packages,
          fax_lines: next.faxLines,
        },
        overage: patch.overage?.map((o) => ({ meter: o.meter, policy: o.policy, cap: o.cap })),
      },
    })
    return toBilling(raw)
  }

  /**
   * Every plan on sale to the organization. A `coupon` adds the private plans
   * it sells; an unknown, ended or used-up code answers `400` or `409`.
   * Requires `plans:read`.
   */
  async listPlans(options?: { coupon?: string } & CallOptions): Promise<PlanList> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/plans'), {
      ...options,
      query: { coupon: options?.coupon },
    })
    return { plans: (raw?.plans ?? []).map(toPlan), vatPercent: raw?.vat_percent }
  }
}

// ----------------------------------------------------------------- mapping

function toBilling(raw: any): Billing {
  const quota = raw.app_license_purchase_quota ?? {}
  const cc = raw.current_cycle
  const nc = raw.next_cycle
  return {
    billed: Boolean(raw.billed),
    purchasable: Boolean(raw.purchasable),
    activeApps: raw.active_apps,
    appLicensePurchaseQuota: {
      value: quota.value ?? null,
      used: quota.used ?? 0,
      period: quota.period,
      resetsAt: quota.resets_at ?? null,
      adjustable: Boolean(quota.adjustable),
    },
    bundles: (raw.bundles ?? []).map((b: any) => ({
      id: b.id,
      messages: b.messages,
      used: b.used,
      expiresAt: b.expires_at,
    })),
    card: raw.card ? { last4: raw.card.last4, updateUrl: raw.card.update_url ?? null } : null,
    currentCycle: cc
      ? {
          startedAt: cc.started_at,
          endsAt: cc.ends_at,
          appLicenses: cc.app_licenses,
          appLicensesAdded: cc.app_licenses_added,
          extraNumbers: cc.extra_numbers,
          extraNumbersKept: cc.extra_numbers_kept,
          numbers: cc.numbers,
          meters: (cc.meters ?? []).map((m: any) => ({ meter: m.meter, included: m.included, used: m.used })),
          packages: (cc.packages ?? []).map((p: any): BillingPackage => ({
            plan: p.plan,
            name: p.name ?? null,
            product: p.product,
            quantity: p.quantity,
            amount: p.amount,
          })),
          pastDue: cc.past_due
            ? {
                amount: cc.past_due.amount,
                becameDueAt: cc.past_due.became_due_at,
                stopped: Boolean(cc.past_due.stopped),
              }
            : null,
          nextNumberReleasesAt: cc.next_number_releases_at ?? null,
        }
      : null,
    nextCycle: nc
      ? {
          startsAt: nc.starts_at,
          appLicenses: nc.app_licenses,
          extraNumbers: nc.extra_numbers,
          numbers: nc.numbers,
          packages: nc.packages ?? [],
          amount: nc.amount ?? null,
          coupon: nc.coupon ?? null,
          discount: nc.discount ?? null,
        }
      : null,
    numbersRelease: raw.numbers_release
      ? { count: raw.numbers_release.count, releasesAt: raw.numbers_release.releases_at }
      : null,
    overage: (raw.overage ?? []).map((o: any): Overage => ({
      meter: o.meter,
      policy: o.policy,
      cap: o.cap,
      used: o.used,
      amount: o.amount,
    })),
    trial: raw.trial
      ? {
          state: raw.trial.state,
          dialAttempts: raw.trial.dial_attempts,
          dialAttemptLimit: raw.trial.dial_attempt_limit ?? null,
        }
      : null,
  }
}

function toPlan(raw: any): Plan {
  return {
    id: raw.id,
    product: raw.product,
    quantity: raw.quantity,
    amount: raw.amount,
    overagePer1000: raw.overage_per_1000 ?? null,
    private: Boolean(raw.private),
    name: raw.name ?? null,
    createdAt: raw.created_at,
    retiredAt: raw.retired_at ?? null,
    validityMonths: raw.validity_months ?? null,
  }
}
