import {
  ArgumentsHost,
  Catch,
  IntrinsicException,
  Logger,
} from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { RpcException } from '@nestjs/microservices';
import { MissingRequiredClientCapabilityError } from '@modelcontextprotocol/server';
import { Observable, throwError } from 'rxjs';
import { McpContext } from '../transport/mcp-context';

/**
 * Surfaces the real error message of any exception thrown by an MCP
 * tool/resource/prompt handler, instead of NestJS's default "Internal server
 * error" masking.
 *
 * By default NestJS's RPC pipeline masks any non-`RpcException` to a generic
 * "Internal server error" before the strategy can read it, so a plain
 * `throw new Error('Order #42 not found')` reaches the agent as an opaque
 * failure. That is a safe default (it avoids leaking internals), but it is poor
 * DX when the message is meant for the caller. Register this filter to opt into
 * passing the original message through:
 *
 * ```typescript
 * // Globally (recommended) — applies to every MCP handler, but never overrides
 * // a more specific `@UseFilters()` you put on a controller/method.
 * providers: [{ provide: APP_FILTER, useClass: McpExceptionFilter }]
 * // In a hybrid app, the MCP microservice only sees global filters with:
 * app.connectMicroservice({ strategy }, { inheritAppConfig: true });
 * ```
 *
 * ```typescript
 * // Or per controller/method:
 * @UseFilters(McpExceptionFilter)
 * @McpController()
 * class MyTools { ... }
 * ```
 *
 * The surfaced message becomes an `isError: true` tool result (or a JSON-RPC
 * error for resources/prompts), so the agent can tell a real failure from a
 * successful call. For input problems, prefer the built-in Zod validation
 * (a clear "Invalid parameters: …" result) or `throw new RpcException(...)`:
 * those are surfaced without this filter. An `HttpException` is not: Nest masks
 * it too, and logs nothing.
 *
 * It logs an unexpected error with its stack, as the Nest filter it replaces
 * does, through the strategy's logger (`McpServerOptions.logging` applies). An
 * `RpcException` or `HttpException` is meant for the caller and is not logged.
 * Override {@link logException} to choose the level per error, or to log nothing.
 *
 * Because it is `@Catch()`-all, a global registration also sees errors from
 * plain HTTP controllers (and guards on the MCP route itself). Those are handed
 * to Nest's own `BaseExceptionFilter`, so HTTP clients get the usual status and
 * body (unknown errors stay masked as a 500). Registered via `APP_FILTER`, the
 * HTTP adapter is injected; registered by hand, pass it in like any
 * `BaseExceptionFilter`:
 *
 * ```typescript
 * app.useGlobalFilters(
 *   new McpExceptionFilter(app.get(HttpAdapterHost).httpAdapter),
 * );
 * ```
 *
 * Other contexts (`ws`, `graphql`) and non-MCP microservice transports are not
 * specially handled: they go through the MCP (RPC) branch below.
 */
@Catch()
export class McpExceptionFilter extends BaseExceptionFilter {
  private static readonly fallbackLogger = new Logger(McpExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): Observable<never> | void {
    if (host.getType() === 'http') {
      return super.catch(exception, host);
    }
    // RpcException already carries an explicit, client-facing payload.
    if (exception instanceof RpcException) {
      return throwError(() => exception.getError());
    }
    // Nest logs no `IntrinsicException` (the parent of `HttpException`), a client
    // that lacks a capability is no fault of the handler, and the work of a
    // cancelled task throws because it was told to stop. Any other
    // `ProtocolError` is logged: it can come from an MCP server that the handler
    // called.
    if (
      !(exception instanceof IntrinsicException) &&
      !(exception instanceof MissingRequiredClientCapabilityError) &&
      !mcpContextOf(host)?.task?.signal.aborted
    ) {
      this.logException(exception, host);
    }
    const message =
      exception instanceof Error ? exception.message : 'Internal server error';
    return throwError(() => ({ status: 'error', message }));
  }

  /** Logs an unexpected error of an MCP handler, by default at `error`. */
  protected logException(exception: unknown, host: ArgumentsHost): void {
    const logger = mcpContextOf(host)?.logger;
    (logger ?? McpExceptionFilter.fallbackLogger).error(exception);
  }
}

/**
 * The MCP context, if this is an MCP call. A global filter also sees other
 * contexts, where this argument can be anything: in GraphQL it is the args
 * object that the client sent.
 */
function mcpContextOf(host: ArgumentsHost): McpContext | undefined {
  const ctx = host.switchToRpc().getContext<unknown>();
  return ctx instanceof McpContext ? ctx : undefined;
}
