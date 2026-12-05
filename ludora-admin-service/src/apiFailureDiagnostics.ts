import { fileURLToPath } from 'node:url';
import { basename } from 'node:path';

import pg from 'pg';

const moduleDirectory = new URL('.', import.meta.url);
const sourcePrefixes = [moduleDirectory.href, fileURLToPath(moduleDirectory).replaceAll('\\', '/')];
const diagnosticFile = basename(fileURLToPath(import.meta.url));
const knownDatabaseCodes = new Set(['57014', '55P03', '25P03', '53300', '57P03']);
const transportCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);
type DatabaseStep = 'pool_query' | 'connect' | 'session_query';
const databaseSteps = new WeakMap<Error, DatabaseStep>();

export async function observeDatabaseOperation<T>(step: DatabaseStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error) databaseSteps.set(error, step);
    throw error;
  }
}

function sourceLocation(error: Error): string | undefined {
  const stack = typeof error.stack === 'string' ? error.stack : '';
  const messageLines = typeof error.message === 'string' ? error.message.split('\n').length : 1;
  const frames = stack.split('\n').slice(messageLines);
  for (const rawFrame of frames) {
    if (!rawFrame.startsWith('    at ')) continue;
    const frame = rawFrame.replaceAll('\\', '/');
    for (const prefix of sourcePrefixes) {
      const index = frame.indexOf(prefix);
      if (index < 0) continue;
      const relative = frame.slice(index + prefix.length);
      const location = /^(?:[\w-]+\/)*[\w.-]+\.[cm]?[jt]s:\d{1,7}:\d{1,7}(?=\)?$)/.exec(relative)?.[0];
      if (location && location.length <= 128 && !location.startsWith(diagnosticFile + ':')) return location;
    }
  }
}

function errorType(error: Error): string {
  if (error instanceof SyntaxError) return 'SyntaxError';
  if (error instanceof TypeError) return 'TypeError';
  if (error instanceof RangeError) return 'RangeError';
  if (error instanceof ReferenceError) return 'ReferenceError';
  return 'Error';
}

export function apiFailureDiagnostics(error: unknown, databaseUnavailable = false) {
  if (!(error instanceof Error)) return { errorSource: 'application', errorType: 'UnknownError' };
  const code = (error as Error & { code?: unknown }).code;
  const causeCode = (error.cause as { code?: unknown } | undefined)?.code;
  const transportCode = [code, causeCode].find(value => typeof value === 'string' && transportCodes.has(value));
  const postgresError = error instanceof pg.DatabaseError;
  const databaseStep = databaseSteps.get(error);
  const databaseError = postgresError || databaseUnavailable || databaseStep !== undefined;
  const sqlState = typeof code === 'string' && (
    (postgresError && /^[A-Z0-9]{5}$/.test(code)) || (databaseUnavailable && knownDatabaseCodes.has(code))
  ) ? code : undefined;

  return {
    errorSource: databaseError ? 'database' : 'application',
    errorType: databaseError ? 'DatabaseError' : errorType(error),
    sqlState,
    databaseStep,
    databaseCode: databaseUnavailable && code === 'LUDORA_DB_BUSY' ? 'LUDORA_DB_BUSY' : undefined,
    transportCode,
    sourceLocation: sourceLocation(error)
  };
}
