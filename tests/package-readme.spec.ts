/**
 * npm shows `packages/<pkg>/README.md`, not the root README. Keep the core
 * package's copy identical to the root one (modulo link style) and make sure
 * no published README links to a file or heading that does not exist.
 *
 * The package copy uses absolute GitHub URLs because its relative links would
 * resolve under `packages/mcp-nest/` on GitHub. To refresh it after editing the
 * root README, run from the repo root:
 *
 *   sed -E 's#\]\((docs/|examples/)#](https://github.com/rekog-labs/MCP-Nest/blob/main/\1#g' \
 *     README.md > packages/mcp-nest/README.md
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..');
const BLOB_PREFIX = 'https://github.com/rekog-labs/MCP-Nest/blob/main/';
const RAW_PREFIX = 'https://raw.githubusercontent.com/rekog-labs/MCP-Nest/main/';

const ROOT_README = 'README.md';
const CORE_README = 'packages/mcp-nest/README.md';
const AUTH_README = 'packages/mcp-nest-auth/README.md';

const read = (path: string) => readFileSync(join(REPO_ROOT, path), 'utf8');

/** `](docs/x.md#y)` -> `](https://github.com/.../blob/main/docs/x.md#y)` */
function toAbsoluteLinks(markdown: string): string {
  return markdown.replace(
    /\]\((?!https?:|#|mailto:)([^)\s]+)\)/g,
    (_, target: string) => `](${BLOB_PREFIX}${target})`,
  );
}

/** Inline `[text](target)` links, plus reference definitions `[id]: target`. */
function linkTargets(markdown: string): string[] {
  const inline = [...markdown.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const refs = [...markdown.matchAll(/^\[[^\]]+\]:\s*(\S+)/gm)].map((m) => m[1]);
  const images = [...markdown.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)].map(
    (m) => m[1],
  );
  return [...inline, ...refs, ...images];
}

/** GitHub's heading anchor: lowercase, punctuation dropped, spaces -> `-`. */
function headingAnchors(markdown: string): Set<string> {
  return new Set(
    [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) =>
      m[1]
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '')
        .replace(/\s/g, '-'),
    ),
  );
}

/**
 * Resolve a link to a repo-relative path, or `undefined` when it points
 * outside this repository (badges, npm, external sites).
 */
function repoPath(readme: string, target: string): string | undefined {
  if (target.startsWith(BLOB_PREFIX)) return target.slice(BLOB_PREFIX.length);
  if (target.startsWith(RAW_PREFIX)) return target.slice(RAW_PREFIX.length);
  if (/^(https?:|mailto:|#)/.test(target)) return undefined;
  return join(readme, '..', target);
}

describe('published package READMEs', () => {
  it('packages/mcp-nest/README.md matches the root README', () => {
    expect(read(CORE_README)).toBe(toAbsoluteLinks(read(ROOT_README)));
  });

  it('packages/mcp-nest/README.md uses no relative links', () => {
    const relative = linkTargets(read(CORE_README)).filter(
      (t) => !/^(https?:|mailto:|#)/.test(t),
    );
    expect(relative).toEqual([]);
  });

  it.each([CORE_README, AUTH_README])(
    '%s does not reference the v1 SDK package',
    (readme) => {
      expect(read(readme)).not.toContain('@modelcontextprotocol/sdk');
    },
  );

  it.each([ROOT_README, CORE_README, AUTH_README])(
    'every repo link in %s points at an existing file and heading',
    (readme) => {
      const broken: string[] = [];
      for (const target of linkTargets(read(readme))) {
        const resolved = repoPath(readme, target);
        if (resolved === undefined) continue;
        const [file, anchor] = resolved.split('#');
        if (!existsSync(join(REPO_ROOT, file))) {
          broken.push(`${target} (no such file)`);
        } else if (anchor && !headingAnchors(read(file)).has(anchor)) {
          broken.push(`${target} (no such heading)`);
        }
      }
      expect(broken).toEqual([]);
    },
  );
});
