/**
 * Skills over MCP — the `io.modelcontextprotocol/skills` extension (SEP-2640).
 *
 * The client side is the SDK's own `SkillsClient`, which verifies every file it
 * reads against the digest and size in the skill's entry. A passing read here
 * therefore means the served bytes are exactly the bytes the entry describes.
 */
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INestApplication,
  Inject,
  Injectable,
  OnModuleInit,
} from '@nestjs/common';
import { Payload } from '@nestjs/microservices';
import {
  SKILLS_EXTENSION_ID,
  SkillsClient,
} from '@modelcontextprotocol/client/ext/skills';
import {
  memorySkillFiles,
  skillEntry,
  SkillsExtension,
} from '@modelcontextprotocol/server/ext/skills';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
} from 'bun:test';
import {
  defineSkill,
  MCP_STRATEGY,
  McpController,
  McpStrategy,
  Resource,
  SkillSource,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';
import {
  bootstrapMcpApp,
  createEraClient,
  createStdioClient,
  createStreamableClient,
  ERAS,
} from './utils';

const SKILLS_DIR = join(__dirname, 'fixtures', 'skills');
const SINGLE_SKILL_DIR = join(__dirname, 'fixtures', 'single-skill', 'code-review');

const refunds = defineSkill({
  name: 'refunds',
  description:
    'Process a customer refund: "full" or partial. Use when a user asks for money back # not a comment',
  instructions: '# Refunds\n\nLook the order up before you refund it.',
  frontmatter: { license: 'MIT', metadata: { version: '1.0.0' } },
  files: {
    'references/policy.md': '# Policy\n\nRefunds are possible for 30 days.\n',
    'assets/logo.bin': new Uint8Array([0, 255, 1, 2, 254]),
  },
});

/** A decorator resource that claims a URI inside the skill namespace. */
@McpController()
class ShadowingResource {
  @Resource({
    name: 'own-git-workflow',
    uri: 'skill://git-workflow/SKILL.md',
    mimeType: 'text/plain',
  })
  read(@Payload() { uri }: { uri: string }) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'from the app' }] };
  }
}

@McpController()
class StaticResource {
  @Resource({
    name: 'static-resource',
    description: 'A decorator resource next to the skills',
    uri: 'mcp://static-resource',
    mimeType: 'text/plain',
  })
  getStaticResource(@Payload() { uri }: { uri: string }) {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: 'static content' }],
    };
  }
}

/** A throwaway copy of the fixture skills, for tests that change files. */
async function copyOfSkills(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-nest-skills-'));
  await cp(SKILLS_DIR, dir, { recursive: true });
  return dir;
}

async function addSkill(root: string, name: string, description: string) {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(
    join(root, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
}

const names = (skills: { frontmatter: { name: string } }[]) =>
  skills.map((skill) => skill.frontmatter.name).sort();

describe.each(ERAS)('E2E: Skills over MCP (%s era)', (era) => {
  describe('a skills folder next to decorator resources', () => {
    let app: INestApplication;
    let port: number;
    let strategy: McpStrategy;

    beforeAll(async () => {
      ({ app, port, strategy } = await bootstrapMcpApp({
        controllers: [StaticResource],
        skills: SKILLS_DIR,
      }));
    });

    afterAll(async () => {
      await app.close();
    });

    it('declares the extension and the resources capability', async () => {
      const client = await createEraClient(era, port);
      try {
        const capabilities = client.getServerCapabilities();
        expect(capabilities?.extensions?.[SKILLS_EXTENSION_ID]).toEqual({
          directoryRead: true,
        });
        expect(capabilities?.resources).toBeDefined();
        expect(new SkillsClient(client).supported).toBe(true);
      } finally {
        await client.close();
      }
    });

    it('lists every skill with its frontmatter and a complete, hashed manifest', async () => {
      const client = await createEraClient(era, port);
      try {
        const { skills } = await new SkillsClient(client).list();
        expect(names(skills)).toEqual(['git-workflow', 'pdf-processing']);

        const pdf = skills.find((s) => s.frontmatter.name === 'pdf-processing')!;
        expect(pdf.uri).toBe('skill://pdf-processing/SKILL.md');
        expect(pdf.frontmatter).toMatchObject({
          license: 'Apache-2.0',
          metadata: { version: '2.1.0' },
        });
        const resources = pdf.resources as { uri: string; digest: string }[];
        expect(resources.map((r) => r.uri).sort()).toEqual([
          'skill://pdf-processing/SKILL.md',
          'skill://pdf-processing/references/FORMS.md',
          'skill://pdf-processing/scripts/extract.py',
          'skill://pdf-processing/templates/invoice.md',
        ]);
        for (const resource of resources) {
          expect(resource.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
        }

        // The strategy reports the same entries without a round trip.
        expect(strategy.getSkills()).toEqual(skills);
      } finally {
        await client.close();
      }
    });

    it('serves SKILL.md and supporting files that verify against the entry', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        const { skills } = await skillsClient.list();
        const pdf = skills.find((s) => s.frontmatter.name === 'pdf-processing')!;

        const manifest = await skillsClient.read(pdf);
        expect(manifest.verified).toBe(true);
        expect(manifest.body).toContain('# PDF processing');

        const reference = await skillsClient.read(pdf, 'references/FORMS.md');
        expect(reference.verified).toBe(true);
        expect(reference.text).toContain('Fill every required field');

        const script = await skillsClient.read(pdf, 'scripts/extract.py');
        expect(script.verified).toBe(true);
        expect(script.text).toContain('#!/usr/bin/env python3');
      } finally {
        await client.close();
      }
    });

    it('returns one skill by URI with skills/get, and -32602 for an unknown one', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        const { skill } = await skillsClient.get('skill://git-workflow/SKILL.md');
        expect(skill.frontmatter.name).toBe('git-workflow');

        await expect(
          skillsClient.get('skill://missing/SKILL.md'),
        ).rejects.toMatchObject({ code: -32602 });
      } finally {
        await client.close();
      }
    });

    it('lists the direct children of a skill directory', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        expect(skillsClient.directoryRead).toBe(true);
        const { resources } = await skillsClient.readDirectory(
          'skill://pdf-processing',
        );
        expect(
          resources.map((r) => [r.name, r.mimeType]).sort(),
        ).toEqual([
          ['SKILL.md', 'text/markdown'],
          ['references', 'inode/directory'],
          ['scripts', 'inode/directory'],
          ['templates', 'inode/directory'],
        ]);
      } finally {
        await client.close();
      }
    });

    it('shows skills in resources/list without hiding decorator resources', async () => {
      const client = await createEraClient(era, port);
      try {
        const { resources } = await client.listResources();
        expect(resources.map((r) => r.uri).sort()).toEqual([
          'mcp://static-resource',
          'skill://git-workflow/SKILL.md',
          'skill://pdf-processing/SKILL.md',
        ]);
        const skill = resources.find(
          (r) => r.uri === 'skill://git-workflow/SKILL.md',
        )!;
        expect(skill.name).toBe('git-workflow');
        expect(skill.mimeType).toBe('text/markdown');
        expect(skill.description).toContain('Git conventions');

        const { resourceTemplates } = await client.listResourceTemplates();
        expect(resourceTemplates.map((t) => t.uriTemplate)).toContain(
          'skill://{+path}',
        );
      } finally {
        await client.close();
      }
    });

    it('keeps decorator resources readable and reads skill files as plain resources', async () => {
      const client = await createEraClient(era, port);
      try {
        const own = await client.readResource({ uri: 'mcp://static-resource' });
        expect((own.contents[0] as { text: string }).text).toBe('static content');

        const skill = await client.readResource({
          uri: 'skill://git-workflow/SKILL.md',
        });
        expect(skill.contents[0]).toMatchObject({
          uri: 'skill://git-workflow/SKILL.md',
          mimeType: 'text/markdown',
        });
        expect((skill.contents[0] as { text: string }).text).toContain(
          '# Git workflow',
        );
      } finally {
        await client.close();
      }
    });

    it('answers -32602 for a skill file that does not exist', async () => {
      const client = await createEraClient(era, port);
      try {
        await expect(
          client.readResource({ uri: 'skill://git-workflow/nope.md' }),
        ).rejects.toMatchObject({ code: -32602 });
        await expect(
          client.readResource({ uri: 'other://nothing' }),
        ).rejects.toMatchObject({ code: -32602 });
      } finally {
        await client.close();
      }
    });
  });

  describe('skills defined in code, mixed with folders', () => {
    let app: INestApplication;
    let port: number;

    beforeAll(async () => {
      ({ app, port } = await bootstrapMcpApp({
        controllers: [],
        skills: [SKILLS_DIR, SINGLE_SKILL_DIR, refunds],
      }));
    });

    afterAll(async () => {
      await app.close();
    });

    it('merges a folder of skills, a single skill folder and defineSkill() into one catalog', async () => {
      const client = await createEraClient(era, port);
      try {
        const { skills } = await new SkillsClient(client).list();
        expect(names(skills)).toEqual([
          'code-review',
          'git-workflow',
          'pdf-processing',
          'refunds',
        ]);
      } finally {
        await client.close();
      }
    });

    it('serves an inline skill like a skill on disk: frontmatter, text and binary files', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        const { skill } = await skillsClient.get('skill://refunds/SKILL.md');
        expect(skill.frontmatter).toEqual({
          name: 'refunds',
          description:
            'Process a customer refund: "full" or partial. Use when a user asks for money back # not a comment',
          license: 'MIT',
          metadata: { version: '1.0.0' },
        });

        const manifest = await skillsClient.read(skill);
        expect(manifest.verified).toBe(true);
        expect(manifest.body).toContain('Look the order up');

        const policy = await skillsClient.read(skill, 'references/policy.md');
        expect(policy.text).toContain('30 days');

        const logo = await skillsClient.read(skill, 'assets/logo.bin');
        expect(logo.verified).toBe(true);
        expect(Array.from(logo.bytes)).toEqual([0, 255, 1, 2, 254]);
      } finally {
        await client.close();
      }
    });

    it('serves a folder that is itself one skill under its folder name', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        const { skill } = await skillsClient.get('skill://code-review/SKILL.md');
        expect((await skillsClient.read(skill)).body).toContain('# Code review');
      } finally {
        await client.close();
      }
    });
  });

  describe('runtime registration and reload', () => {
    @Injectable()
    class SkillsFromAService implements OnModuleInit {
      constructor(@Inject(MCP_STRATEGY) private readonly strategy: McpStrategy) {}

      async onModuleInit() {
        await this.strategy.registerSkills(refunds);
      }
    }

    let app: INestApplication;
    let port: number;
    let strategy: McpStrategy;
    let dir: string;

    beforeAll(async () => {
      dir = await copyOfSkills();
      ({ app, port, strategy } = await bootstrapMcpApp({
        controllers: [],
        providers: [SkillsFromAService],
        skills: dir,
      }));
    });

    afterAll(async () => {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    });

    const listed = async () => {
      const client = await createEraClient(era, port);
      try {
        return names((await new SkillsClient(client).list()).skills);
      } finally {
        await client.close();
      }
    };

    it('serves skills a provider registered in onModuleInit', async () => {
      expect(await listed()).toEqual([
        'git-workflow',
        'pdf-processing',
        'refunds',
      ]);
    });

    it('picks up a skill added on disk after reloadSkills()', async () => {
      await addSkill(dir, 'release-notes', 'Write release notes for a tag.');
      expect(await listed()).not.toContain('release-notes');

      const changes = await strategy.reloadSkills();
      expect(changes).toMatchObject({
        added: ['skill://release-notes/SKILL.md'],
        removed: [],
        listChanged: true,
      });
      expect(await listed()).toContain('release-notes');
    });

    it('reports an edit to a supporting file as changed, not as a list change', async () => {
      await writeFile(
        join(dir, 'pdf-processing', 'references', 'FORMS.md'),
        '# Forms\n\nNew guidance.\n',
      );
      const changes = await strategy.reloadSkills();
      expect(changes).toMatchObject({
        added: [],
        removed: [],
        changed: ['skill://pdf-processing/SKILL.md'],
        listChanged: false,
      });

      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        const { skill } = await skillsClient.get(
          'skill://pdf-processing/SKILL.md',
        );
        const file = await skillsClient.read(skill, 'references/FORMS.md');
        expect(file.verified).toBe(true);
        expect(file.text).toContain('New guidance.');
      } finally {
        await client.close();
      }
    });

    it('adds and removes sources at runtime', async () => {
      const onCall = defineSkill({
        name: 'on-call',
        description: 'Handle a page. Use when an alert fires.',
        instructions: '# On call',
      });
      await strategy.registerSkills(onCall);
      expect(await listed()).toContain('on-call');

      await strategy.removeSkills(onCall);
      expect(await listed()).not.toContain('on-call');
    });

    it('rejects a source that collides with a served skill and keeps serving the rest', async () => {
      const before = await listed();
      const clash = defineSkill({
        name: 'git-workflow',
        description: 'A second skill with a name that is already taken.',
        instructions: '# Clash',
      });
      await expect(strategy.registerSkills(clash)).rejects.toThrow(
        /both contain "git-workflow"/,
      );
      expect(await listed()).toEqual(before);
      // The rejected source is gone again: a later reload is not doomed.
      await expect(strategy.reloadSkills()).resolves.toBeDefined();
    });

    it('rejects a missing folder at runtime and keeps serving', async () => {
      const before = await listed();
      await expect(
        strategy.registerSkills(join(dir, 'does-not-exist')),
      ).rejects.toThrow(/Skills folder not found/);
      expect(await listed()).toEqual(before);
    });
  });

  describe('a custom SkillSource', () => {
    let app: INestApplication;
    let port: number;
    let strategy: McpStrategy;

    beforeAll(async () => {
      const files = {
        'SKILL.md':
          '---\nname: tenant-guide\ndescription: How this tenant works. Use for tenant questions.\n---\n\n# Tenant guide\n',
      };
      const entry = await skillEntry('tenant-guide', files);
      const source: SkillSource = {
        list: async () => ({ skills: [entry] }),
        get: async (uri) => (uri === entry.uri ? entry : undefined),
        read: async (uri) =>
          uri === entry.uri
            ? { text: files['SKILL.md'], mimeType: 'text/markdown' }
            : undefined,
        listResources: async () => [
          { uri: entry.uri, name: 'tenant-guide', mimeType: 'text/markdown' },
        ],
      };
      ({ app, port, strategy } = await bootstrapMcpApp({
        controllers: [],
        skills: { source },
      }));
    });

    afterAll(async () => {
      await app.close();
    });

    it('serves the skills the source answers for', async () => {
      const client = await createEraClient(era, port);
      try {
        const skillsClient = new SkillsClient(client);
        // No `readDirectory` on the source, so the setting is not declared.
        expect(skillsClient.directoryRead).toBe(false);

        const { skills } = await skillsClient.list();
        expect(names(skills)).toEqual(['tenant-guide']);
        const manifest = await skillsClient.read(skills[0]);
        expect(manifest.verified).toBe(true);
        expect(manifest.body).toContain('# Tenant guide');

        const { resources } = await client.listResources();
        expect(resources.map((r) => r.uri)).toEqual([
          'skill://tenant-guide/SKILL.md',
        ]);
      } finally {
        await client.close();
      }
    });

    it('does not accept registerSkills() next to a custom source', async () => {
      await expect(strategy.registerSkills(refunds)).rejects.toThrow(
        /custom `source`/,
      );
      await expect(strategy.reloadSkills()).resolves.toBeUndefined();
    });
  });

  describe('without skills', () => {
    let app: INestApplication;
    let port: number;
    let strategy: McpStrategy;

    beforeAll(async () => {
      ({ app, port, strategy } = await bootstrapMcpApp({
        controllers: [StaticResource],
      }));
    });

    afterAll(async () => {
      await app.close();
    });

    it('does not declare the extension', async () => {
      const client = await createEraClient(era, port);
      try {
        expect(
          client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION_ID],
        ).toBeUndefined();
        const { resourceTemplates } = await client.listResourceTemplates();
        expect(resourceTemplates).toEqual([]);
      } finally {
        await client.close();
      }
    });

    it('starts serving skills registered after startup, for new connections', async () => {
      await strategy.registerSkills(refunds);
      const client = await createEraClient(era, port);
      try {
        const { skills } = await new SkillsClient(client).list();
        expect(names(skills)).toEqual(['refunds']);
      } finally {
        await client.close();
        await strategy.removeSkills(refunds);
      }
    });
  });
});

describe('E2E: Skills over MCP — precedence and transports', () => {
  it("serves the app's own resource when it matches a skill URI", async () => {
    const { app, port } = await bootstrapMcpApp({
      controllers: [ShadowingResource],
      skills: SKILLS_DIR,
    });
    const client = await createStreamableClient(port);
    try {
      const own = await client.readResource({
        uri: 'skill://git-workflow/SKILL.md',
      });
      expect((own.contents[0] as { text: string }).text).toBe('from the app');

      // Files the app does not claim still come from the skill.
      const skill = await client.readResource({
        uri: 'skill://pdf-processing/SKILL.md',
      });
      expect((skill.contents[0] as { text: string }).text).toContain(
        '# PDF processing',
      );
    } finally {
      await client.close();
      await app.close();
    }
  });

  it('serves skills over stdio', async () => {
    const client = await createStdioClient({
      serverScriptPath: join(__dirname, 'fixtures', 'stdio-skills-server.ts'),
    });
    try {
      const skillsClient = new SkillsClient(client);
      expect(skillsClient.supported).toBe(true);
      const { skills } = await skillsClient.list();
      expect(names(skills)).toEqual(['git-workflow', 'pdf-processing']);
      const pdf = skills.find((s) => s.frontmatter.name === 'pdf-processing')!;
      const file = await skillsClient.read(pdf, 'references/FORMS.md');
      expect(file.verified).toBe(true);
    } finally {
      await client.close();
    }
  });
});

/**
 * Requirements of the Skills specification that the official conformance
 * suite's server scenarios (`scripts/skills-conformance.sh`) carry as
 * traceability rows but emit no check for. The row ids are quoted so a future
 * scenario can replace the test.
 */
describe.each(ERAS)(
  'E2E: Skills over MCP — spec rows without a conformance check (%s era)',
  (era) => {
    describe('nested skills', () => {
      let app: INestApplication;
      let port: number;

      beforeAll(async () => {
        const skillMd = (name: string) =>
          `---\nname: ${name}\ndescription: The ${name} skill.\n---\n# ${name}\n`;
        ({ app, port } = await bootstrapMcpApp({
          controllers: [],
          skills: {
            sources: [
              memorySkillFiles({
                'outer/SKILL.md': skillMd('outer'),
                'outer/guide.md': '# Guide\n',
                'outer/inner/SKILL.md': skillMd('inner'),
                'outer/inner/notes.md': '# Notes\n',
              }),
            ],
            strict: true,
          },
        }));
      });

      afterAll(async () => {
        await app.close();
      });

      // sep-2640-nested-skills-permitted, sep-2640-nested-publication-flat
      it('publishes a nested skill as an ordinary, flat entry', async () => {
        const client = await createEraClient(era, port);
        try {
          const { skills } = await new SkillsClient(client).list();
          expect(skills.map((skill) => skill.uri).sort()).toEqual([
            'skill://outer/SKILL.md',
            'skill://outer/inner/SKILL.md',
          ]);
          const inner = skills.find((s) => s.frontmatter.name === 'inner')!;
          expect(Object.keys(inner).sort()).toEqual([
            'frontmatter',
            'resources',
            'uri',
          ]);
        } finally {
          await client.close();
        }
      });

      // sep-2640-resources-nested-completeness
      it("lists the nested skill's files in the enclosing skill's manifest too", async () => {
        const client = await createEraClient(era, port);
        try {
          const skillsClient = new SkillsClient(client);
          const { skills } = await skillsClient.list();
          const uris = (name: string) =>
            (
              skills.find((s) => s.frontmatter.name === name)!
                .resources as { uri: string }[]
            )
              .map((r) => r.uri)
              .sort();

          expect(uris('outer')).toEqual([
            'skill://outer/SKILL.md',
            'skill://outer/guide.md',
            'skill://outer/inner/SKILL.md',
            'skill://outer/inner/notes.md',
          ]);
          expect(uris('inner')).toEqual([
            'skill://outer/inner/SKILL.md',
            'skill://outer/inner/notes.md',
          ]);

          // Read as a supporting file of the enclosing skill, and as its own.
          const outer = skills.find((s) => s.frontmatter.name === 'outer')!;
          const inner = skills.find((s) => s.frontmatter.name === 'inner')!;
          expect((await skillsClient.read(outer, 'inner/notes.md')).verified).toBe(true);
          expect((await skillsClient.read(inner, 'notes.md')).verified).toBe(true);
        } finally {
          await client.close();
        }
      });
    });

    describe('directories', () => {
      let app: INestApplication;
      let port: number;
      let dir: string;

      beforeAll(async () => {
        dir = await copyOfSkills();
        await mkdir(join(dir, 'pdf-processing', 'empty'));
        ({ app, port } = await bootstrapMcpApp({
          controllers: [],
          skills: dir,
        }));
      });

      afterAll(async () => {
        await app.close();
        await rm(dir, { recursive: true, force: true });
      });

      // sep-2640-directory-read-empty-dir
      it('answers an empty resources array for an empty directory', async () => {
        const client = await createEraClient(era, port);
        try {
          const { resources } = await new SkillsClient(client).readDirectory(
            'skill://pdf-processing/empty',
          );
          expect(resources).toEqual([]);
        } finally {
          await client.close();
        }
      });

      // sep-2640-directory-read-cache-attributes
      it('carries ttlMs and cacheScope on directory results from 2026-07-28 on', async () => {
        const client = await createEraClient(era, port);
        try {
          const result = await new SkillsClient(client).readDirectory(
            'skill://pdf-processing',
          );
          if (era === 'modern') {
            expect(typeof result.ttlMs).toBe('number');
            expect(['public', 'private']).toContain(result.cacheScope);
          } else {
            expect(result.ttlMs).toBeUndefined();
            expect(result.cacheScope).toBeUndefined();
          }
        } finally {
          await client.close();
        }
      });
    });

    describe('a partial, dynamic catalog under another URI scheme', () => {
      let app: INestApplication;
      let port: number;
      const uri = 'github://acme/handbook/skills/onboarding/SKILL.md';
      const text =
        '---\nname: onboarding\ndescription: Onboard a new engineer.\n---\n# Onboarding\n';

      beforeAll(async () => {
        const entry = {
          uri,
          frontmatter: {
            name: 'onboarding',
            description: 'Onboard a new engineer.',
          },
          resources: 'dynamic' as const,
        };
        const source: SkillSource = {
          // Unenumerable on purpose: nothing is listed.
          list: async () => ({ skills: [] }),
          get: async (asked) => (asked === uri ? entry : undefined),
          read: async (asked) =>
            asked === uri ? { text, mimeType: 'text/markdown' } : undefined,
        };
        ({ app, port } = await bootstrapMcpApp({
          controllers: [],
          skills: { source, baseUri: 'github://acme/handbook/skills/' },
        }));
      });

      afterAll(async () => {
        await app.close();
      });

      // sep-2640-skills-list-may-be-partial, sep-2640-skills-get-answers-unlisted,
      // sep-2640-resources-dynamic-marker, sep-2640-enumeration-scheme-uniform
      it('answers skills/get and resources/read for a skill no listing mentions', async () => {
        const client = await createEraClient(era, port);
        try {
          const skillsClient = new SkillsClient(client);
          expect((await skillsClient.list()).skills).toEqual([]);

          const { skill } = await skillsClient.get(uri);
          expect(skill.resources).toBe('dynamic');

          const manifest = await skillsClient.read(skill);
          expect(manifest.verified).toBe(false);
          expect(manifest.body).toContain('# Onboarding');

          const raw = await client.readResource({ uri });
          expect((raw.contents[0] as { text: string }).text).toBe(text);
        } finally {
          await client.close();
        }
      });
    });

    describe('errors', () => {
      let app: INestApplication;
      let port: number;
      let failing = false;

      beforeAll(async () => {
        const files = memorySkillFiles({
          'flaky/SKILL.md':
            '---\nname: flaky\ndescription: Storage fails after startup.\n---\n# Flaky\n',
        });
        ({ app, port } = await bootstrapMcpApp({
          controllers: [],
          skills: {
            list: (dir: string) => files.list(dir),
            read: async (path: string) => {
              if (failing) throw new Error('bucket unreachable');
              return files.read(path);
            },
          },
        }));
      });

      afterAll(async () => {
        await app.close();
      });

      // sep-2640-error-standard-codes, sep-2640-error-informative-messages
      it('answers -32602 for an unserved skill file, with the URI in the message', async () => {
        const client = await createEraClient(era, port);
        try {
          const error = await client
            .readResource({ uri: 'skill://flaky/missing.md' })
            .then(
              () => undefined,
              (e: { code: number; message: string }) => e,
            );
          expect(error?.code).toBe(-32602);
          expect(error?.message).toContain('skill://flaky/missing.md');
        } finally {
          await client.close();
        }
      });

      // sep-2640-error-standard-codes
      it('answers -32603 when the storage behind a skill file fails', async () => {
        const client = await createEraClient(era, port);
        failing = true;
        try {
          await expect(
            client.readResource({ uri: 'skill://flaky/SKILL.md' }),
          ).rejects.toMatchObject({ code: -32603 });
        } finally {
          failing = false;
          await client.close();
        }
      });
    });
  },
);

describe('E2E: Skills over MCP — cache hints', () => {
  let app: INestApplication;
  let port: number;

  beforeAll(async () => {
    ({ app, port } = await bootstrapMcpApp({
      controllers: [],
      skills: {
        sources: [SKILLS_DIR],
        cacheHint: { ttlMs: 60_000, cacheScope: 'public' },
      },
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('puts the hint on 2026-07-28 skill results, files included', async () => {
    const client = await createEraClient('modern', port);
    try {
      const listing = await new SkillsClient(client).list();
      expect(listing).toMatchObject({ ttlMs: 60_000, cacheScope: 'public' });

      const file = await client.readResource({
        uri: 'skill://git-workflow/SKILL.md',
      });
      expect(file).toMatchObject({ ttlMs: 60_000, cacheScope: 'public' });
    } finally {
      await client.close();
    }
  });

  it('keeps the 2026-07-28 fields off 2025-era responses', async () => {
    const client = await createEraClient('legacy', port);
    try {
      const file = await client.readResource({
        uri: 'skill://git-workflow/SKILL.md',
      });
      expect(file).not.toHaveProperty('ttlMs');
      expect(file).not.toHaveProperty('cacheScope');
    } finally {
      await client.close();
    }
  });
});

describe('E2E: Skills over MCP — list_changed', () => {
  it('tells a 2025-era session when a reload changes the skill list', async () => {
    const dir = await copyOfSkills();
    const { app, port, strategy } = await bootstrapMcpApp({
      controllers: [],
      skills: dir,
    });
    const client = await createStreamableClient(port);
    try {
      let notified = 0;
      client.setNotificationHandler('notifications/resources/list_changed', () => {
        notified++;
      });
      // Opens the standalone stream the notification travels on.
      await client.listResources();

      await addSkill(dir, 'release-notes', 'Write release notes for a tag.');
      await strategy.reloadSkills();

      const deadline = Date.now() + 3000;
      while (notified === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // Exactly one: the strategy is the only sender, not the SDK catalog too.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(notified).toBe(1);
    } finally {
      await client.close();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.each(ERAS)('E2E: Skills over MCP — a change that fails (%s era)', (era) => {
  const keep = defineSkill({
    name: 'keep',
    description: 'A skill whose removal fails, because another skill is invalid.',
    instructions: '# Keep',
  });
  const valid = '---\nname: other\ndescription: A valid skill.\n---\n\n# Other\n';
  // memorySkillFiles() re-reads the record on every scan, so editing it is
  // editing the storage.
  const record: Record<string, string> = { 'other/SKILL.md': valid };
  const other = memorySkillFiles(record);

  let app: INestApplication;
  let port: number;
  let strategy: McpStrategy;

  beforeAll(async () => {
    ({ app, port, strategy } = await bootstrapMcpApp({
      controllers: [],
      skills: { sources: [keep, other], strict: true },
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  // Each test starts from the same catalog, whatever the one before it did.
  afterEach(async () => {
    record['other/SKILL.md'] = valid;
    await strategy.registerSkills(keep);
    await strategy.reloadSkills();
  });

  const readKeep = async () => {
    const client = await createEraClient(era, port);
    try {
      const result = await client.readResource({ uri: 'skill://keep/SKILL.md' });
      return (result.contents[0] as { text: string }).text;
    } finally {
      await client.close();
    }
  };

  it('keeps serving a skill whose removal failed, and can remove it later', async () => {
    // The name no longer matches the folder: invalid, and an error under strict.
    record['other/SKILL.md'] =
      '---\nname: something-else\ndescription: Broken.\n---\n';
    try {
      await expect(strategy.removeSkills(keep)).rejects.toThrow();

      expect(names(strategy.getSkills() as any)).toEqual(['keep', 'other']);
      expect(await readKeep()).toContain('# Keep');
    } finally {
      record['other/SKILL.md'] = valid;
    }

    // The failed removal put the source back, so removing it again works.
    await strategy.removeSkills(keep);
    expect(names(strategy.getSkills() as any)).toEqual(['other']);
  });

  it('puts a source back at its own place after a failed removal', async () => {
    // Two loose files of the same name: the first source's one is served, so
    // the order of the sources is visible through it.
    const first = memorySkillFiles({ 'NOTES.md': 'first' });
    const last = memorySkillFiles({ 'NOTES.md': 'last' });
    await strategy.registerSkills(first, last);
    try {
      record['other/SKILL.md'] =
        '---\nname: something-else\ndescription: Broken.\n---\n';
      await expect(strategy.removeSkills(first)).rejects.toThrow();
      record['other/SKILL.md'] = valid;
      await strategy.reloadSkills();
      // `first` is back ahead of `last`, not appended after it.
      expect(
        new TextDecoder().decode(await (strategy as any).skills.merged.read('NOTES.md')),
      ).toBe('first');
    } finally {
      record['other/SKILL.md'] = valid;
      await strategy.removeSkills(first, last);
    }
  });

  it('scans the sources as they were when the scan started', async () => {
    const skill = (name: string) =>
      memorySkillFiles({
        [`${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${name}.\n---\n`,
      });
    const a = skill('race-a');
    const c = skill('race-c');
    // `b` holds the second scan of the reload (the SDK's own, after the
    // pre-check) open until released, so a removal lands in the middle of it.
    const bFiles = skill('race-b');
    let scans = 0;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const b = {
      list: async (dir: string) => {
        if (dir === '' && armed && ++scans === 2) {
          entered();
          await gate;
        }
        return bFiles.list(dir);
      },
      read: (path: string) => bFiles.read(path),
    };
    let armed = false;
    await strategy.registerSkills(a, b, c);
    try {
      armed = true;
      const reload = strategy
        .reloadSkills()
        .then(() => names(strategy.getSkills() as any));
      await inside;
      // `a` is already behind the scan; taking it out must not shift `c` past it.
      const removal = strategy.removeSkills(a);
      release();
      expect(await reload).toEqual(['keep', 'other', 'race-a', 'race-b', 'race-c']);
      await removal;
      expect(names(strategy.getSkills() as any)).toEqual([
        'keep',
        'other',
        'race-b',
        'race-c',
      ]);
    } finally {
      armed = false;
      await strategy.removeSkills(a, b, c);
    }
  });

  it('keeps every served skill readable when a reload fails', async () => {
    record['other/SKILL.md'] =
      '---\nname: something-else\ndescription: Broken.\n---\n';
    try {
      await expect(strategy.reloadSkills()).rejects.toThrow();
      expect(names(strategy.getSkills() as any)).toEqual(['keep', 'other']);
      expect(await readKeep()).toContain('# Keep');
    } finally {
      record['other/SKILL.md'] = valid;
    }
  });

  it('accepts a SkillFiles adapter that has more methods than list and read', async () => {
    const files = memorySkillFiles({
      'extra/SKILL.md': '---\nname: extra\ndescription: Extra.\n---\n',
    });
    const adapter = {
      list: (dir: string) => files.list(dir),
      read: (path: string) => files.read(path),
      get: (key: string) => key,
    };
    await strategy.registerSkills(adapter);
    try {
      expect(names(strategy.getSkills() as any)).toContain('extra');
    } finally {
      await strategy.removeSkills(adapter);
    }
  });

  it('rejects a SkillSource passed to registerSkills(), with a hint', async () => {
    const source = {
      list: async () => ({ skills: [] }),
      get: async () => undefined,
      read: async () => undefined,
    };
    await expect(strategy.registerSkills(source as any)).rejects.toThrow(
      /skills: \{ source \}/,
    );
  });
});

describe('Skills over MCP — configuration errors', () => {
  const start = (skills: any, extra: Record<string, unknown> = {}) =>
    bootstrapMcpApp({ controllers: [], skills, ...extra });

  it('fails startup when a skills folder is missing, and says how to ship it', async () => {
    await expect(start(join(__dirname, 'no-such-skills'))).rejects.toThrow(
      /Skills folder not found: .*no-such-skills[\s\S]*compilerOptions\.assets/,
    );
  });

  it('fails startup when two sources hold a skill folder of the same name', async () => {
    const clash = defineSkill({
      name: 'git-workflow',
      description: 'Collides with the folder skill of the same name.',
      instructions: '# Clash',
    });
    await expect(start([SKILLS_DIR, clash])).rejects.toThrow(
      /both contain "git-workflow"/,
    );
  });

  it('fails startup on an invalid skill under strict, and skips it otherwise', async () => {
    const dir = await copyOfSkills();
    try {
      // The name does not match the folder: invalid per the Agent Skills format.
      await mkdir(join(dir, 'broken'));
      await writeFile(
        join(dir, 'broken', 'SKILL.md'),
        '---\nname: something-else\ndescription: Mismatched.\n---\n',
      );

      await expect(start({ sources: [dir], strict: true })).rejects.toThrow();

      const warnings: string[] = [];
      const { app, strategy } = await start({
        sources: [dir],
        onWarning: (warning: { path: string }) => warnings.push(warning.path),
      });
      try {
        expect(names(strategy.getSkills() as any)).toEqual([
          'git-workflow',
          'pdf-processing',
        ]);
        expect(warnings.some((path) => path.includes('broken'))).toBe(true);
      } finally {
        await app.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses skills on a server that opts out of the resources capability', async () => {
    await expect(
      start(SKILLS_DIR, { capabilities: { resources: undefined } }),
    ).rejects.toThrow(/opts out of the `resources` capability/);
  });

  it('refuses a SkillSource passed where a skill source is expected, with a hint', async () => {
    const source = {
      list: async () => ({ skills: [] }),
      get: async () => undefined,
      read: async () => undefined,
    };
    for (const skills of [source, [source], { sources: [source] }]) {
      await expect(start(skills)).rejects.toThrow(/skills: \{ source \}/);
    }
  });

  it('refuses an SDK SkillsExtension or SkillCatalog, with a hint', async () => {
    const catalog = await SkillsExtension.load(
      memorySkillFiles({
        'one/SKILL.md': '---\nname: one\ndescription: One.\n---\n',
      }),
    );
    for (const skills of [catalog, [catalog], { sources: [catalog] }]) {
      expect(
        () =>
          new McpStrategy({
            name: 'extension-passed',
            version: '0.0.1',
            skills: skills as any,
            transports: [new StreamableHttpTransport()],
          }),
      ).toThrow(/builds and attaches the extension itself/);
    }
  });

  it('fails startup, not each request, when the SDK wires attach() differently', async () => {
    // Stands in for an SDK minor release whose attach() no longer registers
    // the skill namespace with registerResource().
    const original = SkillsExtension.prototype.attach;
    SkillsExtension.prototype.attach = function () {};
    try {
      await expect(start(SKILLS_DIR)).rejects.toThrow(
        /wires its Skills extension differently/,
      );
    } finally {
      SkillsExtension.prototype.attach = original;
    }
  });

  it('refuses `sources` together with a custom `source`', () => {
    const source = {
      list: async () => ({ skills: [] }),
      get: async () => undefined,
      read: async () => undefined,
    };
    expect(
      () =>
        new McpStrategy({
          name: 'both',
          version: '0.0.1',
          skills: { sources: [SKILLS_DIR], source },
          transports: [new StreamableHttpTransport()],
        }),
    ).toThrow(/not both/);
  });
});

describe('defineSkill()', () => {
  const base = {
    name: 'refunds',
    description: 'Process a refund.',
    instructions: '# Refunds',
  };

  it('generates SKILL.md with frontmatter and the instructions as the body', () => {
    const skill = defineSkill({
      ...base,
      frontmatter: { license: 'MIT', metadata: { version: '1.0.0' } },
    });
    expect(skill.name).toBe('refunds');
    expect(skill.files['SKILL.md']).toBe(
      '---\n' +
        'name: "refunds"\n' +
        'description: "Process a refund."\n' +
        'license: "MIT"\n' +
        'metadata:\n' +
        '  version: "1.0.0"\n' +
        '---\n\n' +
        '# Refunds\n',
    );
  });

  it('rejects a name that is not a valid skill name', () => {
    for (const name of ['Refunds', 'refunds_v2', '-refunds', 'a--b', '', 'x'.repeat(65)]) {
      expect(() => defineSkill({ ...base, name })).toThrow(TypeError);
    }
  });

  it('requires a description, the text a model decides on', () => {
    expect(() => defineSkill({ ...base, description: '  ' })).toThrow(
      /description/,
    );
    expect(() =>
      defineSkill({ ...base, description: 'x'.repeat(1025) }),
    ).toThrow(/1024/);
  });

  it('rejects file paths that leave the skill folder or replace SKILL.md', () => {
    for (const path of ['../secret', '/etc/passwd', 'a//b', 'a\\b', 'SKILL.md']) {
      expect(() => defineSkill({ ...base, files: { [path]: 'x' } })).toThrow(
        TypeError,
      );
    }
  });

  it('keeps name and description out of the extra frontmatter', () => {
    expect(() =>
      defineSkill({ ...base, frontmatter: { name: 'other' } }),
    ).toThrow(/as an option/);
  });
});
