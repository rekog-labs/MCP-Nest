import { INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { McpAuthModule, MemoryStore } from '@rekog/mcp-nest-auth';
import type {
  OAuthProviderConfig,
  OAuthUserModuleAsyncOptions,
} from '@rekog/mcp-nest-auth';

const MockOAuthProvider: OAuthProviderConfig = {
  name: 'mock',
  strategy: class MockStrategy {
    name = 'mock';
    constructor(_options: any, _verify: any) {}
    authenticate() {}
  },
  strategyOptions: (options) => ({
    clientID: options.clientId,
    clientSecret: options.clientSecret,
    callbackURL: `${options.serverUrl}/auth/callback`,
  }),
  profileMapper: (profile: any) => ({
    id: profile.id,
    username: profile.username,
  }),
};

const config = {
  OAUTH_CLIENT_ID: 'config-client-id',
  OAUTH_CLIENT_SECRET: 'config-client-secret',
  JWT_SECRET: 'config-jwt-secret-that-is-at-least-32-characters',
  SERVER_URL: 'http://config.example.com',
};

describe('E2E: McpAuthModule.forRootAsync', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const start = async (
    overrides: Partial<OAuthUserModuleAsyncOptions> = {},
    values: Record<string, string> = config,
  ) => {
    const moduleFixture = await Test.createTestingModule({
      imports: [
        McpAuthModule.forRootAsync({
          imports: [ConfigModule.forRoot({ load: [() => values] })],
          inject: [ConfigService],
          useFactory: async (configService: ConfigService) => ({
            provider: MockOAuthProvider,
            clientId: configService.getOrThrow('OAUTH_CLIENT_ID'),
            clientSecret: configService.getOrThrow('OAUTH_CLIENT_SECRET'),
            jwtSecret: configService.getOrThrow('JWT_SECRET'),
            serverUrl: configService.getOrThrow('SERVER_URL'),
            cookieSecure: false,
          }),
          apiPrefix: 'auth',
          storeConfiguration: { type: 'custom', store: new MemoryStore() },
          ...overrides,
        }),
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(cookieParser());
    await app.init();
    return app;
  };

  it('uses the options returned by the injected factory', async () => {
    const server = (await start()).getHttpServer();

    const response = await request(server)
      .get('/.well-known/oauth-authorization-server')
      .expect(200);

    expect(response.body).toMatchObject({
      issuer: config.SERVER_URL,
      authorization_endpoint: `${config.SERVER_URL}/auth/authorize`,
      token_endpoint: `${config.SERVER_URL}/auth/token`,
      registration_endpoint: `${config.SERVER_URL}/auth/register`,
    });
  });

  it('registers routes from the static options', async () => {
    const server = (await start()).getHttpServer();

    await request(server)
      .post('/auth/register')
      .send({ client_name: 'c', redirect_uris: ['http://localhost/cb'] })
      .expect(201);
  });

  it('honours disableEndpoints given next to the factory', async () => {
    const server = (
      await start({ disableEndpoints: { register: true } })
    ).getHttpServer();

    await request(server).post('/auth/register').send({}).expect(404);
  });

  it('validates the options returned by the factory', async () => {
    await expect(
      start({}, { ...config, JWT_SECRET: 'too-short' }),
    ).rejects.toThrow(/jwtSecret must be at least 32 characters long/);
  });
});
