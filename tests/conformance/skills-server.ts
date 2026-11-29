/**
 * The server the MCP conformance suite's SEP-2640 (Skills) scenarios run
 * against — see `scripts/skills-conformance.sh`.
 *
 * FIXTURE=sdk (default) serves the exact catalog the TypeScript SDK's own
 * conformance server serves (typescript-sdk `test/conformance/src/skills.ts`),
 * so the two implementations are judged on the same content. FIXTURE=native
 * serves a catalog assembled the mcp-nest way — a folder, a single skill
 * folder, `defineSkill()` and a `SkillFiles` adapter, merged — to put the
 * merging layer through the same checks.
 *
 * `pageSize: 1` makes `skills/list` and `resources/directory/read` page, so the
 * pagination checks do real work.
 */
import 'reflect-metadata';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import {
  defineSkill,
  McpSkillInput,
  McpStrategy,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';

const sdkCatalog = memorySkillFiles({
  'pdf-processing/SKILL.md': `---
name: pdf-processing
description: Extract, fill, and assemble PDF documents.
metadata:
  author: mcp-conformance
---
# PDF processing

Read references/FORMS.md before filling a form.
`,
  'pdf-processing/references/FORMS.md': `# Forms

Fill the fields from top to bottom.
`,
  'pdf-processing/scripts/extract.py': 'print("extract")\n',
  'acme/billing/refunds/SKILL.md': `---
name: refunds
description: Process customer refunds.
---
# Refunds
`,
  'acme/billing/refunds/templates/refund-email.md':
    'Your refund is on its way.\n',
});

const fixtures = join(__dirname, '..', 'fixtures');
const nativeCatalog: McpSkillInput[] = [
  join(fixtures, 'skills'),
  join(fixtures, 'single-skill', 'code-review'),
  defineSkill({
    name: 'tone-of-voice',
    description: 'How this shop talks to customers. Use for every reply.',
    instructions: '# Tone of voice\n\nBe brief and concrete.',
    frontmatter: { license: 'MIT', metadata: { author: 'mcp-nest' } },
    files: {
      'references/glossary.md': '# Glossary\n',
      'assets/logo.bin': new Uint8Array([0, 255, 1, 2, 254]),
    },
  }),
  memorySkillFiles({
    'acme/billing/refunds/SKILL.md':
      '---\nname: refunds\ndescription: Process customer refunds.\n---\n# Refunds\n',
    'acme/billing/refunds/templates/refund-email.md':
      'Your refund is on its way.\n',
  }),
];

const mcp = new McpStrategy({
  name: 'mcp-nest-skills-conformance',
  version: '0.0.1',
  skills: {
    sources: process.env.FIXTURE === 'native' ? nativeCatalog : [sdkCatalog],
    pageSize: 1,
    strict: true,
  },
  transports: [
    new StreamableHttpTransport({
      statefulMode: process.env.STATEFUL === '1',
    }),
  ],
});

@Module({})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: ['error'] });
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(Number(process.env.PORT ?? 3000));
}
void bootstrap();
