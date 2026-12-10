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
 * A person's role. Viewer reads; Billing adds plans and billing; Developer
 * adds apps, numbers, keys, the data plane and tickets; Admin holds every
 * permission; Owner adds deleting the organization and granting or removing
 * the owner role, which are not permissions and cannot be given to a key.
 */
export type Role = 'viewer' | 'billing' | 'developer' | 'admin' | 'owner'

export interface OrganizationRef {
  id: string
  name: string
}

export interface Member {
  user: { id: string; name: string; email: string }
  role: Role
  joinedAt: string
  /** The person (`usr_...`) who invited them. Null when a key did, or during setup. */
  invitedBy: string | null
  /**
   * Whether they enrolled a multi-factor factor. Null when it cannot be
   * determined right now; can lag a recent enrolment by a few minutes.
   */
  mfaEnrolled: boolean | null
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired'

export interface Invitation {
  id: string
  /** Lower case. */
  email: string
  role: Role
  status: InvitationStatus
  /** The organization the invitation is for. */
  organization: string
  /** The person (`usr_...`) who sent it. Null when a key did, or during setup. */
  invitedBy: string | null
  createdAt: string
  /** Seven days after sending; resending extends it. */
  expiresAt: string
}

/** The signed-in person behind an access token. */
export interface User {
  id: string
  name: string
  email: string
  /** Invitations are listed and accepted only for a verified address. */
  emailVerified: boolean
  memberships: { organization: OrganizationRef; role: Role }[]
  /** Pending invitations addressed to the person's verified email address. */
  invitations: { id: string; organization: OrganizationRef; role: Role; expiresAt: string }[]
}

export interface ListInvitationsOptions extends PageOptions, CallOptions {
  status?: InvitationStatus
}

// --------------------------------------------------------------- resources

/**
 * The people who belong to an organization. People who act in it through a
 * parent organization or Vorbal are not members.
 *
 * Since 2026-11-12 a key limited to some apps cannot read members,
 * invitations or the audit log.
 */
export class MembersResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /** Requires `members:read`. */
  async list(options?: PageOptions & CallOptions): Promise<Page<Member>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/members'), {
      ...options,
      query: pageQuery(options),
    })
    return toPage(raw, 'members', toMember)
  }

  /** Every member, page after page. */
  listAll(options?: PageOptions & CallOptions): AsyncGenerator<Member, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /** Requires `members:read`. */
  async get(user: string, options?: CallOptions): Promise<Member> {
    return toMember(
      await this.t.request<any>('GET', orgPath(this.organization, `/members/${segment(user)}`), options),
    )
  }

  /**
   * Changes a member's role, from their next request. Requires
   * `members:write`; only a role whose permissions you hold can be assigned,
   * only an owner can grant, change or remove the owner role, and the last
   * owner cannot be demoted.
   */
  async setRole(user: string, role: Role, options?: CallOptions): Promise<Member> {
    const raw = await this.t.request<any>('PATCH', orgPath(this.organization, `/members/${segment(user)}`), {
      ...options,
      body: { role },
    })
    return toMember(raw)
  }

  /**
   * Removes a member; access ends from their next request. Requires
   * `members:write`, except that anyone can remove themselves. The last owner
   * cannot be removed. Keys the person created keep working: find them with
   * `keys.list({ createdBy })` to rotate or revoke them.
   */
  async remove(user: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/members/${segment(user)}`), options)
  }
}

/** Invitations sent by an organization. */
export class InvitationsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /** Oldest first. Requires `members:read`. */
  async list(options?: ListInvitationsOptions): Promise<Page<Invitation>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/invitations'), {
      ...options,
      query: { ...pageQuery(options), status: options?.status },
    })
    return toPage(raw, 'invitations', toInvitation)
  }

  /** Every invitation, page after page. */
  listAll(options?: ListInvitationsOptions): AsyncGenerator<Invitation, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /**
   * Invites a person by email; the invitation expires after 7 days. Requires
   * `members:write`, and only to a role whose permissions you hold.
   *
   * Someone without a Vorbal sign-in is emailed at once. Someone who already
   * has one is not emailed (since 2026-11-13) and finds it in the console. An
   * address that is already a member or has a pending invitation answers
   * `409`; an email that cannot be sent answers `503` and creates nothing.
   * Sending is limited per organization, `429` with `retry_after`.
   */
  async create(options: { email: string; role: Role }, request?: PostOptions): Promise<Invitation> {
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/invitations'), {
      ...request,
      body: { email: options.email, role: options.role },
    })
    return toInvitation(raw)
  }

  /** Requires `members:read`. */
  async get(invitation: string, options?: CallOptions): Promise<Invitation> {
    const raw = await this.t.request<any>(
      'GET',
      orgPath(this.organization, `/invitations/${segment(invitation)}`),
      options,
    )
    return toInvitation(raw)
  }

  /** Revokes a pending invitation. Same permissions as creating it. */
  async revoke(invitation: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/invitations/${segment(invitation)}`), options)
  }

  /**
   * Sends the email again and extends the expiry to 7 days from now; an
   * expired pending invitation can be resent. Shares the sending limit. Takes
   * no body since 2026-11-29.
   */
  async resend(invitation: string, request?: PostOptions): Promise<Invitation> {
    const raw = await this.t.request<any>(
      'POST',
      orgPath(this.organization, `/invitations/${segment(invitation)}:resend`),
      request,
    )
    return toInvitation(raw)
  }
}

/** Operations of the signed-in person, outside any organization. */
export class UserResource {
  constructor(private readonly t: ManagementTransport) {}

  /**
   * The signed-in person, their memberships and the invitations waiting for
   * them. Only an access token can call this; a key cannot. A person with no
   * memberships still gets this, and every organization route answers `403`.
   */
  async get(options?: CallOptions): Promise<User> {
    const raw = await this.t.request<any>('GET', '/api/v1/user', options)
    return {
      id: raw.id,
      name: raw.name,
      email: raw.email,
      emailVerified: Boolean(raw.email_verified),
      memberships: (raw.memberships ?? []).map((m: any) => ({ organization: m.organization, role: m.role })),
      invitations: (raw.invitations ?? []).map((i: any) => ({
        id: i.id,
        organization: i.organization,
        role: i.role,
        expiresAt: i.expires_at,
      })),
    }
  }

  /**
   * Accepts an invitation and joins its organization with the invited role.
   * Only a signed-in person whose verified email matches can accept, never a
   * key, and only while it is pending and unexpired. Signing in never accepts
   * one. Takes no body since 2026-11-29.
   */
  async acceptInvitation(invitation: string, request?: PostOptions): Promise<Invitation> {
    const raw = await this.t.request<any>(
      'POST',
      `/api/v1/invitations/${segment(invitation)}:accept`,
      request,
    )
    return toInvitation(raw)
  }
}

// ----------------------------------------------------------------- mapping

function toMember(raw: any): Member {
  return {
    user: { id: raw.user?.id, name: raw.user?.name, email: raw.user?.email },
    role: raw.role,
    joinedAt: raw.joined_at,
    invitedBy: raw.invited_by ?? null,
    mfaEnrolled: raw.mfa_enrolled ?? null,
  }
}

function toInvitation(raw: any): Invitation {
  return {
    id: raw.id,
    email: raw.email,
    role: raw.role,
    status: raw.status,
    organization: raw.organization,
    invitedBy: raw.invited_by ?? null,
    createdAt: raw.created_at,
    expiresAt: raw.expires_at,
  }
}
