import type { Logger } from '@nestjs/common';
import type {
  AccessDeniedRenderContext,
  OnAuthenticatedContext,
  OAuthUserModuleOptions,
} from '../providers/oauth-provider.interface';
import { isUsableRedirectUri } from './redirect-uri';

/**
 * Claims a hook cannot set: the ones this server sets itself, the registered
 * JWT claims, and `scopes`, which `McpAuthJwtGuard` would read as the granted
 * scopes of a token whose `scope` is empty — past narrowing and consent. A hook
 * result that names one is refused as a whole: silently dropping `sub` or
 * `scope` from `claims` would mint a token that differs from what the hook
 * asked for.
 */
export const RESERVED_CLAIMS: ReadonlySet<string> = new Set([
  'sub',
  'iss',
  'aud',
  'exp',
  'iat',
  'nbf',
  'jti',
  'azp',
  'client_id',
  'scope',
  'scopes',
  'resource',
  'type',
  'user_data',
  'user_profile_id',
  // Never claims; as keys they only ever come from a careless JSON.parse.
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * Whether `url` may be the `href` of a link on a page of this server: an
 * absolute URL whose scheme is not one of `REFUSED_REDIRECT_URI_SCHEMES`
 * (`./redirect-uri`). The same rule registration, Client ID
 * Metadata Documents and `/authorize` apply to redirect URIs, so a client that
 * got through those never reaches this page with such a URI. It is checked
 * again here because the page is the one place a client-chosen URI becomes a
 * link on this origin, and an `IOAuthStore` may hold a client (or a session)
 * from before that rule existed.
 */
export function isSafeLinkTarget(url: string): boolean {
  return isUsableRedirectUri(url);
}

/** What the person and the client are told when the hook gave no reason. */
export const DEFAULT_DENIAL_REASON = 'You are not allowed to sign in here.';

/** What they are told when the hook itself failed; the cause goes to the log. */
export const FAILED_HOOK_REASON =
  'The sign-in could not be completed. Please try again later.';

/** The hook's answer, checked and reduced to what the flow acts on. */
export type SignInDecision =
  | { allow: true; subject?: string; claims?: Record<string, unknown> }
  | { allow: false; reason: string };

/**
 * Asks `onAuthenticated` and returns a decision the caller can act on without
 * further checks. No hook is an allow: the flow is then exactly what it was
 * before the option existed. Anything other than a well-formed answer — a
 * throw, a rejection, a result of the wrong shape — is a denial (fail closed)
 * with a generic reason; the cause is logged, never sent.
 */
export async function decideSignIn(
  hook: OAuthUserModuleOptions['onAuthenticated'],
  context: OnAuthenticatedContext,
  logger: Logger,
): Promise<SignInDecision> {
  if (!hook) return { allow: true };

  try {
    const result: unknown = await hook(context);
    if (typeof result !== 'object' || result === null) {
      throw new TypeError(
        'onAuthenticated must return { allow: true } or { allow: false }, ' +
          `got ${result === null ? 'null' : typeof result}`,
      );
    }
    const { allow, reason, subject, claims } = result as Record<
      string,
      unknown
    >;

    if (allow === false) {
      return {
        allow: false,
        reason:
          typeof reason === 'string' && reason.trim()
            ? reason
            : DEFAULT_DENIAL_REASON,
      };
    }
    if (allow !== true) {
      throw new TypeError(
        'onAuthenticated must return `allow` as a boolean, got ' +
          `${typeof allow}`,
      );
    }
    if (
      subject !== undefined &&
      (typeof subject !== 'string' || !subject.trim())
    ) {
      throw new TypeError(
        'onAuthenticated returned a `subject` that is not a non-empty string',
      );
    }
    return {
      allow: true,
      ...(subject !== undefined ? { subject } : {}),
      ...(claims !== undefined ? { claims: plainClaims(claims) } : {}),
    };
  } catch (error) {
    logger.error(
      `onAuthenticated failed at the ${context.stage} stage ` +
        `(${context.grant}, client ${context.clientId}); the sign-in is ` +
        'refused.',
      error instanceof Error ? error.stack : String(error),
    );
    return { allow: false, reason: FAILED_HOOK_REASON };
  }
}

/**
 * The hook's `claims`, as the plain JSON data that will be signed.
 *
 * Checked on a JSON copy, not on the object the hook returned: the copy is
 * exactly what `jwt.sign` would serialise, so a `toJSON()` cannot swap the
 * payload after the reserved names were checked, and a value that cannot be
 * serialised at all (a BigInt, a cycle) fails here — as a refused sign-in —
 * instead of inside the token service.
 */
function plainClaims(claims: unknown): Record<string, unknown> {
  const prototype: unknown =
    typeof claims === 'object' && claims !== null
      ? Object.getPrototypeOf(claims)
      : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(
      'onAuthenticated returned `claims` that is not a plain object',
    );
  }
  const copy: unknown = JSON.parse(JSON.stringify(claims));
  if (typeof copy !== 'object' || copy === null || Array.isArray(copy)) {
    throw new TypeError(
      'onAuthenticated returned `claims` that is not a plain object',
    );
  }
  const reserved = Object.getOwnPropertyNames(copy).filter((name) =>
    RESERVED_CLAIMS.has(name),
  );
  if (reserved.length > 0) {
    throw new TypeError(
      `onAuthenticated returned reserved claims: ${reserved.join(', ')}. ` +
        'Use `subject` for `sub`.',
    );
  }
  return copy as Record<string, unknown>;
}

/** Every interpolated value is escaped: the reason and the client name are not ours. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The built-in refusal page. One self-contained document with inline styles
 * and no scripts, like the consent page. It does not redirect on its own: the
 * client may not show `error_description`, so this page is the one place the
 * person is sure to read the reason. The link takes them — and the
 * `access_denied` answer — back to the client. It is left out when the client's
 * redirect URI is not something a link may point at (`javascript:` and the
 * like): escaping makes a value safe as text, not as a link target.
 */
export function renderDefaultAccessDeniedPage(
  ctx: AccessDeniedRenderContext,
): string {
  const clientName = escapeHtml(ctx.client?.client_name || 'the application');
  const userLabel = escapeHtml(
    ctx.user.email || ctx.user.displayName || ctx.user.username || '',
  );

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Sign-in refused</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    padding: 2rem 1rem; background: #f4f5f7; color: #14161a;
    font: 16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  main {
    width: 100%; max-width: 30rem; background: #fff; border-radius: 14px;
    padding: 1.75rem; box-shadow: 0 1px 2px rgba(0,0,0,.06), 0 12px 32px rgba(0,0,0,.08);
  }
  h1 { font-size: 1.25rem; margin: 0 0 .25rem; }
  .lead { margin: 0 0 1.25rem; color: #4a5058; }
  .reason {
    margin: 0 0 1.25rem; padding: .85rem 1rem; border-radius: 10px;
    background: #fff7ed; border: 1px solid #fdba74; word-break: break-word;
  }
  a.continue {
    display: block; padding: .7rem 1rem; text-align: center; font-weight: 600;
    border-radius: 9px; background: #1f2937; color: #fff; text-decoration: none;
  }
  @media (prefers-color-scheme: dark) {
    body { background: #0e1013; color: #e8eaed; }
    main { background: #171a1f; box-shadow: none; border: 1px solid #262b33; }
    .lead { color: #9aa2ad; }
    .reason { background: #2a1f12; border-color: #7c4a13; }
    a.continue { background: #e8eaed; color: #14161a; }
  }
</style>
</head>
<body>
<main>
  <h1>Sign-in refused</h1>
  <p class="lead">
    ${userLabel ? `<strong>${userLabel}</strong> cannot` : 'You cannot'} sign in to this
    MCP server for <strong>${clientName}</strong>.
  </p>
  <p class="reason" role="alert">${escapeHtml(ctx.reason)}</p>
  ${
    ctx.continueUrl && isSafeLinkTarget(ctx.continueUrl)
      ? `<a class="continue" href="${escapeHtml(ctx.continueUrl)}">Return to ${clientName}</a>`
      : ''
  }
</main>
</body>
</html>`;
}
