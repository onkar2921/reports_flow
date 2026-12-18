/**
 * Secrets live in SSM Parameter Store as SecureStrings, never in code, images or Lambda settings.
 * At startup, each process reads the parameters it was given the names of, and puts the values
 * into process.env for the rest of the code.
 *
 *   JWT_SECRET_PARAM          -> JWT_SECRET         (API only)
 *   ANTHROPIC_API_KEY_PARAM   -> ANTHROPIC_API_KEY  (API and insights Lambda only)
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const PAIRS = [
  ['JWT_SECRET_PARAM', 'JWT_SECRET'],
  ['ANTHROPIC_API_KEY_PARAM', 'ANTHROPIC_API_KEY'],
] as const;

export async function loadSecretsFromSsm(ssm = new SSMClient({})): Promise<void> {
  for (const [paramVar, valueVar] of PAIRS) {
    const name = process.env[paramVar];
    if (!name || process.env[valueVar]) continue;
    const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    if (out.Parameter?.Value) process.env[valueVar] = out.Parameter.Value;
  }
}
