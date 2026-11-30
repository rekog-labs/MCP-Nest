import { stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import {
  memorySkillFiles,
  type SkillFileEntry,
  type SkillFiles,
} from '@modelcontextprotocol/server/ext/skills';
import { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
import { DefinedSkill, isDefinedSkill } from './define-skill';

/**
 * One place skills come from:
 *
 * - a **path** to a folder of skill folders (`skills/refunds/SKILL.md`, …), or to
 *   a single skill folder (one that has a `SKILL.md` directly inside);
 * - a skill written in code with `defineSkill()`;
 * - a `SkillFiles` storage adapter from the SDK (two methods, `list` and
 *   `read`), for skills kept somewhere else: object storage, a database, a git
 *   checkout.
 */
export type McpSkillInput = string | DefinedSkill | SkillFiles;

export function isSkillFiles(value: unknown): value is SkillFiles {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isDefinedSkill(value) &&
    typeof (value as SkillFiles).list === 'function' &&
    typeof (value as SkillFiles).read === 'function'
  );
}

/**
 * An SDK `SkillsExtension` or `SkillCatalog`: an extension that MCP-Nest builds
 * and attaches itself, so never something to pass in. Neither a skill source
 * nor `McpSkillsOptions` has an `attach()`.
 */
export function isSkillsExtension(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { attach?: unknown }).attach === 'function'
  );
}

export const SKILLS_EXTENSION_PASSED =
  'An SDK SkillsExtension or SkillCatalog cannot be passed to McpStrategy: it ' +
  'builds and attaches the extension itself. Pass what it is built from ' +
  'instead: folders, defineSkill() results or SkillFiles adapters as ' +
  '`skills` (or `registerSkills()`), or a custom SkillSource as ' +
  '`skills: { source }`.';

/** A source as one scan sees it: storage, optionally mounted under a folder name. */
interface ResolvedSource {
  files: SkillFiles;
  /** Set when the storage *is* one skill; it then appears as this top-level folder. */
  mountAt?: string;
}

interface Route {
  files: SkillFiles;
  mounted: boolean;
  kind: SkillFileEntry['kind'];
  label: string;
}

/**
 * Presents several skill sources as the single folder of skill folders that
 * one SDK `SkillCatalog` reads.
 *
 * The SDK allows one skills extension per server, so serving a folder *and* a
 * `defineSkill()` *and* a custom adapter means merging them below the catalog,
 * here, rather than attaching three extensions. Sources are merged by their
 * top-level entries: each skill folder belongs to exactly one source, and two
 * sources that both hold a folder of the same name are an error rather than a
 * silent override.
 *
 * The set of sources can change at runtime (`add`/`remove`); the change takes
 * effect on the catalog's next scan, which starts with `list('')`.
 */
export class MergedSkillFiles implements SkillFiles {
  private readonly inputs: McpSkillInput[] = [];
  /** The routing table of the latest scan, which may still be in progress. */
  private routes?: Map<string, Route>;
  /**
   * The routing table of the scan the served catalog was built from. Reads fall
   * back to it while a newer scan is pending, and {@link rollback} restores it
   * when that scan fails, so the served catalog stays readable either way.
   */
  private committed?: Map<string, Route>;

  get size(): number {
    return this.inputs.length;
  }

  has(input: McpSkillInput): boolean {
    return this.inputs.includes(input);
  }

  add(input: McpSkillInput): void {
    if (isSkillsExtension(input)) throw new TypeError(SKILLS_EXTENSION_PASSED);
    if (typeof input !== 'string' && !isDefinedSkill(input) && !isSkillFiles(input)) {
      throw new TypeError(
        'A skill source is a folder path, a defineSkill() result, or a ' +
          'SkillFiles adapter ({ list, read }).',
      );
    }
    if (!this.inputs.includes(input)) this.inputs.push(input);
  }

  /** Takes `input` out; returns the position it had, or -1 if it was not in. */
  remove(input: McpSkillInput): number {
    const index = this.inputs.indexOf(input);
    if (index !== -1) this.inputs.splice(index, 1);
    return index;
  }

  /** Puts a removed `input` back at the position {@link remove} returned. */
  restore(input: McpSkillInput, index: number): void {
    if (this.inputs.includes(input)) return;
    this.inputs.splice(Math.min(index, this.inputs.length), 0, input);
  }

  async list(dir: string): Promise<SkillFileEntry[]> {
    if (dir === '') {
      const routes = await this.scan();
      return Array.from(routes, ([name, route]) => ({ name, kind: route.kind }));
    }
    const { route, inner } = await this.route(dir);
    return route.files.list(inner);
  }

  async read(path: string): Promise<Uint8Array> {
    const { route, inner } = await this.route(path);
    return route.files.read(inner);
  }

  private async route(path: string): Promise<{ route: Route; inner: string }> {
    const routes = this.routes ?? (await this.scan());
    const slash = path.indexOf('/');
    const top = slash === -1 ? path : path.slice(0, slash);
    const route = routes.get(top) ?? this.committed?.get(top);
    if (!route) throw new Error(`no such skill file or folder: ${path}`);
    if (!route.mounted) return { route, inner: path };
    return { route, inner: slash === -1 ? '' : path.slice(slash + 1) };
  }

  /**
   * Resolves every source without building anything. The manager calls it
   * before each catalog build so that a missing folder or a name collision is
   * thrown as itself, rather than wrapped in the SDK's "cannot be listed".
   */
  async verify(): Promise<void> {
    await this.scan();
  }

  /** The catalog built from the latest scan is now the one served. */
  commit(): void {
    this.committed = this.routes;
  }

  /** The latest scan's catalog was not built: route as the served one does. */
  rollback(): void {
    this.routes = this.committed;
  }

  /** Re-resolves every source and swaps the routing table in one step. */
  private async scan(): Promise<Map<string, Route>> {
    const routes = new Map<string, Route>();
    const claim = (name: string, route: Route) => {
      const existing = routes.get(name);
      if (!existing) {
        routes.set(name, route);
        return;
      }
      // Loose files next to the skill folders (a README, a .gitkeep) are not
      // skills; the same one in two sources is not a conflict.
      if (existing.kind !== 'directory' && route.kind !== 'directory') return;
      throw new Error(
        `Two skill sources both contain "${name}": ${existing.label} and ` +
          `${route.label}. Skill folder names must be unique across sources.`,
      );
    };

    // A copy: add() and remove() do not wait for a scan in progress, and an
    // array changed under this loop would skip or repeat a source.
    for (const input of [...this.inputs]) {
      const label = describe(input);
      const source = await resolveSource(input);
      if (source.mountAt !== undefined) {
        claim(source.mountAt, {
          files: source.files,
          mounted: true,
          kind: 'directory',
          label,
        });
        continue;
      }
      const entries: unknown = await source.files.list('');
      if (!Array.isArray(entries)) {
        throw new TypeError(
          `${label}: list('') returned ${describeValue(entries)}, not an ` +
            'array of file entries. If this object is a SkillSource (get, ' +
            'list and read answer for whole skills), pass it as ' +
            '`skills: { source }`.',
        );
      }
      for (const entry of entries as SkillFileEntry[]) {
        claim(entry.name, {
          files: source.files,
          mounted: false,
          kind: entry.kind,
          label,
        });
      }
    }

    this.routes = routes;
    return routes;
  }
}

function describe(input: McpSkillInput): string {
  if (typeof input === 'string') return `folder ${resolve(input)}`;
  if (isDefinedSkill(input)) return `defineSkill('${input.name}')`;
  return 'a SkillFiles adapter';
}

function describeValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return String(value);
  const keys = Object.keys(value);
  return keys.length ? `an object with ${keys.join(', ')}` : 'an empty object';
}

async function resolveSource(input: McpSkillInput): Promise<ResolvedSource> {
  if (isDefinedSkill(input)) {
    return {
      files: memorySkillFiles({ ...input.files }),
      mountAt: input.name,
    };
  }
  if (typeof input !== 'string') return { files: input };

  const root = resolve(input);
  const info = await stat(root).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new Error(
      `Skills folder not found: ${root}. Pass an absolute path such as ` +
        "join(__dirname, 'skills'). If the folder is part of your app, make " +
        'sure the build copies it next to the compiled code: `nest build` ' +
        'only emits TypeScript output unless nest-cli.json lists the folder ' +
        'under compilerOptions.assets, e.g. ' +
        '{ "include": "skills/**/*", "watchAssets": true }.',
    );
  }

  const files = nodeSkillFiles(root);
  // A folder with SKILL.md directly inside is one skill, not a folder of
  // skills. Its name is its folder name, as the Agent Skills format requires.
  const entries = await files.list('');
  const isSingleSkill = entries.some(
    (entry) => entry.name === 'SKILL.md' && entry.kind === 'file',
  );
  return isSingleSkill ? { files, mountAt: basename(root) } : { files };
}
