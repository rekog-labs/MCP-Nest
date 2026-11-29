type SdkSkills = typeof import('./sdk-skills');

let cached: SdkSkills | undefined;

/**
 * Loads the SDK's Skills extension on first use — see `./sdk-skills` for why
 * it is not a top-level import.
 */
export function loadSdkSkills(): SdkSkills {
  if (cached) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require('./sdk-skills') as SdkSkills;
  } catch (error) {
    throw new Error(
      'Serving skills needs @modelcontextprotocol/server 2.4.0 or newer ' +
        '(the release that added the Skills extension). Upgrade it, or remove ' +
        `the \`skills\` option. Cause: ${
          error instanceof Error ? error.message : String(error)
        }`,
    );
  }
  return cached;
}
