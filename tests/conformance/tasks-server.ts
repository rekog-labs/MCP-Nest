/**
 * The server the MCP conformance suite's SEP-2663 (Tasks) scenarios run
 * against — see `scripts/tasks-conformance.sh`. It has the fixture tools that
 * the scenarios name, each written as a user of mcp-nest would write it.
 *
 * TASK_DB=<file> shares a SQLite task store between processes (the replica
 * run); without it the store is in memory.
 */
import 'reflect-metadata';
import { Controller, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Ctx, Payload } from '@nestjs/microservices';
import { ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  acceptedContent,
  inputRequired,
  McpContext,
  McpController,
  McpStrategy,
  StreamableHttpTransport,
  Tool,
} from '@rekog/mcp-nest';
import { SqliteTaskStore } from './sqlite-task-store';

const say = (text: string) => ({ content: [{ type: 'text' as const, text }] });

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

const elicit = (message: string, properties: Record<string, unknown>) => ({
  method: 'elicitation/create' as const,
  params: {
    mode: 'form' as const,
    message,
    requestedSchema: { type: 'object' as const, properties },
  },
});

@Controller()
@McpController()
class Fixtures {
  @Tool({
    name: 'greet',
    description: 'Greets, at once',
    parameters: z.object({ name: z.string() }),
  })
  greet(@Payload() { name }: { name: string }) {
    return say(`Hello, ${name}!`);
  }

  @Tool({
    name: 'slow_compute',
    description: 'Sleeps for some seconds, then answers',
    parameters: z.object({
      seconds: z.number(),
      label: z.string().optional(),
    }),
    task: { pollIntervalMs: 200 },
  })
  async slowCompute(
    @Payload() { seconds, label }: { seconds: number; label?: string },
    @Ctx() ctx: McpContext,
  ) {
    await sleep(seconds * 1000, ctx.task?.signal);
    return say(`Computed ${label ?? 'result'} after ${seconds}s`);
  }

  @Tool({
    name: 'failing_job',
    description: 'A tool error after a second',
    task: { support: 'required' },
  })
  async failingJob(@Ctx() ctx: McpContext) {
    await sleep(1000, ctx.task?.signal);
    return { ...say('The job failed'), isError: true };
  }

  @Tool({
    name: 'protocol_error_job',
    description: 'Fails with a JSON-RPC error',
    task: { manual: true },
  })
  protocolErrorJob(@Ctx() ctx: McpContext) {
    return ctx.runAsTask(async () => {
      await sleep(200);
      throw new ProtocolError(-32603, 'The job hit a protocol error');
    });
  }

  @Tool({
    name: 'confirm_delete',
    description: 'Asks for a confirmation, then deletes',
    parameters: z.object({ filename: z.string() }),
    task: { support: 'required', pollIntervalMs: 200 },
  })
  async confirmDelete(
    @Payload() { filename }: { filename: string },
    @Ctx() ctx: McpContext,
  ) {
    const answers = await ctx.task!.input({
      confirm: elicit(`Delete ${filename}?`, { confirm: { type: 'boolean' } }),
    });
    const ok = acceptedContent(answers, 'confirm', z.object({ confirm: z.boolean() }));
    return say(ok?.confirm ? `Deleted ${filename}` : `Kept ${filename}`);
  }

  @Tool({
    name: 'multi_input',
    description: 'Asks two questions at once',
    task: { support: 'required', pollIntervalMs: 200 },
  })
  async multiInput(@Ctx() ctx: McpContext) {
    const answers = await ctx.task!.input({
      name: elicit('Your name?', { name: { type: 'string' } }),
      confirm: elicit('Go on?', { confirm: { type: 'boolean' } }),
    });
    return say(`Got ${Object.keys(answers).length} answers`);
  }

  @Tool({
    name: 'test_tool_with_task',
    description: 'Asks for a name in a multi round trip, then runs as a task',
    task: { support: 'required', manual: true },
  })
  testToolWithTask(@Ctx() ctx: McpContext) {
    const answer = ctx.getAcceptedContent('user_name', z.object({ name: z.string() }));
    if (!answer) {
      return inputRequired({
        inputRequests: {
          user_name: elicit('Your name?', { name: { type: 'string' } }),
        },
      });
    }
    return ctx.runAsTask(async () => say(`Hello, ${answer.name}!`));
  }
}

const mcp = new McpStrategy({
  name: 'mcp-nest-tasks-conformance',
  version: '0.0.1',
  tasks: {
    store: process.env.TASK_DB
      ? { type: 'custom', store: new SqliteTaskStore(process.env.TASK_DB) }
      : { type: 'memory' },
  },
  transports: [new StreamableHttpTransport({ statefulMode: false })],
});

@Module({ controllers: [Fixtures] })
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(Number(process.env.PORT ?? 3000));
}
void bootstrap();
