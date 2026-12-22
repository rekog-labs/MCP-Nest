import type { IOAuthStore, OAuthClient } from '../stores/oauth-store.interface';
import type {
  OAuthSession,
  OAuthUserProfile,
} from '../interfaces/oauth-common.interface';

// Re-export common interfaces
export type { OAuthSession, OAuthUserProfile };

// Define a minimal placeholder for TypeORM options so the type remains
// available without requiring the optional `@nestjs/typeorm` package.
// Consumers who use the TypeORM store should install the package to get
// the full type definitions.
type TypeOrmModuleOptions = Record<string, unknown>;

export interface OAuthProviderConfig {
  name: string;
  displayName?: string;
  strategy: any; // Passport Strategy constructor
  strategyOptions: (options: {
    serverUrl: string;
    clientId: string;
    clientSecret: string;
    callbackPath?: string; // Optional custom callback path
  }) => any;
  scope?: string[];
  profileMapper: (profile: any) => OAuthUserProfile;
  /**
   * Set to `true` when the passport strategy creates and checks the `state` of
   * the IdP step itself: `passport-oauth2` with `state: true`, `pkce: true` or
   * a `store`, `passport-openidconnect`, `passport-auth0`. Default `false`.
   *
   * By default `/authorize` sends the IdP a fresh random `state`, keeps it in
   * the `oauth_state` cookie, and `/callback` refuses an answer whose `state`
   * is not that cookie's value. That binds the sign-in to the browser that
   * started it (login CSRF). A strategy with its own state store does the same
   * check in its session store, but ignores or cannot verify a `state` passed to
   * it, so with this default every sign-in would fail. With `true`, this server
   * sends no `state` of its own and leaves the check to the strategy.
   *
   * Set it only for a strategy that really checks `state`: those stores need
   * session support (`express-session`) to be mounted, and a strategy that
   * checks nothing leaves the sign-in open to login CSRF.
   */
  stateManagedByStrategy?: boolean;
}

// Store configuration union type
export type StoreConfiguration =
  | { type: 'typeorm'; options: TypeOrmModuleOptions }
  | { type: 'custom'; store: IOAuthStore }
  | { type: 'memory' }
  | undefined; // Default to memory store

export interface OAuthEndpointConfiguration {
  wellKnownAuthorizationServerMetadata?: string; // Default: '/.well-known/oauth-authorization-server'
  wellKnownProtectedResourceMetadata?: string | string[]; // Default: '/.well-known/oauth-protected-resource'
  register?: string; // Default: '/register'
  authorize?: string; // Default: '/authorize'
  callback?: string; // Default: '/callback'
  token?: string; // Default: '/token'
  /**
   * Where the consent form POSTs its decision. Default: `'/consent'`. The route
   * only exists when {@link ConsentOptions.enabled} resolves to `true`.
   */
  consent?: string;
}

export interface OAuthEndpointDisableOptions {
  wellKnownAuthorizationServerMetadata?: boolean;
  wellKnownProtectedResourceMetadata?: boolean;
  /**
   * Disable `POST /register` (RFC 7591 Dynamic Client Registration).
   *
   * DCR is *deprecated* as of protocol revision `2026-07-28` (spec PR #2858) in
   * favour of Client ID Metadata Documents, but stays a `MAY` and is fully
   * supported here — this flag exists for deployments that only ever talk to
   * pre-registered clients (or to CIMD clients) and do not want an open
   * registration endpoint. When set, `registration_endpoint` is also omitted
   * from the authorization-server metadata, because advertising an endpoint
   * that answers `404` is worse than advertising nothing.
   */
  register?: boolean;
}

/**
 * How the `scope` a client requests at `/authorize` is treated.
 *
 * - `'strict'` (default) — the grant is narrowed to scopes this server actually
 *   knows about: the configured `scopesSupported` lists plus every scope
 *   declared with `@ToolScopes()`. Unknown scopes are dropped, not rejected.
 * - `'passthrough'` — mint whatever was requested. This is the pre-2.0.0
 *   behaviour and lets any client grant itself the scopes a `@ToolScopes()`
 *   tool requires; use it only as a migration window.
 */
export type ScopeValidationMode = 'strict' | 'passthrough';

/**
 * The OIDC Dynamic Client Registration `application_type`. MCP clients **MUST**
 * send one as of revision `2026-07-28`, but the spec is explicit that
 * "non-OIDC servers safely ignore the parameter" — so this server stores it for
 * auditing and rejects values outside the RFC-defined pair, and derives nothing
 * from it. In particular the OIDC redirect-URI constraints tied to
 * `application_type` (localhost-only for `native`, https-only for `web`) are
 * deliberately **not** enforced: they would reject legitimate MCP clients and
 * are not required of a plain OAuth 2.1 authorization server.
 */
export type ClientApplicationType = 'native' | 'web';

/**
 * Everything the consent screen is allowed to know. Handed to
 * {@link ConsentOptions.render}; also what the built-in renderer works from.
 *
 * `redirectUriHost` and `isLoopbackRedirect` are not conveniences — they are the
 * two facts the spec makes normative for a CIMD-capable authorization server
 * ("**MUST** clearly display the redirect URI hostname during authorization",
 * "**SHOULD** display additional warnings for `localhost`-only redirect URIs",
 * draft `basic/authorization/security-considerations`). A custom renderer that
 * drops them puts the deployment out of conformance.
 */
export interface ConsentRenderContext {
  /** The resolved client — a DCR registration or a Client ID Metadata Document. */
  client: OAuthClient;
  /** The `client_id` exactly as the client sent it (a URL for a CIMD client). */
  clientId: string;
  /** `true` when `clientId` is a Client ID Metadata Document URL. */
  isMetadataDocumentClient: boolean;
  /** The redirect URI this authorization request will send the code to. */
  redirectUri: string;
  /** Hostname of {@link redirectUri}. MUST be displayed. */
  redirectUriHost: string;
  /** `true` when {@link redirectUri} points at a loopback address. */
  isLoopbackRedirect: boolean;
  /** `true` when *every* redirect URI the client declares is loopback. */
  isLoopbackOnlyClient: boolean;
  /** The already-narrowed scopes that will be granted. May be empty. */
  scopes: string[];
  /** The authenticated end user the grant would be recorded against. */
  user: OAuthUserProfile;
  /** Absolute-path URL the decision form must POST to. */
  formAction: string;
  /**
   * Unguessable per-session value that the POST must echo back as
   * `consent_token`. Without it in the form a cross-site POST could approve the
   * grant on the user's behalf.
   */
  csrfToken: string;
}

/**
 * Interactive consent between the IdP login and the authorization code.
 *
 * **Off by default.** Turning it on inserts a page into an otherwise fully
 * automatic redirect chain, so no existing deployment gains a flow hop without
 * asking for it. It is forced **on** when
 * {@link ClientIdMetadataDocumentOptions.enabled} is set, because CIMD carries a
 * "**MUST** clearly display the redirect URI hostname during authorization" that
 * cannot be met without a screen; explicitly setting `enabled: false` together
 * with CIMD is a bootstrap error rather than a silently ignored opt-out.
 */
export interface ConsentOptions {
  /** Default `false`, except `true` when CIMD is enabled. */
  enabled?: boolean;
  /**
   * Replace the built-in page. Return a complete HTML document; it is sent with
   * `Content-Type: text/html`. Everything needed is on the context, including
   * {@link ConsentRenderContext.formAction} and
   * {@link ConsentRenderContext.csrfToken} — a renderer that omits the hidden
   * `consent_token` field cannot be approved.
   */
  render?: (context: ConsentRenderContext) => string | Promise<string>;
  /**
   * How long an approval is remembered for the same (user, client, scope) triple,
   * so a reconnect does not re-prompt. Default 30 days; `0` prompts every time.
   *
   * Remembered **in process memory only** — see the note on the consent section
   * of `docs/built-in-authorization-server.md`. A restart or a second replica
   * re-prompts, which is annoying but never unsafe.
   */
  rememberForMs?: number;
}

/**
 * Client ID Metadata Documents (CIMD) —
 * [draft-ietf-oauth-client-id-metadata-document-00](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-00),
 * which MCP revision `2026-07-28` makes the preferred registration mechanism and
 * the reason Dynamic Client Registration is deprecated.
 *
 * A client identifies itself with an `https` URL that serves its own metadata
 * document; the authorization server fetches it on demand. There is no
 * registration record and nothing is written to the `IOAuthStore`.
 *
 * **Off by default**: enabling it makes the authorization server fetch a URL
 * chosen by an unauthenticated caller, which is an SSRF surface that a
 * deployment should opt into knowingly (see {@link allowInsecureClientIdScheme}
 * and the guard described in the docs).
 */
export interface ClientIdMetadataDocumentOptions {
  /** Default `false`. Also advertises `client_id_metadata_document_supported`. */
  enabled?: boolean;
  /**
   * ⚠️ **DEVELOPMENT ONLY — never set this in production.**
   *
   * Accepts `http://` client-id URLs *and* stops refusing loopback/private
   * destinations, so `client_id=http://localhost:3014/client-metadata.json`
   * resolves. It exists so the shipped example (and this repo's tests) can serve
   * a metadata document from the same machine without TLS.
   *
   * The IETF draft requires the `https` scheme, and §6.5 tells authorization
   * servers to "avoid fetching any URLs using private or loopback addresses" —
   * this option disables exactly those two protections, i.e. the entire SSRF
   * guard. Default `false`, and enabling it logs a warning at bootstrap.
   */
  allowInsecureClientIdScheme?: boolean;
  /**
   * Freshness applied when the document carries no usable HTTP cache headers.
   * Default 5 minutes. `Cache-Control: max-age`/`s-maxage` and `Expires` win
   * over it; `no-store`/`no-cache` suppress caching altogether.
   */
  cacheTtlMs?: number;
  /** Bound on the in-process document cache (LRU). Default 256. */
  maxCacheEntries?: number;
  /** Hard deadline for the whole fetch, in ms. Default 5000. */
  timeoutMs?: number;
  /**
   * Response body cap. Default 5120 — "the recommended maximum response size for
   * client metadata documents is 5 kilobytes".
   */
  maxDocumentBytes?: number;
}

/**
 * What {@link OAuthUserModuleOptions.onAuthenticated} is told about the person
 * and the grant it decides on.
 */
export interface OnAuthenticatedContext {
  /**
   * Where in the flow the decision is made:
   *
   * - `'sign_in'` — in the IdP callback, after the IdP accepted the person and
   *   before anything else happens: no user profile is stored, no consent
   *   screen is shown and no authorization code exists yet. A denial here is
   *   the one the person sees, with its reason.
   * - `'token'` — at the token endpoint, right before tokens are minted, for
   *   the authorization code and for every refresh. The `subject` and `claims`
   *   of the tokens come from this call.
   */
  stage: 'sign_in' | 'token';
  /** The OAuth grant in progress. `'refresh_token'` only at the `'token'` stage. */
  grant: 'authorization_code' | 'refresh_token';
  /**
   * The person, as `profileMapper` returned it. At the `'sign_in'` stage this is
   * the fresh answer of the IdP; at the `'token'` stage it is the profile the
   * store kept at sign-in. What comes back is up to the store: the TypeORM
   * store keeps the `OAuthUserProfile` fields only, with `raw` as JSON, and an
   * absent optional field may be `null`.
   */
  profile: OAuthUserProfile;
  /** `OAuthProviderConfig.name` of the IdP that authenticated the person. */
  provider: string;
  /** The OAuth client (the MCP client) the grant is for. */
  clientId: string;
  /** The granted scope, space-delimited, after narrowing. May be empty. */
  scope: string;
  /** The MCP resource the grant is for (RFC 8707), when the client named one. */
  resource?: string;
}

/** The answer of {@link OAuthUserModuleOptions.onAuthenticated}. */
export type OnAuthenticatedResult =
  | {
      allow: true;
      /**
       * The `sub` of the access and refresh tokens, in place of the IdP
       * username: usually the id of the person in the app's own user table.
       * Used from the `'token'` stage.
       */
      subject?: string;
      /**
       * Extra claims for the access token, next to `user_data`: for example
       * `{ roles: ['admin'] }`, which `@ToolRoles()` then reads. Used from the
       * `'token'` stage. Plain JSON data only. Reserved names (`sub`, `iss`,
       * `aud`, `exp`, `iat`, `nbf`, `jti`, `azp`, `client_id`, `scope`,
       * `scopes`, `resource`, `type`, `user_data`, `user_profile_id`) cannot be
       * set here; a result that names one, or that cannot be serialised,
       * counts as a failed hook.
       */
      claims?: Record<string, unknown>;
    }
  | {
      allow: false;
      /**
       * Why, in words the person can act on. Shown to them on the refusal page
       * and sent to the client as `error_description`. Do not put anything in
       * it that the person or the client must not read.
       */
      reason?: string;
    };

/**
 * Everything the refusal page is given. Handed to
 * {@link AccessDeniedOptions.render}; also what the built-in page works from.
 */
export interface AccessDeniedRenderContext {
  /** The `reason` of the denial, or the generic text when the hook failed. */
  reason: string;
  /** The person the IdP authenticated and the hook refused. */
  user: OAuthUserProfile;
  /** The resolved client, when it could be loaded. */
  client?: OAuthClient;
  /** The `client_id` exactly as the client sent it. */
  clientId: string;
  /**
   * Where the person goes next: the client's redirect URI carrying
   * `error=access_denied`, `error_description`, `state` and `iss`
   * (RFC 6749 §4.1.2.1). A page that does not link to it leaves the client
   * waiting for an answer.
   *
   * Absent when the client's redirect URI has a scheme that must not be the
   * target of a link on this server's origin (`javascript:`, `data:` and the
   * like). Registration, Client ID Metadata Documents and `/authorize` refuse
   * such redirect URIs, so that only happens to a sign-in that was already
   * under way, or a client a custom store hands back.
   */
  continueUrl?: string;
}

/** The page a person sees when {@link OAuthUserModuleOptions.onAuthenticated} refuses them. */
export interface AccessDeniedOptions {
  /**
   * Replace the built-in page. Return a complete HTML document; it is sent with
   * status `403` and `Content-Type: text/html`. Escape every value you
   * interpolate, and link to {@link AccessDeniedRenderContext.continueUrl}.
   */
  render?: (context: AccessDeniedRenderContext) => string | Promise<string>;
}

/** {@link ConsentOptions} after defaults are applied. */
export interface ResolvedConsentOptions extends ConsentOptions {
  enabled: boolean;
  rememberForMs: number;
}

/** {@link ClientIdMetadataDocumentOptions} after defaults are applied. */
export interface ResolvedClientIdMetadataDocumentOptions
  extends ClientIdMetadataDocumentOptions {
  enabled: boolean;
  allowInsecureClientIdScheme: boolean;
  cacheTtlMs: number;
  maxCacheEntries: number;
  timeoutMs: number;
  maxDocumentBytes: number;
}

export interface OAuthUserModuleOptions {
  provider: OAuthProviderConfig;

  // Required OAuth Provider Credentials
  clientId: string;
  clientSecret: string;

  // Required JWT Configuration
  jwtSecret: string;

  // Server Configuration
  serverUrl?: string;
  resource?: string; // should be the endpoint clients connect to, e.g.: 'https://localhost:3000/mcp'
  // JWT Configuration
  /**
   * The canonical issuer identifier. Defaults to `serverUrl` and MUST name the
   * same identifier: the authorization-server metadata document is served from
   * `serverUrl` and advertises this value as its `issuer`, and clients MUST NOT
   * use a metadata document whose `issuer` differs from the URL they built it
   * from. A divergence is rejected at bootstrap.
   */
  jwtIssuer?: string;
  jwtAudience?: string;
  jwtAccessTokenExpiresIn?: string;
  jwtRefreshTokenExpiresIn?: string;
  enableRefreshTokens?: boolean;

  // Cookie Configuration
  cookieSecure?: boolean;
  cookieMaxAge?: number;

  /**
   * Opt out of the bootstrap check that refuses to start the application when
   * `cookie-parser` is not mounted.
   *
   * The check looks for the middleware by the name Express records for it, so
   * it cannot see an equivalent parser mounted under another name — a wrapped
   * or re-exported cookie-parser, `@fastify/cookie`, something hand-rolled.
   * Set this when `req.cookies` is populated by such a means; the handshake
   * itself only ever reads `req.cookies`, so it does not care what filled it.
   */
  skipCookieParserCheck?: boolean;

  // OAuth Session Configuration
  oauthSessionExpiresIn?: number; // in milliseconds
  authCodeExpiresIn?: number; // in milliseconds

  // Protected Resource Metadata Configuration
  protectedResourceMetadata?: {
    scopesSupported?: string[];
    bearerMethodsSupported?: string[];
    mcpVersionsSupported?: string[];
  };

  // Authorization Server Metadata Configuration
  authorizationServerMetadata?: {
    responseTypesSupported?: string[];
    responseModesSupported?: string[];
    grantTypesSupported?: string[];
    tokenEndpointAuthMethodsSupported?: string[];
    scopesSupported?: string[];
    codeChallengeMethodsSupported?: string[];
  };

  /** See {@link ScopeValidationMode}. Defaults to `'strict'`. */
  scopeValidation?: ScopeValidationMode;

  /**
   * Require PKCE with `S256` on the authorization code flow. Defaults to `true`.
   *
   * OAuth 2.1 §4.1.1 (which the MCP authorization spec builds on) makes
   * `code_challenge` mandatory and `plain` is only permitted where S256 is
   * unavailable — which is never the case for an MCP client. With the default,
   * `/authorize` rejects a request that omits `code_challenge` or asks for
   * `plain`, and the token endpoint refuses to redeem any code that is not
   * bound to an S256 challenge.
   *
   * Set to `false` **only** as a migration window for a non-conforming client:
   * it restores the pre-2.0.0 behaviour where a missing challenge means no PKCE
   * verification at all, which leaves the flow open to authorization-code
   * interception. `plain` is not re-advertised in the authorization-server
   * metadata even then (advertising it invites a downgrade from clients that
   * would otherwise use S256); add it explicitly via
   * `authorizationServerMetadata.codeChallengeMethodsSupported` if you need to.
   */
  requirePkce?: boolean;

  /**
   * Decide whether a person the IdP authenticated may sign in *here*, and
   * optionally map them to the app's own user.
   *
   * Without it every account the IdP accepts gets an authorization code. With
   * it the server asks, each time it is about to act for the person:
   *
   * 1. in the IdP callback (`stage: 'sign_in'`), before the user profile is
   *    stored, before the consent screen and before the authorization code;
   * 2. at the token endpoint (`stage: 'token'`), before tokens are minted for
   *    the code and for every refresh, so a person who was removed or
   *    deactivated stops getting new tokens.
   *
   * `{ allow: false, reason }` at sign-in shows the person a page with the
   * reason and sends the client `error=access_denied` on its redirect URI; at
   * the token endpoint it answers `invalid_grant`. A hook that throws, rejects
   * or returns something else is a denial too (fail closed), logged, with a
   * generic description.
   *
   * `{ allow: true, subject, claims }` sets the `sub` and extra claims of the
   * tokens. They are taken from the `'token'` stage: nothing the hook returns
   * is stored, so answer the same way at both stages (the simplest hook does
   * not look at `stage`). Keep it fast and free of one-time side effects: it
   * runs twice for a sign-in and once for every refresh.
   *
   * See "Deciding who may sign in" in `docs/built-in-authorization-server.md`.
   */
  onAuthenticated?: (
    context: OnAuthenticatedContext,
  ) => OnAuthenticatedResult | Promise<OnAuthenticatedResult>;

  /** The page shown when {@link onAuthenticated} refuses a sign-in. */
  accessDenied?: AccessDeniedOptions;

  /** Interactive consent screen. See {@link ConsentOptions}. */
  consent?: ConsentOptions;

  /**
   * Client ID Metadata Documents. See
   * {@link ClientIdMetadataDocumentOptions}. Enabling this also forces
   * {@link ConsentOptions.enabled} on.
   */
  clientIdMetadataDocuments?: ClientIdMetadataDocumentOptions;

  // Storage Configuration - single property for all storage options
  storeConfiguration?: StoreConfiguration;
  apiPrefix?: string;

  // Endpoint Configuration
  endpoints?: OAuthEndpointConfiguration;
  disableEndpoints?: OAuthEndpointDisableOptions;
}

/**
 * Options that decide which routes and imports the module registers. They are
 * needed when the module is built, before any factory runs, so `forRootAsync()`
 * takes them directly instead of from `useFactory`.
 */
export const OAUTH_MODULE_STATIC_OPTION_KEYS = [
  'apiPrefix',
  'endpoints',
  'disableEndpoints',
  'consent',
  'clientIdMetadataDocuments',
  'storeConfiguration',
] as const satisfies readonly (keyof OAuthUserModuleOptions)[];

export type OAuthModuleStaticOptionKeys =
  (typeof OAUTH_MODULE_STATIC_OPTION_KEYS)[number];

/**
 * What `useFactory` returns. The static keys are `never` rather than just
 * omitted: TypeScript does not report excess properties on a factory's return
 * value, so with `Omit` alone a misplaced option would compile.
 */
export type OAuthModuleFactoryOptions = Omit<
  OAuthUserModuleOptions,
  OAuthModuleStaticOptionKeys
> & { [K in OAuthModuleStaticOptionKeys]?: never };

export interface OAuthUserModuleAsyncOptions
  extends Pick<OAuthUserModuleOptions, OAuthModuleStaticOptionKeys> {
  imports?: any[];
  inject?: any[];
  useFactory: (
    ...args: any[]
  ) => OAuthModuleFactoryOptions | Promise<OAuthModuleFactoryOptions>;
}

export interface OAuthModuleDefaults {
  serverUrl: string;
  resource: string; // Default resource URL
  jwtIssuer: string;
  jwtAudience: string;
  jwtAccessTokenExpiresIn: string;
  jwtRefreshTokenExpiresIn: string;
  enableRefreshTokens: boolean;
  cookieMaxAge: number;
  oauthSessionExpiresIn: number;
  authCodeExpiresIn: number;
  nodeEnv: string;
  apiPrefix: string;
  scopeValidation: ScopeValidationMode;
  requirePkce: boolean;
  consent: ResolvedConsentOptions;
  clientIdMetadataDocuments: ResolvedClientIdMetadataDocumentOptions;
  endpoints: OAuthEndpointConfiguration;
  disableEndpoints: OAuthEndpointDisableOptions;
  protectedResourceMetadata: {
    scopesSupported: string[];
    bearerMethodsSupported: string[];
    mcpVersionsSupported: string[];
  };
  authorizationServerMetadata: {
    responseTypesSupported: string[];
    responseModesSupported: string[];
    grantTypesSupported: string[];
    tokenEndpointAuthMethodsSupported: string[];
    scopesSupported: string[];
    codeChallengeMethodsSupported: string[];
  };
}

// Resolved options after merging with defaults
export type OAuthModuleOptions = Required<
  Pick<
    OAuthUserModuleOptions,
    'provider' | 'clientId' | 'clientSecret' | 'jwtSecret'
  >
> &
  Required<OAuthModuleDefaults> & {
    // Optional fields that may remain undefined
    cookieSecure: boolean;
    storeConfiguration?: StoreConfiguration;
    skipCookieParserCheck?: boolean;
    onAuthenticated?: OAuthUserModuleOptions['onAuthenticated'];
    accessDenied?: AccessDeniedOptions;
  };
