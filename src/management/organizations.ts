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

export interface Organization {
  /** `org_...` */
  id: string
  name: string
  /**
   * Whether signed-in people need multi-factor authentication here. A parent's
   * setting also applies to its children. Not enforced yet, so it is false
   * unless it was set before 2026-11-24.
   */
  requireMfa: boolean
  createdAt: string
}

export interface CreateOrganizationOptions {
  /** 1 to 128 characters. */
  name: string
  /**
   * The organization to create the child under. Needed only by a signed-in
   * person who belongs to more than one organization; a key always creates
   * under its own.
   */
  parent?: string
  /**
   * Refused with `400` when true since 2026-11-24: the requirement was never
   * enforced. Kept for the day it is.
   */
  requireMfa?: boolean
}

/** A JSON Merge Patch: omitted fields are left as they are. */
export interface UpdateOrganizationPatch {
  name?: string
  /**
   * `true` is refused with `400` unless it is already on (since 2026-11-24). A
   * child cannot turn it off while its parent requires it.
   */
  requireMfa?: boolean
}

export interface App {
  /** `app_...`. The same id the Voice API addresses as `/v1/apps/{app_uuid}`. */
  id: string
  description: string
  /** Null while webhooks are off. */
  webhookUrl: string | null
  /** Event types that are not delivered. Empty delivers every event. */
  blockedEvents: string[]
  createdAt: string
  /**
   * When the app was disabled, or null while it is active. A disabled app takes
   * no app license and cannot place, receive or send anything; its keys and
   * inbound numbers stop working, its configuration and numbers are kept.
   */
  disabledAt: string | null
}

export interface CreateAppOptions {
  /** Up to 1024 characters. */
  description?: string
  /** Omit to leave webhooks off. */
  webhookUrl?: string
  blockedEvents?: string[]
}

/** A JSON Merge Patch: omitted fields are left as they are, `null` clears. */
export interface UpdateAppPatch {
  /** An empty string removes the description (accepted since 2026-11-15). */
  description?: string
  /** Null turns webhooks off. */
  webhookUrl?: string | null
  /** Null or an empty list delivers every event. */
  blockedEvents?: string[] | null
  /**
   * True disables the app, false enables it again. On a billed account
   * enabling takes a free app license, and with every license in use the
   * request fails with `409 conflict`. Since 2026-11-24 a refused update no
   * longer changes this as a side effect.
   */
  disabled?: boolean
}

// --------------------------------------------------------------- resources

/**
 * Organizations: the one you hold a credential for, and the child
 * organizations it manages. A child cannot have children of its own.
 */
export class OrganizationsResource {
  constructor(private readonly t: ManagementTransport) {}

  /**
   * The organizations the credential belongs to: for a key, the one that owns
   * it; for a signed-in person, every organization they are a member of. Needs
   * no permission, so it is also the way to find out which organization a key
   * belongs to (`GET /api/v1/whoami` existed for one day and was removed on
   * 2026-11-18). Organizations reached only through a parent are not listed;
   * see {@link listChildren}.
   */
  async list(options?: PageOptions & CallOptions): Promise<Page<Organization>> {
    const raw = await this.t.request<any>('GET', '/api/v1/organizations', {
      ...options,
      query: pageQuery(options),
    })
    return toPage(raw, 'organizations', toOrganization)
  }

  /** Every organization {@link list} returns, page after page. */
  listAll(options?: PageOptions & CallOptions): AsyncGenerator<Organization, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /** The child organizations of `organization`. Requires `organization:read`. */
  async listChildren(organization: string, options?: PageOptions & CallOptions): Promise<Page<Organization>> {
    const raw = await this.t.request<any>('GET', orgPath(organization, '/children'), {
      ...options,
      query: pageQuery(options),
    })
    return toPage(raw, 'organizations', toOrganization)
  }

  /** Every child organization, page after page. */
  listAllChildren(
    organization: string,
    options?: PageOptions & CallOptions,
  ): AsyncGenerator<Organization, void, undefined> {
    return paginate(
      (pageToken) => this.listChildren(organization, { ...options, pageToken }),
      options?.pageToken,
    )
  }

  /** Creates a child organization. Requires `organization:write`. */
  async create(options: CreateOrganizationOptions, request?: PostOptions): Promise<Organization> {
    const raw = await this.t.request<any>('POST', '/api/v1/organizations', {
      ...request,
      body: { name: options.name, parent: options.parent, require_mfa: options.requireMfa },
    })
    return toOrganization(raw)
  }

  /** Requires `organization:read`, which every role and, since 2026-11-18, every key holds. */
  async get(organization: string, options?: CallOptions): Promise<Organization> {
    return toOrganization(await this.t.request<any>('GET', orgPath(organization), options))
  }

  /** Changes the name or the multi-factor requirement. Requires `organization:write`. */
  async update(
    organization: string,
    patch: UpdateOrganizationPatch,
    options?: CallOptions,
  ): Promise<Organization> {
    const raw = await this.t.request<any>('PATCH', orgPath(organization), {
      ...options,
      body: { name: patch.name, require_mfa: patch.requireMfa },
    })
    return toOrganization(raw)
  }

  /**
   * Deletes the organization. Only a signed-in owner can; an API key cannot.
   *
   * Refused with `409 organization_not_empty` while it still has apps or child
   * organizations. Otherwise its keys are revoked, its numbers return to its
   * parent (or, directly under Vorbal, to the pool of available numbers, since
   * 2026-11-15), and its members and pending invitations are removed. The
   * parent can still read its audit log.
   */
  async delete(organization: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(organization), options)
  }
}

/** The apps of one organization. */
export class AppsResource {
  constructor(
    private readonly t: ManagementTransport,
    private readonly organization: string,
  ) {}

  /** Requires `apps:read`. A key limited to some apps sees only those. */
  async list(options?: PageOptions & CallOptions): Promise<Page<App>> {
    const raw = await this.t.request<any>('GET', orgPath(this.organization, '/apps'), {
      ...options,
      query: pageQuery(options),
    })
    return toPage(raw, 'apps', toApp)
  }

  /** Every app, page after page. */
  listAll(options?: PageOptions & CallOptions): AsyncGenerator<App, void, undefined> {
    return paginate((pageToken) => this.list({ ...options, pageToken }), options?.pageToken)
  }

  /**
   * Creates an app. Requires `apps:write`; a key limited to specific apps
   * cannot. Keys with a data-plane permission whose scope covers the
   * organization can use it at once. On a billed account with every app
   * license in use this answers `409 conflict`.
   */
  async create(options: CreateAppOptions = {}, request?: PostOptions): Promise<App> {
    const raw = await this.t.request<any>('POST', orgPath(this.organization, '/apps'), {
      ...request,
      body: {
        description: options.description,
        webhook_url: options.webhookUrl,
        blocked_events: options.blockedEvents,
      },
    })
    return toApp(raw)
  }

  /** Requires `apps:read`. */
  async get(app: string, options?: CallOptions): Promise<App> {
    return toApp(
      await this.t.request<any>('GET', orgPath(this.organization, `/apps/${segment(app)}`), options),
    )
  }

  /** Requires `apps:write`. */
  async update(app: string, patch: UpdateAppPatch, options?: CallOptions): Promise<App> {
    const raw = await this.t.request<any>('PATCH', orgPath(this.organization, `/apps/${segment(app)}`), {
      ...options,
      // JSON.stringify drops undefined, so an omitted field stays out of the
      // patch and `null` goes through as the merge-patch "clear".
      body: {
        description: patch.description,
        webhook_url: patch.webhookUrl,
        blocked_events: patch.blockedEvents,
        disabled: patch.disabled,
      },
    })
    return toApp(raw)
  }

  /**
   * Deletes the app and ends its active calls and rooms. The app is removed
   * from every key's scope; a key left with an empty scope applies to nothing
   * and stays until revoked (since 2026-11-12). Requires `apps:write`.
   */
  async delete(app: string, options?: CallOptions): Promise<void> {
    await this.t.request('DELETE', orgPath(this.organization, `/apps/${segment(app)}`), options)
  }
}

// ----------------------------------------------------------------- mapping

export function toOrganization(raw: any): Organization {
  return { id: raw.id, name: raw.name, requireMfa: Boolean(raw.require_mfa), createdAt: raw.created_at }
}

export function toApp(raw: any): App {
  return {
    id: raw.id,
    description: raw.description ?? '',
    webhookUrl: raw.webhook_url ?? null,
    blockedEvents: raw.blocked_events ?? [],
    createdAt: raw.created_at,
    disabledAt: raw.disabled_at ?? null,
  }
}
