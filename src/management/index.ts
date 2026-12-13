/**
 * `@abaye123/vorbal-sdk/management`: a typed client for the Vorbal Management API.
 *
 * @module
 */
import { AuditEventsResource } from './audit.js'
import { BillingResource } from './billing.js'
import { KeysResource } from './keys.js'
import { InvitationsResource, MembersResource, UserResource } from './members.js'
import { NumbersResource, SenderIdsResource, VerificationsResource } from './numbers.js'
import {
  AppsResource,
  OrganizationsResource,
  type Organization,
  type UpdateOrganizationPatch,
} from './organizations.js'
import { TicketsResource } from './tickets.js'
import {
  ManagementTransport,
  type CallOptions,
  type ManagementTransportOptions,
  type Page,
  type PageOptions,
} from './transport.js'
import { UsageResource } from './usage.js'

export type ManagementClientOptions = ManagementTransportOptions

/**
 * A client for the Vorbal Management API: the organization, its apps, keys,
 * numbers, sender IDs, members, audit log, tickets, usage and billing.
 *
 * Authenticate with an organization key (`apiKey: 'sk_...'`) or a signed-in
 * person's access token (`accessToken`). Application keys cannot call these
 * endpoints. Every route lives under `/api/v1/organizations/...`, apart from
 * `/api/v1/user` and accepting an invitation. Every change is synchronous: a
 * successful response means it is already in effect.
 *
 * ```ts
 * const mgmt = new ManagementClient({ apiKey: process.env.VORBAL_ORG_KEY! })
 * const { items: [org] } = await mgmt.organizations.list()
 * const acme = mgmt.organization(org!.id)
 * for await (const number of acme.numbers.listAll({ unassigned: true })) console.log(number.number)
 * ```
 *
 * **Not covered: the Restricted API.** Entitlements, SIP devices, available
 * numbers, acquiring a number (`numbers:acquire`), billing grants and adding
 * a sender ID (`POST sender_ids`) are published in a separate contract that
 * needs approval from Vorbal, and this client does not wrap them.
 *
 * Errors are the same classes the Voice API client throws, so
 * `error instanceof VoiceError` holds for both; `error.supportId` carries
 * the `support_id` every Management API error has had since 2026-11-20.
 */
export class ManagementClient {
  readonly transport: ManagementTransport
  /** The organizations the credential belongs to, their children, and creating a child. */
  readonly organizations: OrganizationsResource
  /** The signed-in person and accepting invitations. Access tokens only. */
  readonly user: UserResource

  constructor(options: ManagementClientOptions) {
    this.transport = new ManagementTransport(options)
    this.organizations = new OrganizationsResource(this.transport)
    this.user = new UserResource(this.transport)
  }

  /** Everything addressed under one organization. Cheap: it sends nothing. */
  organization(id: string): OrganizationScope {
    return new OrganizationScope(this.transport, this.organizations, id)
  }
}

/** The resources of one organization, as returned by {@link ManagementClient.organization}. */
export class OrganizationScope {
  readonly apps: AppsResource
  readonly keys: KeysResource
  readonly numbers: NumbersResource
  readonly senderIds: SenderIdsResource
  readonly verifications: VerificationsResource
  readonly members: MembersResource
  readonly invitations: InvitationsResource
  readonly auditEvents: AuditEventsResource
  readonly tickets: TicketsResource
  readonly usage: UsageResource
  readonly billing: BillingResource

  constructor(
    transport: ManagementTransport,
    private readonly organizations: OrganizationsResource,
    readonly id: string,
  ) {
    if (typeof id !== 'string' || id === '') throw new TypeError('An organization id is required')
    this.apps = new AppsResource(transport, id)
    this.keys = new KeysResource(transport, id)
    this.numbers = new NumbersResource(transport, id)
    this.senderIds = new SenderIdsResource(transport, id)
    this.verifications = new VerificationsResource(transport, id)
    this.members = new MembersResource(transport, id)
    this.invitations = new InvitationsResource(transport, id)
    this.auditEvents = new AuditEventsResource(transport, id)
    this.tickets = new TicketsResource(transport, id)
    this.usage = new UsageResource(transport, id)
    this.billing = new BillingResource(transport, id)
  }

  /** See {@link OrganizationsResource.get}. */
  get(options?: CallOptions): Promise<Organization> {
    return this.organizations.get(this.id, options)
  }

  /** See {@link OrganizationsResource.update}. */
  update(patch: UpdateOrganizationPatch, options?: CallOptions): Promise<Organization> {
    return this.organizations.update(this.id, patch, options)
  }

  /** See {@link OrganizationsResource.delete}. */
  delete(options?: CallOptions): Promise<void> {
    return this.organizations.delete(this.id, options)
  }

  /** See {@link OrganizationsResource.listChildren}. */
  listChildren(options?: PageOptions & CallOptions): Promise<Page<Organization>> {
    return this.organizations.listChildren(this.id, options)
  }

  /** See {@link OrganizationsResource.listAllChildren}. */
  listAllChildren(options?: PageOptions & CallOptions): AsyncGenerator<Organization, void, undefined> {
    return this.organizations.listAllChildren(this.id, options)
  }
}

export {
  ManagementTransport,
  MANAGEMENT_BASE_URL,
  paginate,
  type CallOptions,
  type ManagementErrorBody,
  type ManagementErrorCode,
  type ManagementRequestOptions,
  type ManagementRequestRecord,
  type ManagementTransportOptions,
  type Page,
  type PageOptions,
  type PostOptions,
} from './transport.js'
export * from './organizations.js'
export * from './keys.js'
export * from './numbers.js'
export * from './members.js'
export * from './audit.js'
export * from './tickets.js'
export * from './usage.js'
export * from './billing.js'

/*
 * The error classes, re-exported so that code importing only this entry can
 * test `instanceof` against the same classes the transport throws.
 */
export {
  VoiceAuthError,
  VoiceBillingBlockedError,
  VoiceConflictError,
  VoiceConnectionError,
  VoiceError,
  VoiceForbiddenError,
  VoiceNotFoundError,
  VoiceRateLimitError,
  VoiceRequestInProgressError,
  VoiceRouteNotFoundError,
  VoiceUnavailableError,
  VoiceValidationError,
  retryAfterSeconds,
} from '../errors.js'
