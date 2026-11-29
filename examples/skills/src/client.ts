/**
 * What a host that supports the Skills extension does with this server:
 * list the skills, then load one — every file checked against its digest.
 *
 *   npm run client                    # 2026-07-28
 *   npm run client -- --era legacy    # 2025-era client
 *
 * Env: MCP_URL (default http://localhost:3000/mcp).
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

const args = process.argv.slice(2);
const era = args.includes('--era') ? args[args.indexOf('--era') + 1] : 'modern';
const url = process.env.MCP_URL ?? 'http://localhost:3000/mcp';

async function main() {
  const client = new Client(
    { name: 'skills-example-client', version: '1.0.0' },
    {
      capabilities: {},
      versionNegotiation:
        era === 'modern' ? { mode: { pin: '2026-07-28' } } : { mode: 'legacy' },
    },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));

  const skills = new SkillsClient(client);
  console.log(`extension supported: ${skills.supported}\n`);

  // 1. Discovery: names and descriptions only — this is all a model sees
  //    until it decides a skill is relevant.
  const listing = await skills.list();
  for (const skill of listing.skills) {
    const files = Array.isArray(skill.resources) ? skill.resources.length : 'dynamic';
    console.log(`- ${skill.frontmatter.name} (${files} file(s))`);
    console.log(`  ${skill.frontmatter.description}`);
  }

  // 2. Loading: SKILL.md first, supporting files only when the instructions
  //    point at them. `read()` verifies size and digest against the entry.
  const orderSupport = listing.skills.find(
    (skill) => skill.frontmatter.name === 'order-support',
  );
  const manifest = await skills.read(orderSupport);
  console.log(`\n--- ${manifest.uri} (verified: ${manifest.verified}) ---`);
  console.log(manifest.body.trim());

  const policy = await skills.read(orderSupport, 'references/refund-policy.md');
  console.log(`\n--- ${policy.uri} (verified: ${policy.verified}) ---`);
  console.log(policy.text.trim());

  const { resources } = await skills.readDirectory('skill://order-support');
  console.log(
    `\nskill://order-support contains: ${resources.map((r) => r.name).join(', ')}`,
  );

  await client.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
