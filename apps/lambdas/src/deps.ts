/**
 * Build the adapters once per Lambda container (on the first invocation) and reuse them.
 * Secrets are read from SSM here, so they never appear in the Lambda's environment settings.
 */
import { awsDeps, loadSecretsFromSsm, type Deps, type Logger } from '@reportflow/core';

export function lazyDeps(logger: Logger): () => Promise<Deps> {
  let ready: Promise<Deps> | undefined;
  return () => (ready ??= loadSecretsFromSsm().then(() => awsDeps(logger)));
}
