import 'reflect-metadata';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  defineSkill,
  MCP_STRATEGY,
  McpStrategy,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';
import { OrdersTool } from './orders.tool';

const mcp = new McpStrategy({
  name: 'skills',
  version: '0.0.1',
  skills: [
    // A folder of skill folders: src/skills/order-support/SKILL.md, …
    join(__dirname, 'skills'),
    // The same thing written in code — handy to try an idea out.
    defineSkill({
      name: 'tone-of-voice',
      description:
        'How this shop talks to customers. Use for every reply a customer will read.',
      instructions:
        '# Tone of voice\n\nBe brief and concrete. Say what happens next. Never blame the customer.',
    }),
  ],
  transports: [new StreamableHttpTransport()],
});

@Module({
  controllers: [OrdersTool],
  providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}

async function bootstrap() {
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const app = await NestFactory.create(AppModule);
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(port);
  console.log(`MCP server started on port ${port}`);
  console.log(
    `Serving skills: ${mcp.getSkills().map((skill) => skill.uri).join(', ')}`,
  );

  // Edit a SKILL.md while the server runs, then `kill -HUP <pid>`: the catalog
  // is scanned again and clients are told if the list changed.
  process.on('SIGHUP', () => {
    mcp
      .reloadSkills()
      .then((changes) => console.log('Skills reloaded:', changes))
      .catch((error) => console.error('Skill reload failed:', error));
  });
}
void bootstrap();
