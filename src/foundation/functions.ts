/**
 * General-purpose function combinators (such as single-execution guards).
 */

/**
 * Returns a wrapper around `fn` that executes it at most once per wrapper instance,
 * ignoring all subsequent calls.
 */
export function once(fn: () => void): () => void {
  let executed = false;

  return (): void => {
    if (executed) {
      return;
    }
    executed = true;
    fn();
  };
}
