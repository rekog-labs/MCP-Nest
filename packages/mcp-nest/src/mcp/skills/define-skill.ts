const DEFINED_SKILL = Symbol.for('@rekog/mcp-nest:defined-skill');

/** Agent Skills naming rule: lowercase letters, digits and single hyphens. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;
const PLAIN_YAML_KEY = /^[A-Za-z_][\w-]*$/;

export interface DefineSkillOptions {
  /**
   * The skill's name, and its folder name: the skill is served at
   * `skill://<name>/SKILL.md`. Lowercase letters, digits and single hyphens,
   * at most 64 characters.
   */
  name: string;
  /**
   * What the skill does and when to use it. This is the only text a model sees
   * before it decides to load the skill, so say both. At most 1024 characters.
   */
  description: string;
  /** The markdown body of `SKILL.md`: the instructions themselves. */
  instructions: string;
  /**
   * Further `SKILL.md` frontmatter fields from the Agent Skills specification,
   * e.g. `license`, `compatibility`, `metadata`. `name` and `description` come
   * from the options above.
   */
  frontmatter?: Record<string, unknown>;
  /**
   * The skill's other files, keyed by path under the skill's folder:
   * `references/GUIDE.md`, `scripts/extract.py`. A string is served as text,
   * bytes as a base64 blob.
   */
  files?: Record<string, string | Uint8Array>;
}

/**
 * A skill written in code — what {@link defineSkill} returns. Pass it wherever a
 * skills folder is accepted: `McpServerOptions.skills`, `strategy.registerSkills()`.
 */
export interface DefinedSkill {
  readonly name: string;
  /** Every file of the skill, the generated `SKILL.md` included. */
  readonly files: Readonly<Record<string, string | Uint8Array>>;
}

/**
 * Defines a skill in code instead of in a folder.
 *
 * It builds the same thing a folder holds — a `SKILL.md` with frontmatter, plus
 * any other files — so it is served, listed and verified exactly like a skill
 * loaded from disk. Meant for trying skills out, for tests, and for the short
 * skill that does not deserve a folder; a skill with long instructions or many
 * files is easier to write, review and lint as real files.
 *
 * @example
 * ```ts
 * new McpStrategy({
 *   name: 'billing',
 *   version: '1.0.0',
 *   skills: defineSkill({
 *     name: 'refunds',
 *     description: 'Process a customer refund. Use when a user asks for money back.',
 *     instructions: '# Refunds\n\n1. Look the order up with `get-order`.\n…',
 *   }),
 *   transports: [new StreamableHttpTransport()],
 * });
 * ```
 */
export function defineSkill(options: DefineSkillOptions): DefinedSkill {
  const { name, description, instructions } = options;

  if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
    throw new TypeError(
      `defineSkill: invalid skill name ${JSON.stringify(name)}. Use lowercase ` +
        'letters, digits and single hyphens (e.g. "pdf-processing").',
    );
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new TypeError(
      `defineSkill('${name}'): the name is longer than ${MAX_NAME_LENGTH} characters.`,
    );
  }
  if (typeof description !== 'string' || description.trim() === '') {
    throw new TypeError(
      `defineSkill('${name}'): \`description\` is required. It is what a model ` +
        'reads to decide whether to load the skill.',
    );
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new TypeError(
      `defineSkill('${name}'): \`description\` is longer than ${MAX_DESCRIPTION_LENGTH} characters.`,
    );
  }
  if (typeof instructions !== 'string') {
    throw new TypeError(
      `defineSkill('${name}'): \`instructions\` (the SKILL.md body) is required.`,
    );
  }

  const extra = options.frontmatter ?? {};
  for (const reserved of ['name', 'description']) {
    if (reserved in extra) {
      throw new TypeError(
        `defineSkill('${name}'): set \`${reserved}\` as an option, not in \`frontmatter\`.`,
      );
    }
  }

  const files: Record<string, string | Uint8Array> = {
    'SKILL.md':
      `---\n${toYaml({ name, description, ...extra }, 0)}---\n\n` +
      `${instructions.trim()}\n`,
  };
  for (const [path, content] of Object.entries(options.files ?? {})) {
    assertFilePath(name, path);
    files[path] = content;
  }

  return Object.freeze({
    [DEFINED_SKILL]: true,
    name,
    files: Object.freeze(files),
  }) as DefinedSkill;
}

export function isDefinedSkill(value: unknown): value is DefinedSkill {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[DEFINED_SKILL] === true
  );
}

function assertFilePath(skill: string, path: string): void {
  const segments = path.split('/');
  if (
    path.includes('\\') ||
    segments.some((s) => s === '' || s === '.' || s === '..')
  ) {
    throw new TypeError(
      `defineSkill('${skill}'): file path ${JSON.stringify(path)} must be ` +
        'relative to the skill folder and use "/" (e.g. "references/GUIDE.md").',
    );
  }
  if (path === 'SKILL.md') {
    throw new TypeError(
      `defineSkill('${skill}'): SKILL.md is generated from \`name\`, ` +
        '`description` and `instructions`; do not pass it in `files`.',
    );
  }
}

/**
 * A deliberately small YAML writer: block maps and sequences, with every string
 * written as a JSON string. JSON strings are valid YAML double-quoted scalars,
 * so no value — a colon, a `#`, a leading `-`, a newline — can change the
 * document's structure.
 */
function toYaml(value: Record<string, unknown>, depth: number): string {
  const pad = '  '.repeat(depth);
  let out = '';
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) continue;
    const label = PLAIN_YAML_KEY.test(key) ? key : JSON.stringify(key);
    if (Array.isArray(item)) {
      if (item.length === 0) {
        out += `${pad}${label}: []\n`;
        continue;
      }
      out += `${pad}${label}:\n`;
      for (const element of item) {
        out += `${pad}  - ${scalar(element)}\n`;
      }
    } else if (typeof item === 'object' && item !== null) {
      const nested = toYaml(item as Record<string, unknown>, depth + 1);
      out += nested === '' ? `${pad}${label}: {}\n` : `${pad}${label}:\n${nested}`;
    } else {
      out += `${pad}${label}: ${scalar(item)}\n`;
    }
  }
  return out;
}

function scalar(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  // Nested collections inside a sequence: JSON is valid YAML flow syntax.
  return JSON.stringify(value);
}
