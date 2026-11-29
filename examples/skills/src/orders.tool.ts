import { McpController, Tool } from '@rekog/mcp-nest';
import { Payload } from '@nestjs/microservices';
import { z } from 'zod';

const ORDERS: Record<string, { status: string; total: number; shipping: number }> = {
  'A-1001': { status: 'delivered', total: 59.9, shipping: 4.9 },
  'A-1002': { status: 'processing', total: 120, shipping: 0 },
};

/** The tool the `order-support` skill tells a model to use. */
@McpController()
export class OrdersTool {
  @Tool({
    name: 'get-order',
    description: 'Look an order up by its number',
    parameters: z.object({ orderNumber: z.string() }),
  })
  getOrder(@Payload() { orderNumber }: { orderNumber: string }) {
    const order = ORDERS[orderNumber];
    return order
      ? { orderNumber, ...order }
      : { content: [{ type: 'text', text: `No order ${orderNumber}` }], isError: true };
  }
}
