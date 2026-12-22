import {
  ArgumentsHost,
  Catch,
  IntrinsicException,
  Logger,
  NotFoundException,
  RpcExceptionFilter,
  UseFilters,
} from '@nestjs/common';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Ctx, Payload, RpcException } from '@nestjs/microservices';
import {
  McpContext,
  McpController,
  McpExceptionFilter,
  Tool,
} from '@rekog/mcp-nest';
import { Observable, throwError } from 'rxjs';
import { z } from 'zod';
import { bootstrapMcpApp, createEraClient, ERAS } from './utils';

/**
 * As in Nest's own transports, the exception filter that handles an error
 * decides what to log; the strategy logs only what no filter has seen.
 */

const parameters = z.object({});

@Catch()
class OwnFilter implements RpcExceptionFilter {
  private readonly logger = new Logger(OwnFilter.name);

  catch(exception: Error): Observable<never> {
    this.logger.warn(exception.message);
    return throwError(() => ({ status: 'error', message: exception.message }));
  }
}

class ExpectedError extends Error {}

@Catch()
class QuietFilter extends McpExceptionFilter {
  private readonly logger = new Logger(QuietFilter.name);

  protected logException(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof ExpectedError) {
      this.logger.warn(exception.message);
    } else {
      super.logException(exception, host);
    }
  }
}

@McpController()
class Tools {
  @Tool({ name: 'plain', description: 'd', parameters })
  plain() {
    throw new Error('boom');
  }

  @Tool({ name: 'rpc', description: 'd', parameters })
  rpc() {
    throw new RpcException('boom');
  }

  @Tool({ name: 'refused', description: 'd', parameters, task: { manual: true } })
  @UseFilters(McpExceptionFilter)
  refused(@Payload() _args: unknown, @Ctx() ctx: McpContext) {
    return ctx.runAsTask(async () => 'never');
  }

  @Tool({ name: 'http', description: 'd', parameters })
  http() {
    throw new NotFoundException('boom');
  }

  @Tool({ name: 'mcp-filter-intrinsic', description: 'd', parameters })
  @UseFilters(McpExceptionFilter)
  mcpFilterIntrinsic() {
    throw new IntrinsicException('boom');
  }

  @Tool({ name: 'mcp-filter-upstream', description: 'd', parameters })
  @UseFilters(McpExceptionFilter)
  mcpFilterUpstream() {
    // What an SDK client throws when a call to another MCP server fails.
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'boom');
  }

  @Tool({ name: 'own-filter', description: 'd', parameters })
  @UseFilters(OwnFilter)
  ownFilter() {
    throw new Error('boom');
  }

  @Tool({ name: 'mcp-filter', description: 'd', parameters })
  @UseFilters(McpExceptionFilter)
  mcpFilter() {
    throw new Error('boom');
  }

  @Tool({ name: 'mcp-filter-rpc', description: 'd', parameters })
  @UseFilters(McpExceptionFilter)
  mcpFilterRpc() {
    throw new RpcException('boom');
  }

  @Tool({ name: 'mcp-filter-http', description: 'd', parameters })
  @UseFilters(McpExceptionFilter)
  mcpFilterHttp() {
    throw new NotFoundException('boom');
  }

  @Tool({ name: 'quiet-expected', description: 'd', parameters })
  @UseFilters(QuietFilter)
  quietExpected() {
    throw new ExpectedError('boom');
  }

  @Tool({ name: 'quiet-unexpected', description: 'd', parameters })
  @UseFilters(QuietFilter)
  quietUnexpected() {
    throw new Error('boom');
  }

  @Tool({ name: 'unserializable', description: 'd', parameters })
  unserializable() {
    return { toJSON: () => { throw new Error('boom'); } };
  }
}

describe.each(ERAS)('Tool error logging (%s era)', (era) => {
  const logged: string[] = [];
  const spies: jest.SpyInstance[] = [];

  beforeEach(() => {
    logged.length = 0;
    for (const level of ['error', 'warn'] as const) {
      spies.push(
        jest.spyOn(Logger.prototype, level).mockImplementation(function (
          this: { context?: string },
          message: unknown,
        ) {
          // `Error: boom` is the instance (so its stack too), `boom` a string.
          logged.push(`${level} ${this.context} ${String(message)}`);
        }),
      );
    }
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  it.each<[string, string, string[]]>([
    [
      'plain',
      'Internal server error',
      ['error RpcExceptionsHandler Error: boom'],
    ],
    ['rpc', 'boom', []],
    // Masked and not logged, as in Nest.
    ['http', 'Internal server error', []],
    ['mcp-filter-intrinsic', 'boom', []],
    ['mcp-filter-upstream', 'boom', ['error McpStrategy ProtocolError: boom']],
    ['own-filter', 'boom', ['warn OwnFilter boom']],
    ['mcp-filter', 'boom', ['error McpStrategy Error: boom']],
    ['quiet-expected', 'boom', ['warn QuietFilter boom']],
    ['quiet-unexpected', 'boom', ['error McpStrategy Error: boom']],
    ['mcp-filter-rpc', 'boom', []],
    ['mcp-filter-http', 'boom', []],
    ['unserializable', 'boom', ['error McpStrategy Error: boom']],
    ['dynamic', 'boom', ['error McpStrategy Error: boom']],
    ['dynamic-rpc', 'boom', []],
    ['dynamic-string', 'boom', ['error McpStrategy boom']],
    ['dynamic-object', 'boom', ['error McpStrategy [object Object]']],
  ])('%s', async (name, text, expected) => {
    const { app, port, strategy } = await bootstrapMcpApp({
      controllers: [Tools],
    });
    strategy.registerTool({
      name: 'dynamic',
      description: 'd',
      handler: () => {
        throw new Error('boom');
      },
    });
    strategy.registerTool({
      name: 'dynamic-rpc',
      description: 'd',
      handler: () => {
        throw new RpcException('boom');
      },
    });
    for (const [tool, thrown] of [
      ['dynamic-string', 'boom'],
      ['dynamic-object', { message: 'boom' }],
    ] as const) {
      strategy.registerTool({
        name: tool,
        description: 'd',
        handler: () => {
          throw thrown;
        },
      });
    }
    const client = await createEraClient(era, port);
    try {
      expect(await client.callTool({ name, arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text }],
      });
      expect(logged).toEqual(expected);
    } finally {
      await client.close();
      await app.close();
    }
  });

  it('does not log a client refused for a missing capability', async () => {
    const { app, port } = await bootstrapMcpApp({ controllers: [Tools] });
    const client = await createEraClient(era, port);
    try {
      await expect(
        client.callTool({ name: 'refused', arguments: {} }),
      ).rejects.toMatchObject({ code: -32021 });
      expect(logged).toEqual([]);
    } finally {
      await client.close();
      await app.close();
    }
  });

  it.each([false as const, { level: ['warn' as const] }])(
    'McpExceptionFilter obeys logging: %j',
    async (logging) => {
      const { app, port } = await bootstrapMcpApp({
        controllers: [Tools],
        logging,
      });
      const client = await createEraClient(era, port);
      try {
        expect(
          await client.callTool({ name: 'mcp-filter', arguments: {} }),
        ).toMatchObject({ isError: true });
        expect(logged).toEqual([]);
      } finally {
        await client.close();
        await app.close();
      }
    },
  );
});

describe('McpExceptionFilter outside MCP', () => {
  it.each([{ task: { title: 'x' } }, { task: 'x' }, { logger: 'x' }, undefined])(
    'logs through its own logger when the context is %j',
    (args) => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        const host = new ExecutionContextHost([{}, args]);
        host.setType('graphql');
        const boom = new Error('boom');
        expect(() => new McpExceptionFilter().catch(boom, host)).not.toThrow();
        expect(error.mock.calls).toEqual([[boom]]);
      } finally {
        error.mockRestore();
      }
    },
  );
});
