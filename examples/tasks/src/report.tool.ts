import { Controller } from '@nestjs/common';
import { Ctx, Payload } from '@nestjs/microservices';
import { z } from 'zod';
import { acceptedContent, McpContext, McpController, Tool } from '@rekog/mcp-nest';

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

@Controller()
@McpController()
export class ReportTools {
  /**
   * A long tool that runs as a task for a client with the extension, and as a
   * plain (slow) call for any other client.
   */
  @Tool({
    name: 'build_report',
    description: 'Builds a sales report. Takes a while.',
    parameters: z.object({ quarter: z.string(), seconds: z.number().default(20) }),
    task: { pollIntervalMs: 2_000 },
  })
  async buildReport(
    @Payload() { quarter, seconds }: { quarter: string; seconds: number },
    @Ctx() ctx: McpContext,
  ) {
    for (let done = 0; done < seconds; done++) {
      // A cancel aborts the signal: the sleep rejects and the work stops.
      await sleep(1_000, ctx.task?.signal);
      await ctx.reportProgress({
        progress: done + 1,
        total: seconds,
        message: `Read ${done + 1} of ${seconds} regions`,
      });
    }
    return { quarter, revenue: 1_250_000, regions: seconds };
  }

  /** A task that needs the person in the middle of the work. */
  @Tool({
    name: 'refund_order',
    description: 'Refunds an order after a confirmation.',
    parameters: z.object({ orderId: z.string() }),
    task: { support: 'required', pollIntervalMs: 1_000 },
  })
  async refund(
    @Payload() { orderId }: { orderId: string },
    @Ctx() ctx: McpContext,
  ) {
    const task = ctx.task!;
    await task.setStatusMessage('Looking the order up');
    await sleep(2_000, task.signal);
    const answers = await task.input({
      confirm: {
        method: 'elicitation/create',
        params: {
          mode: 'form',
          message: `Refund 49.90 EUR for order ${orderId}?`,
          requestedSchema: {
            type: 'object',
            properties: { confirm: { type: 'boolean', title: 'Refund' } },
            required: ['confirm'],
          },
        },
      },
    });
    const answer = acceptedContent(answers, 'confirm', z.object({ confirm: z.boolean() }));
    if (!answer?.confirm) {
      return { content: [{ type: 'text', text: `Order ${orderId} was not refunded` }] };
    }
    await task.setStatusMessage('Refunding');
    await sleep(2_000, task.signal);
    return { content: [{ type: 'text', text: `Order ${orderId} refunded` }] };
  }
}
