import type { Logger } from '@nestjs/common';

/**
 * Runs work that Nest's exception filters do not cover, and logs a thrown value
 * that is no `Error`: further on, the strategy cannot tell it from the payload
 * of a filter, which it does not log. An `Error` is logged there.
 */
export async function logNonError(
  logger: Logger | undefined,
  work: () => unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Error) && !signal?.aborted) logger?.error(error);
    throw error;
  }
}
