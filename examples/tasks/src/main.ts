import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  MCP_STRATEGY,
  McpStrategy,
  McpTasks,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';
import { ReportTools } from './report.tool';
import { ImportQueue, ImportTools } from './import.tool';

const mcp = new McpStrategy({
  name: 'try-docs-tasks',
  version: '0.0.1',
  transports: [new StreamableHttpTransport({ statefulMode: false })],
  // The memory store is the default; a server with replicas gives its own:
  // tasks: { store: { type: 'custom', store: new PgTaskStore(pool) } },
  tasks: { defaults: { ttlMs: 3_600_000, pollIntervalMs: 1_000 } },
});

@Module({
  controllers: [ReportTools, ImportTools],
  providers: [
    { provide: MCP_STRATEGY, useValue: mcp },
    // The host finishes its own tasks through the strategy's McpTasks.
    { provide: McpTasks, useValue: mcp.tasks },
    ImportQueue,
  ],
})
class AppModule {}

async function bootstrap() {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const app = await NestFactory.create(AppModule);
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(port);
  console.log(`MCP server started on http://localhost:${port}/mcp`);
}

void bootstrap();
