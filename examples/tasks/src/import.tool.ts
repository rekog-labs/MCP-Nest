import { Controller, Injectable } from '@nestjs/common';
import { Ctx, Payload } from '@nestjs/microservices';
import { z } from 'zod';
import { McpContext, McpController, McpTasks, Tool } from '@rekog/mcp-nest';

/**
 * A job queue of the host, in miniature: the work does not run in the tool's
 * handler, and finishes the task later through `McpTasks` (in a real app, in
 * another process that shares the task store).
 */
@Injectable()
export class ImportQueue {
  constructor(private readonly tasks: McpTasks) {}

  enqueue(source: string, taskId?: string): void {
    setTimeout(async () => {
      if (!taskId) return;
      await this.tasks.setStatusMessage(taskId, `Importing ${source}`);
      setTimeout(() => {
        void this.tasks.complete(taskId, {
          content: [{ type: 'text', text: `Imported 1204 rows from ${source}` }],
        });
      }, 5_000);
    }, 2_000);
  }
}

@Controller()
@McpController()
export class ImportTools {
  constructor(private readonly queue: ImportQueue) {}

  @Tool({
    name: 'start_import',
    description: 'Imports a CSV file in the background.',
    parameters: z.object({ source: z.string() }),
    task: { manual: true },
  })
  async startImport(
    @Payload() { source }: { source: string },
    @Ctx() ctx: McpContext,
  ) {
    if (!ctx.clientSupportsTasks()) {
      this.queue.enqueue(source);
      return { content: [{ type: 'text', text: `Import of ${source} queued` }] };
    }
    const task = await ctx.createTask({
      ttlMs: 24 * 3_600_000,
      pollIntervalMs: 2_000,
      statusMessage: 'Queued',
    });
    this.queue.enqueue(source, task.taskId);
    return task;
  }
}
