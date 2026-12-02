import { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { McpController, Tool } from '@rekog/mcp-nest';
import { bootstrapMcpApp, createEraClient, ERAS } from './utils';

@McpController()
class VoidTools {
  @Tool({
    name: 'void-tool',
    description: 'A tool that performs a side effect and returns nothing',
    parameters: z.object({}),
  })
  voidTool() {}

  @Tool({
    name: 'async-void-tool',
    description: 'An async tool that performs a side effect and returns nothing',
    parameters: z.object({}),
  })
  async asyncVoidTool() {
    await Promise.resolve();
  }

  @Tool({
    name: 'null-tool',
    description: 'A tool that returns null',
    parameters: z.object({}),
  })
  nullTool() {
    return null;
  }
}

describe.each(ERAS)('E2E: void tool results (%s era)', (era) => {
  let app: INestApplication;
  let serverPort: number;

  beforeAll(async () => {
    const { app: a, port } = await bootstrapMcpApp({
      name: 'void-tool-server',
      controllers: [VoidTools],
    });
    app = a;
    serverPort = port;
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['void-tool', 'async-void-tool', 'null-tool'])(
    'serializes %s as empty content',
    async (name) => {
      const client = await createEraClient(era, serverPort);
      try {
        const result: any = await client.callTool({
          name,
          arguments: {},
        });

        expect(result.content).toEqual([]);
      } finally {
        await client.close();
      }
    },
  );
});
