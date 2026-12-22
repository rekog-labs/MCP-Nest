import {
  Catch,
  Logger,
  NotFoundException,
  RpcExceptionFilter,
  UseFilters,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { McpController, McpExceptionFilter, Tool } from '@rekog/mcp-nest';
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
    ['own-filter', 'boom', ['warn OwnFilter boom']],
    ['mcp-filter', 'boom', ['error McpExceptionFilter Error: boom']],
    ['mcp-filter-rpc', 'boom', []],
    ['mcp-filter-http', 'boom', []],
    ['unserializable', 'boom', ['error McpStrategy Error: boom']],
    ['dynamic', 'boom', ['error McpStrategy Error: boom']],
    ['dynamic-rpc', 'boom', []],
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
});
