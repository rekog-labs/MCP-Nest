export { defineSkill } from './define-skill';
export type { DefinedSkill, DefineSkillOptions } from './define-skill';
export type { McpSkillInput } from './merged-skill-files';
export type { McpSkillsOption, McpSkillsOptions } from './mcp-skills';

// The SDK types a skills setup touches, re-exported so an app does not need a
// second import path for them. Types only: nothing here loads the SDK's
// `ext/skills` entry point at runtime (see `./sdk-skills`).
export type {
  Skill,
  SkillCatalogChanges,
  SkillFileEntry,
  SkillFiles,
  SkillReadResult,
  SkillSource,
  SkillWarning,
} from '@modelcontextprotocol/server/ext/skills';
