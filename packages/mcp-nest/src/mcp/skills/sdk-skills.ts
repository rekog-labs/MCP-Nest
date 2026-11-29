/**
 * The SDK's Skills extension (SEP-2640), behind one module of its own.
 *
 * Nothing imports this file statically. `./load-sdk-skills` `require`s it the
 * first time a strategy actually has skills to serve, because the
 * `ext/skills` entry points only exist from `@modelcontextprotocol/server`
 * 2.4.0 on, while the package's peer range starts earlier: a top-level import
 * would stop every app on an older SDK from loading `@rekog/mcp-nest` at all,
 * skills or not.
 *
 * The imports below are ordinary static ones on purpose, so they resolve the
 * same build of the SDK (CommonJS or ESM) as every other import in the package.
 */
export {
  SkillsExtension,
  memorySkillFiles,
} from '@modelcontextprotocol/server/ext/skills';
export { nodeSkillFiles } from '@modelcontextprotocol/server/ext/skills/node';
