import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { McpController, McpServerOptions, Tool } from '@rekog/mcp-nest';
import { z } from 'zod';
import { bootstrapMcpApp, createEraClient, ERAS } from './utils';

const LEVELS = ['error', 'warn', 'log', 'debug', 'verbose'] as const;

@McpController()
class Tools {
  @Tool({ name: 'fail', description: 'throws', parameters: z.object({}) })
  fail() {
    throw new RpcException('Meeting transcript not found');
  }
}

type Hook = NonNullable<McpServerOptions['toolErrorLogLevel']>;

describe.each(ERAS)('toolErrorLogLevel (%s era)', (era) => {
  const spies = {} as Record<(typeof LEVELS)[number], jest.SpyInstance>;

  beforeEach(() => {
    for (const level of LEVELS) {
      spies[level] = jest
        .spyOn(Logger.prototype, level)
        .mockImplementation(() => undefined);
    }
  });

  afterEach(() => {
    for (const level of LEVELS) spies[level].mockRestore();
  });

  const loggedAt = (message: string) =>
    LEVELS.filter((level) =>
      spies[level].mock.calls.some(([logged]) => logged === message),
    );

  const callFail = async (toolErrorLogLevel?: Hook) => {
    const { app, port } = await bootstrapMcpApp({
      controllers: [Tools],
      toolErrorLogLevel,
    });
    const client = await createEraClient(era, port);
    try {
      return (await client.callTool({ name: 'fail', arguments: {} })) as any;
    } finally {
      await client.close();
      await app.close();
    }
  };

  it.each<[string, Hook | undefined, string[]]>([
    ['defaults to error', undefined, ['error']],
    ['logs at warn', () => 'warn', ['warn']],
    ['logs at debug', () => 'debug', ['debug']],
    ['logs nothing for false', () => false, []],
  ])('%s', async (_label, hook, expected) => {
    const result = await callFail(hook);
    expect(loggedAt('Meeting transcript not found')).toEqual(expected);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Meeting transcript not found');
  });

  it('hands the thrown error to the hook', async () => {
    const hook = jest.fn<ReturnType<Hook>, Parameters<Hook>>(() => false);
    await callFail(hook);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][0]).toMatchObject({
      message: 'Meeting transcript not found',
    });
  });

  it('is not consulted for a protocol error', async () => {
    const hook = jest.fn<ReturnType<Hook>, Parameters<Hook>>(() => 'warn');
    const { app, port } = await bootstrapMcpApp({
      controllers: [Tools],
      toolErrorLogLevel: hook,
    });
    const client = await createEraClient(era, port);
    try {
      await expect(
        client.callTool({ name: 'missing', arguments: {} }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(hook).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await app.close();
    }
  });
});
