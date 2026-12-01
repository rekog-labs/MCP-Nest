/**
 * `McpAuthModule`'s `onAuthenticated` hook: the app's own say on who may sign
 * in, and as whom.
 *
 *  - a denial in the IdP callback: the refusal page, `access_denied` for the
 *    client, and nothing kept (no profile, no consent screen, no code);
 *  - `subject` and `claims` in the tokens;
 *  - fail closed on a hook that throws or answers something malformed;
 *  - the hook asked again at the token endpoint, for the code and for every
 *    refresh, with `invalid_grant` on a refusal;
 *  - no hook: the flow is what it always was.
 *
 * NOT parameterised over protocol eras: every assertion is on the OAuth
 * handshake, which sits in front of the MCP transport.
 */
import {
  Controller,
  Get,
  INestApplication,
  Logger,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { createHash, randomBytes } from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import {
  McpHttpControllerFor,
  McpStrategy,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';
import {
  JwtTokenService,
  McpAuthJwtGuard,
  McpAuthModule,
  MemoryStore,
  renderDefaultAccessDeniedPage,
} from '@rekog/mcp-nest-auth';
import type {
  AccessDeniedRenderContext,
  OAuthClient,
  OAuthProviderConfig,
  OAuthUserModuleOptions,
  OAuthUserProfile,
  OnAuthenticatedContext,
  OnAuthenticatedResult,
} from '@rekog/mcp-nest-auth';

const JWT_SECRET = 'on-authenticated-test-secret-at-least-32-characters';
const SERVER_URL = 'http://localhost:3000';
const RESOURCE = `${SERVER_URL}/mcp`;
const REDIRECT_URI = 'http://localhost:8080/callback';

/** Drives the whole handshake; hands the `state` back like a real IdP. */
const MockProvider: OAuthProviderConfig = {
  name: 'mock',
  strategy: class MockStrategy {
    name = 'mock';
    _verify: (at: string, rt: string, profile: any, done: any) => void;

    constructor(_options: any, verify: any) {
      this._verify = verify;
    }

    authenticate(this: any, req: any, options?: { state?: string }) {
      if (!String(req.url).includes('/callback')) {
        const idp = new URL('https://mock-idp.example/authorize');
        if (options?.state) idp.searchParams.set('state', options.state);
        this.redirect(idp.toString());
        return;
      }
      this._verify(
        'provider-access-token',
        'provider-refresh-token',
        {
          id: 'user-1',
          username: 'testuser',
          displayName: 'Test User',
          emails: [{ value: 'testuser@example.com' }],
        },
        (err: any, user: any) => (err ? this.error(err) : this.success(user)),
      );
    }
  },
  strategyOptions: (options) => ({
    clientID: options.clientId,
    clientSecret: options.clientSecret,
    callbackURL: `${options.serverUrl}${options.callbackPath}`,
  }),
  profileMapper: (profile: any): OAuthUserProfile => ({
    id: profile.id,
    username: profile.username,
    email: profile.emails?.[0]?.value,
    displayName: profile.displayName,
  }),
};

type Hook = (
  context: OnAuthenticatedContext,
) => OnAuthenticatedResult | Promise<OnAuthenticatedResult>;

interface Harness {
  app: INestApplication;
  store: MemoryStore;
  jwtTokenService: JwtTokenService;
  client: OAuthClient;
  /** Every context the hook was called with, oldest first. */
  calls: OnAuthenticatedContext[];
  /** Swap the hook's behaviour between (or in the middle of) flows. */
  setHook(hook: Hook): void;
}

async function bootstrap(
  overrides: Partial<OAuthUserModuleOptions> = {},
  withHook = true,
): Promise<Harness> {
  const store = new MemoryStore();
  const transport = new StreamableHttpTransport({ statefulMode: true });
  const strategy = new McpStrategy({
    name: 'on-authenticated-server',
    version: '0.0.1',
    transports: [transport],
  });

  @Controller('mcp')
  @UseGuards(McpAuthJwtGuard)
  class GuardedMcpController extends McpHttpControllerFor(transport) {}

  /** What `McpAuthJwtGuard` puts on `req.user`, as a tool would see it. */
  @Controller('whoami')
  @UseGuards(McpAuthJwtGuard)
  class WhoAmIController {
    @Get()
    whoami(@Req() req: { user: unknown }) {
      return req.user;
    }
  }

  const calls: OnAuthenticatedContext[] = [];
  let hook: Hook = () => ({ allow: true });

  const moduleFixture = await Test.createTestingModule({
    imports: [
      McpAuthModule.forRoot({
        provider: MockProvider,
        clientId: 'mock-client-id',
        clientSecret: 'mock-client-secret',
        jwtSecret: JWT_SECRET,
        serverUrl: SERVER_URL,
        resource: RESOURCE,
        apiPrefix: 'auth',
        cookieSecure: false,
        ...(withHook
          ? {
              onAuthenticated: (context: OnAuthenticatedContext) => {
                calls.push(context);
                return hook(context);
              },
            }
          : {}),
        ...overrides,
        storeConfiguration: { type: 'custom', store },
      }),
    ],
    controllers: [GuardedMcpController, WhoAmIController],
  }).compile();

  const app = moduleFixture.createNestApplication();
  app.use(cookieParser());
  strategy.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy });
  await app.startAllMicroservices();
  await app.listen(0);

  const registration = await request(app.getHttpServer())
    .post('/auth/register')
    .send({
      client_name: 'Hook <Test> Client',
      redirect_uris: [REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });

  return {
    app,
    store,
    jwtTokenService: app.get(JwtTokenService, { strict: false }),
    client: registration.body,
    calls,
    setHook: (next) => {
      hook = next;
    },
  };
}

function cookieHeader(response: request.Response): string {
  const raw = response.headers['set-cookie'] as unknown as string[] | undefined;
  return (raw ?? []).map((c) => c.split(';')[0]).join('; ');
}

function setCookies(response: request.Response): string[] {
  return (response.headers['set-cookie'] as unknown as string[]) ?? [];
}

/**
 * `/authorize` then `/callback`, as the browser would go through them.
 * `beforeCallback` runs in between, with the id of the session `/authorize`
 * started.
 */
async function signIn(
  harness: Harness,
  state = 'client-state',
  client: OAuthClient = harness.client,
  beforeCallback?: (sessionId: string) => Promise<void>,
) {
  const verifier = randomBytes(32).toString('base64url');
  const authorize = await request(harness.app.getHttpServer())
    .get('/auth/authorize')
    .query({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: client.redirect_uris[0],
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      resource: RESOURCE,
    })
    .expect(302);

  const cookies = cookieHeader(authorize);
  await beforeCallback?.(/oauth_session=([^;]+)/.exec(cookies)![1]);
  const callback = await request(harness.app.getHttpServer())
    .get('/auth/callback')
    .set('Cookie', cookies)
    .query({
      code: 'idp-code',
      state: new URL(authorize.headers.location).searchParams.get('state')!,
    });

  return { verifier, cookies, callback };
}

function redeem(harness: Harness, code: string, verifier: string) {
  return request(harness.app.getHttpServer()).post('/auth/token').send({
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
    client_id: harness.client.client_id,
  });
}

function refresh(harness: Harness, refreshToken: string) {
  return request(harness.app.getHttpServer()).post('/auth/token').send({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: harness.client.client_id,
  });
}

/** A full sign-in that is expected to succeed, down to the token pair. */
async function signInForTokens(harness: Harness) {
  const { verifier, callback } = await signIn(harness);
  expect(callback.status).toBe(302);
  const code = new URL(callback.headers.location).searchParams.get('code')!;
  const tokens = await redeem(harness, code, verifier).expect(200);
  return tokens.body as { access_token: string; refresh_token: string };
}

/** The link of the refusal page: where the client gets its `access_denied`. */
function continueUrlFrom(html: string): URL {
  const match = /<a class="continue" href="([^"]+)"/.exec(html);
  expect(match).not.toBeNull();
  return new URL(match![1].replace(/&amp;/g, '&'));
}

describe('E2E: OAuth onAuthenticated hook', () => {
  describe('A sign-in the hook refuses', () => {
    let harness: Harness;

    beforeAll(async () => {
      harness = await bootstrap();
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('shows the reason, answers the client access_denied, and keeps nothing', async () => {
      harness.setHook(() => ({
        allow: false,
        reason: 'testuser@example.com has no account here. Ask an administrator.',
      }));
      const upsertUserProfile = jest.spyOn(harness.store, 'upsertUserProfile');
      const storeAuthCode = jest.spyOn(harness.store, 'storeAuthCode');
      const removeOAuthSession = jest.spyOn(harness.store, 'removeOAuthSession');
      try {
        const { callback } = await signIn(harness, 'state-denied');

        expect(callback.status).toBe(403);
        expect(callback.headers['content-type']).toContain('text/html');
        expect(callback.headers['cache-control']).toBe('no-store');
        // No script may run on this page, whatever ends up in it.
        expect(callback.headers['content-security-policy']).toContain(
          "default-src 'none'",
        );
        expect(callback.text).toContain(
          'testuser@example.com has no account here. Ask an administrator.',
        );

        // RFC 6749 §4.1.2.1, on the client's own redirect URI.
        const answer = continueUrlFrom(callback.text);
        expect(`${answer.origin}${answer.pathname}`).toBe(REDIRECT_URI);
        expect(answer.searchParams.get('error')).toBe('access_denied');
        expect(answer.searchParams.get('error_description')).toBe(
          'testuser@example.com has no account here. Ask an administrator.',
        );
        expect(answer.searchParams.get('state')).toBe('state-denied');
        expect(answer.searchParams.get('iss')).toBe(SERVER_URL);
        expect(answer.searchParams.get('code')).toBeNull();

        // Nothing of the refused person stays behind.
        expect(upsertUserProfile).not.toHaveBeenCalled();
        expect(storeAuthCode).not.toHaveBeenCalled();
        expect(removeOAuthSession).toHaveBeenCalledTimes(1);
        // No browser session: the cookie is not set, and one left by an
        // earlier, allowed sign-in is cleared.
        const cookies = setCookies(callback);
        expect(cookies.find((c) => c.startsWith('auth_token='))).toMatch(
          /^auth_token=;/,
        );
        expect(
          cookies.find((c) => c.startsWith('oauth_session=')),
        ).toMatch(/^oauth_session=;/);
      } finally {
        upsertUserProfile.mockRestore();
        storeAuthCode.mockRestore();
        removeOAuthSession.mockRestore();
      }
    });

    it('tells the hook who is signing in, through which client, for what', async () => {
      harness.calls.length = 0;
      harness.setHook(() => ({ allow: false }));
      await signIn(harness);

      expect(harness.calls).toEqual([
        {
          stage: 'sign_in',
          grant: 'authorization_code',
          profile: {
            id: 'user-1',
            username: 'testuser',
            email: 'testuser@example.com',
            displayName: 'Test User',
          },
          provider: 'mock',
          clientId: harness.client.client_id,
          scope: '',
          resource: RESOURCE,
        },
      ]);
    });

    it('uses a generic reason when the hook gives none', async () => {
      harness.setHook(() => ({ allow: false }));
      const { callback } = await signIn(harness);

      expect(callback.status).toBe(403);
      expect(
        continueUrlFrom(callback.text).searchParams.get('error_description'),
      ).toBe('You are not allowed to sign in here.');
    });

    it('escapes the reason and the client name on the page', async () => {
      harness.setHook(() => ({
        allow: false,
        reason: '<script>alert(1)</script> & "quotes"',
      }));
      const { callback } = await signIn(harness);

      expect(callback.text).not.toContain('<script>alert(1)</script>');
      expect(callback.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(callback.text).toContain('Hook &lt;Test&gt; Client');
      expect(callback.text).not.toContain('Hook <Test> Client');
      expect(
        continueUrlFrom(callback.text).searchParams.get('error_description'),
      ).toBe('<script>alert(1)</script> & "quotes"');
    });

    it('never links to a redirect URI a browser could run as script', async () => {
      // Registration and `/authorize` refuse such a redirect URI, so the one
      // way left to this page with one is a sign-in already under way when
      // that check arrived (or a custom store that hands one back). The
      // session is rewritten between `/authorize` and `/callback` to be that.
      harness.setHook(() => ({ allow: false, reason: 'Not on the list.' }));

      const { callback } = await signIn(
        harness,
        'st',
        harness.client,
        async (sessionId) => {
          const session = await harness.store.getOAuthSession(sessionId);
          await harness.store.storeOAuthSession(sessionId, {
            ...session!,
            redirectUri: 'javascript:alert(document.domain)//',
          });
        },
      );

      expect(callback.status).toBe(403);
      expect(callback.text).toContain('Not on the list.');
      expect(callback.text.toLowerCase()).not.toContain('javascript:');
      expect(callback.text).not.toContain('class="continue" href');
    });

    it('cannot register such a redirect URI in the first place', async () => {
      const hostile = await request(harness.app.getHttpServer())
        .post('/auth/register')
        .send({
          client_name: 'Hostile Client',
          redirect_uris: ['javascript:alert(document.domain)//'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        })
        .expect(400);
      expect(hostile.body.error).toBe('invalid_redirect_uri');
    });

    it('spends the session, so the callback cannot be retried into another answer', async () => {
      harness.setHook(() => ({ allow: false }));
      const { cookies } = await signIn(harness);

      const sessionId = /oauth_session=([^;]+)/.exec(cookies)![1];
      expect(await harness.store.getOAuthSession(sessionId)).toBeUndefined();
    });
  });

  describe('A hook that fails', () => {
    let harness: Harness;
    let errorSpy: jest.SpyInstance;

    beforeAll(async () => {
      harness = await bootstrap();
    });

    afterAll(async () => {
      await harness.app.close();
    });

    beforeEach(() => {
      errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    const failures: [string, Hook][] = [
      [
        'throws',
        () => {
          throw new Error('users table is down: secret-connection-string');
        },
      ],
      ['rejects', () => Promise.reject(new Error('timeout'))],
      ['returns nothing', () => undefined as unknown as OnAuthenticatedResult],
      [
        'returns no boolean `allow`',
        () => ({ allow: 'yes' }) as unknown as OnAuthenticatedResult,
      ],
      [
        'returns a claim the server sets itself',
        () => ({ allow: true, claims: { scope: 'admin', roles: ['a'] } }),
      ],
      [
        'returns an empty subject',
        () => ({ allow: true, subject: '' }),
      ],
    ];

    it.each(failures)('refuses the sign-in when the hook %s', async (_name, hook) => {
      harness.setHook(hook);
      const storeAuthCode = jest.spyOn(harness.store, 'storeAuthCode');
      try {
        const { callback } = await signIn(harness);

        expect(callback.status).toBe(403);
        const answer = continueUrlFrom(callback.text);
        expect(answer.searchParams.get('error')).toBe('access_denied');
        // Generic: the cause is for the log, not for the person or the client.
        expect(answer.searchParams.get('error_description')).toBe(
          'The sign-in could not be completed. Please try again later.',
        );
        expect(callback.text).not.toContain('secret-connection-string');
        expect(storeAuthCode).not.toHaveBeenCalled();
        expect(
          errorSpy.mock.calls.some((call) =>
            String(call[0]).includes('onAuthenticated failed'),
          ),
        ).toBe(true);
      } finally {
        storeAuthCode.mockRestore();
      }
    });
  });

  describe('A sign-in the hook allows', () => {
    let harness: Harness;

    beforeAll(async () => {
      harness = await bootstrap();
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('puts the subject and the claims in the tokens', async () => {
      harness.calls.length = 0;
      harness.setHook(() => ({
        allow: true,
        subject: 'app-user-42',
        claims: { roles: ['admin'], tenant: 'acme' },
      }));

      const tokens = await signInForTokens(harness);

      const access = jwt.verify(tokens.access_token, JWT_SECRET) as any;
      expect(access.sub).toBe('app-user-42');
      expect(access.roles).toEqual(['admin']);
      expect(access.tenant).toBe('acme');
      // What the server sets itself is untouched.
      expect(access.type).toBe('access');
      expect(access.azp).toBe(harness.client.client_id);
      expect(access.aud).toBe(RESOURCE);
      expect(access.user_data.username).toBe('testuser');

      const refreshToken = jwt.verify(tokens.refresh_token, JWT_SECRET) as any;
      expect(refreshToken.sub).toBe('app-user-42');
      expect(refreshToken.roles).toBeUndefined();

      // Asked once in the callback and once before the tokens were minted,
      // the second time with the profile the store kept.
      expect(harness.calls.map((c) => [c.stage, c.grant])).toEqual([
        ['sign_in', 'authorization_code'],
        ['token', 'authorization_code'],
      ]);
      expect(harness.calls[1]).toEqual({
        ...harness.calls[0],
        stage: 'token',
      });
    });

    it('puts the claims on request.user, where @ToolRoles() reads the roles', async () => {
      harness.setHook(() => ({
        allow: true,
        subject: 'app-user-42',
        claims: { roles: ['admin'], tenant: 'acme' },
      }));
      const tokens = await signInForTokens(harness);

      const whoami = await request(harness.app.getHttpServer())
        .get('/whoami')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .expect(200);
      expect(whoami.body).toMatchObject({
        sub: 'app-user-42',
        roles: ['admin'],
        tenant: 'acme',
        username: 'testuser',
        scopes: [],
      });

      // And the MCP endpoint admits the same token.
      await request(harness.app.getHttpServer())
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', `Bearer ${tokens.access_token}`)
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'hook-spec', version: '0.0.1' },
          },
        })
        .expect(200);
    });

    it('keeps the IdP username as `sub` when the hook names no subject', async () => {
      harness.setHook(() => ({ allow: true }));
      const tokens = await signInForTokens(harness);

      const access = jwt.verify(tokens.access_token, JWT_SECRET) as any;
      expect(access.sub).toBe('testuser');
      expect(access.roles).toBeUndefined();
    });

    it('refuses the code with invalid_grant when the hook says no at the token endpoint', async () => {
      // Allowed in the callback, deactivated before the client redeems the code.
      harness.setHook((context) =>
        context.stage === 'sign_in'
          ? { allow: true }
          : { allow: false, reason: 'Your account was deactivated.' },
      );
      const { verifier, callback } = await signIn(harness);
      expect(callback.status).toBe(302);
      const code = new URL(callback.headers.location).searchParams.get('code')!;

      const refused = await redeem(harness, code, verifier).expect(400);
      expect(refused.body).toEqual({
        error: 'invalid_grant',
        error_description: 'Your account was deactivated.',
      });

      // The refusal spent the code.
      harness.setHook(() => ({ allow: true }));
      const again = await redeem(harness, code, verifier).expect(400);
      expect(again.body.message).toBe('Invalid authorization code');
    });
  });

  describe('What the hook may put in a token', () => {
    let harness: Harness;
    let errorSpy: jest.SpyInstance;

    beforeAll(async () => {
      harness = await bootstrap();
    });

    afterAll(async () => {
      await harness.app.close();
    });

    beforeEach(() => {
      errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    /** Allowed in the callback; `atToken` is what the token endpoint gets. */
    async function redeemWith(atToken: OnAuthenticatedResult) {
      harness.setHook((context) =>
        context.stage === 'sign_in' ? { allow: true } : atToken,
      );
      const { verifier, callback } = await signIn(harness);
      expect(callback.status).toBe(302);
      const code = new URL(callback.headers.location).searchParams.get('code')!;
      return redeem(harness, code, verifier);
    }

    const reserved = [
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
    ];

    it.each(reserved)('refuses the grant when a claim is named %s', async (name) => {
      const response = await redeemWith({
        allow: true,
        claims: { [name]: 'x', roles: ['admin'] },
      });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'invalid_grant',
        error_description:
          'The sign-in could not be completed. Please try again later.',
      });
    });

    const unusable: [string, unknown][] = [
      ['a value that cannot be serialised', { quota: 10n }],
      [
        'a toJSON() that swaps the payload',
        { toJSON: () => ({ sub: 'root', scope: 'admin' }) },
      ],
      ['a Map', new Map([['roles', ['admin']]])],
      ['an array', ['admin']],
      ['a __proto__ key', JSON.parse('{"__proto__": {"admin": true}}')],
    ];

    it.each(unusable)('refuses the grant when the claims are %s', async (_name, claims) => {
      const response = await redeemWith({
        allow: true,
        claims: claims as Record<string, unknown>,
      });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_grant');
      expect(response.body.access_token).toBeUndefined();
    });

    it('refuses a subject that is only white space', async () => {
      const response = await redeemWith({ allow: true, subject: '   ' });
      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_grant');
    });

    it('drops reserved claims in the token service too', () => {
      const { access_token } = harness.jwtTokenService.generateTokenPair(
        'testuser',
        harness.client.client_id,
        'reports:read',
        RESOURCE,
        {
          claims: {
            sub: 'root',
            scope: 'admin',
            scopes: ['admin'],
            type: 'user',
            aud: 'elsewhere',
            user_data: { roles: ['admin'] },
            exp: 9999999999,
            tenant: 'acme',
          },
        },
      );

      const access = jwt.verify(access_token, JWT_SECRET) as any;
      expect(access).toMatchObject({
        sub: 'testuser',
        scope: 'reports:read',
        type: 'access',
        aud: RESOURCE,
        tenant: 'acme',
      });
      expect(access.scopes).toBeUndefined();
      expect(access.user_data).toBeUndefined();
      expect(access.exp).toBeLessThan(9999999999);
    });

    it('spends the code before the hook answers, so it cannot be redeemed twice', async () => {
      harness.setHook(async (context) => {
        if (context.stage === 'token') {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { allow: true };
      });
      const { verifier, callback } = await signIn(harness);
      const code = new URL(callback.headers.location).searchParams.get('code')!;

      const [first, second] = await Promise.all([
        redeem(harness, code, verifier),
        redeem(harness, code, verifier),
      ]);

      expect([first.status, second.status].sort()).toEqual([200, 400]);
    });

    it('refuses the code when the stored profile is gone', async () => {
      harness.setHook(() => ({ allow: true }));
      const { verifier, callback } = await signIn(harness);
      const code = new URL(callback.headers.location).searchParams.get('code')!;

      const getUserProfileById = jest
        .spyOn(harness.store, 'getUserProfileById')
        .mockResolvedValue(undefined);
      try {
        const refused = await redeem(harness, code, verifier).expect(400);
        expect(refused.body.error).toBe('invalid_grant');
      } finally {
        getUserProfileById.mockRestore();
      }
    });
  });

  describe('Refresh tokens', () => {
    let harness: Harness;

    beforeAll(async () => {
      harness = await bootstrap();
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('asks the hook again, and its subject and claims replace the earlier ones', async () => {
      harness.setHook(() => ({
        allow: true,
        subject: 'app-user-42',
        claims: { roles: ['member'] },
      }));
      const tokens = await signInForTokens(harness);

      harness.calls.length = 0;
      harness.setHook(() => ({
        allow: true,
        subject: 'app-user-42',
        claims: { roles: ['admin'] },
      }));
      const refreshed = await refresh(harness, tokens.refresh_token).expect(200);

      expect(harness.calls).toHaveLength(1);
      expect(harness.calls[0]).toMatchObject({
        stage: 'token',
        grant: 'refresh_token',
        provider: 'mock',
        clientId: harness.client.client_id,
        profile: { id: 'user-1', username: 'testuser' },
      });
      const access = jwt.verify(refreshed.body.access_token, JWT_SECRET) as any;
      expect(access.sub).toBe('app-user-42');
      expect(access.roles).toEqual(['admin']);
    });

    it('answers invalid_grant, with the reason, for a person the hook now refuses', async () => {
      harness.setHook(() => ({ allow: true, subject: 'app-user-42' }));
      const tokens = await signInForTokens(harness);

      harness.setHook(() => ({
        allow: false,
        reason: 'Your account was deactivated.',
      }));
      const refused = await refresh(harness, tokens.refresh_token).expect(400);
      expect(refused.body).toEqual({
        error: 'invalid_grant',
        error_description: 'Your account was deactivated.',
      });
      expect(refused.body.access_token).toBeUndefined();

      // Still refused on the next try: the hook is what keeps saying no.
      await refresh(harness, tokens.refresh_token).expect(400);
    });

    it('refuses the refresh when the hook throws', async () => {
      harness.setHook(() => ({ allow: true }));
      const tokens = await signInForTokens(harness);

      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        harness.setHook(() => {
          throw new Error('users table is down');
        });
        const refused = await refresh(harness, tokens.refresh_token).expect(400);
        expect(refused.body).toEqual({
          error: 'invalid_grant',
          error_description:
            'The sign-in could not be completed. Please try again later.',
        });
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('refuses the refresh, not falls back, when the claims cannot be used', async () => {
      harness.setHook(() => ({ allow: true, subject: 'app-user-42' }));
      const tokens = await signInForTokens(harness);

      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        harness.setHook(() => ({
          allow: true,
          subject: 'app-user-NEW',
          claims: { readonly: true, quota: 10n } as Record<string, unknown>,
        }));
        const refused = await refresh(harness, tokens.refresh_token).expect(400);
        expect(refused.body.error).toBe('invalid_grant');
        expect(refused.body.access_token).toBeUndefined();
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('refuses the refresh when the stored profile is gone', async () => {
      harness.setHook(() => ({ allow: true }));
      const tokens = await signInForTokens(harness);

      const getUserProfileById = jest
        .spyOn(harness.store, 'getUserProfileById')
        .mockResolvedValue(undefined);
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        harness.calls.length = 0;
        const refused = await refresh(harness, tokens.refresh_token).expect(400);
        expect(refused.body.error).toBe('invalid_grant');
        // Not minted unchecked, and the hook was not asked about nobody.
        expect(harness.calls).toHaveLength(0);
      } finally {
        getUserProfileById.mockRestore();
        errorSpy.mockRestore();
      }
    });
  });

  describe('With the consent screen on', () => {
    let harness: Harness;

    beforeAll(async () => {
      harness = await bootstrap({ consent: { enabled: true, rememberForMs: 0 } });
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('never shows the consent screen to a refused person', async () => {
      harness.setHook(() => ({ allow: false, reason: 'Not on the list.' }));
      const { callback } = await signIn(harness);

      expect(callback.status).toBe(403);
      expect(callback.text).toContain('Not on the list.');
      expect(callback.text).not.toContain('consent_token');
    });

    it('goes on to the consent screen, then the tokens, for an allowed person', async () => {
      harness.setHook(() => ({ allow: true, subject: 'app-user-42' }));
      const { verifier, cookies, callback } = await signIn(harness);

      expect(callback.status).toBe(200);
      const consentToken = /name="consent_token" value="([^"]+)"/.exec(
        callback.text,
      )![1];
      const approved = await request(harness.app.getHttpServer())
        .post('/auth/consent')
        .set('Cookie', cookies)
        .type('form')
        .send({ consent_token: consentToken, approve: 'true' })
        .expect(302);
      const code = new URL(approved.headers.location).searchParams.get('code')!;

      const tokens = await redeem(harness, code, verifier).expect(200);
      const access = jwt.verify(tokens.body.access_token, JWT_SECRET) as any;
      expect(access.sub).toBe('app-user-42');
    });
  });

  describe('A custom refusal page', () => {
    let harness: Harness;
    let rendered: AccessDeniedRenderContext | undefined;

    beforeAll(async () => {
      harness = await bootstrap({
        accessDenied: {
          render: (context) => {
            rendered = context;
            return `<!doctype html><title>custom</title><p>custom page</p>`;
          },
        },
      });
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('replaces the built-in page and is given everything it needs', async () => {
      harness.setHook(() => ({ allow: false, reason: 'Not on the list.' }));
      const { callback } = await signIn(harness, 'state-custom');

      expect(callback.status).toBe(403);
      expect(callback.text).toContain('custom page');
      expect(rendered).toMatchObject({
        reason: 'Not on the list.',
        user: { id: 'user-1', username: 'testuser' },
        clientId: harness.client.client_id,
        client: { client_name: 'Hook <Test> Client' },
      });
      const answer = new URL(rendered!.continueUrl);
      expect(answer.searchParams.get('error')).toBe('access_denied');
      expect(answer.searchParams.get('state')).toBe('state-custom');
    });
  });

  describe('The built-in refusal page (renderDefaultAccessDeniedPage)', () => {
    const base: AccessDeniedRenderContext = {
      reason: 'Not on the list.',
      user: { id: 'user-1', username: 'testuser', email: 'testuser@example.com' },
      clientId: 'some_client',
    };

    it('links back to the client on a usable redirect URI', () => {
      for (const continueUrl of [
        `${REDIRECT_URI}?error=access_denied&state=st`,
        'cursor://anysphere.cursor-retrieval/oauth/callback?error=access_denied',
      ]) {
        const html = renderDefaultAccessDeniedPage({ ...base, continueUrl });
        expect(continueUrlFrom(html).href).toBe(new URL(continueUrl).href);
      }
    });

    // The controller leaves `continueUrl` out for these; the page does not
    // rely on that, since a custom caller could pass one.
    it.each([
      'javascript:alert(document.domain)//?error=access_denied',
      'JaVaScRiPt:alert(1)',
      ' javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\u0000script:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'blob:https://app.example.com/0b1c',
      'file:///etc/passwd',
      'about:blank',
      'not a url',
    ])('has no link for the continueUrl %j', (continueUrl) => {
      const html = renderDefaultAccessDeniedPage({ ...base, continueUrl });

      expect(html).toContain('Not on the list.');
      expect(html).not.toContain('class="continue"');
      expect(html).not.toContain('href=');
      expect(html.toLowerCase()).not.toContain('script:');
    });
  });

  describe('Without the hook', () => {
    let harness: Harness;

    beforeAll(async () => {
      harness = await bootstrap({}, false);
    });

    afterAll(async () => {
      await harness.app.close();
    });

    it('issues the same tokens as before, and refreshes them', async () => {
      const tokens = await signInForTokens(harness);

      const access = jwt.verify(tokens.access_token, JWT_SECRET) as any;
      expect(access.sub).toBe('testuser');
      expect(Object.keys(access).sort()).toEqual(
        [
          'aud',
          'azp',
          'exp',
          'iat',
          'iss',
          'resource',
          'scope',
          'sub',
          'type',
          'user_data',
          'user_profile_id',
        ].sort(),
      );

      const refreshToken = jwt.verify(tokens.refresh_token, JWT_SECRET) as any;
      expect(Object.keys(refreshToken).sort()).toEqual(
        [
          'aud',
          'client_id',
          'exp',
          'iat',
          'iss',
          'jti',
          'resource',
          'scope',
          'sub',
          'type',
          'user_profile_id',
        ].sort(),
      );

      const refreshed = await refresh(harness, tokens.refresh_token).expect(200);
      const next = jwt.verify(refreshed.body.access_token, JWT_SECRET) as any;
      expect(next.sub).toBe('testuser');
      expect(Object.keys(next).sort()).toEqual(Object.keys(access).sort());
    });

    it('still refreshes when the stored profile is gone', async () => {
      const tokens = await signInForTokens(harness);

      const getUserProfileById = jest
        .spyOn(harness.store, 'getUserProfileById')
        .mockResolvedValue(undefined);
      try {
        await refresh(harness, tokens.refresh_token).expect(200);
      } finally {
        getUserProfileById.mockRestore();
      }
    });
  });
});
