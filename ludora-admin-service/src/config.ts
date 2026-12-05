import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';

import type { AdminAuthOptions, AdminSameSite } from './auth/adminAuth.js';

dotenv.config({ quiet: true });

type DiscoveryRunnerMode = 'local' | 'http';

const DEFAULT_CODEX_API_BASE_URL = 'http://127.0.0.1:3001/v1';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export type Config = {
  adminAuth: AdminAuthOptions;
  bggApiBaseUrl: string;
  bggApiToken?: string;
  host: string;
  coverFlatteningWorkDir: string;
  codexApiBaseUrl: string;
  codexAiModel: string;
  localCoverWorkflow: {
    gimpPath: string;
    publicBaseUrl: string;
    s3Bucket: string;
    s3Prefix: string;
    s3Region: string;
    workDir: string;
  };
  internalApiToken?: string;
  port: number;
  databaseUrl?: string;
  backgroundDatabaseUrl?: string;
  corsOrigin: string[];
  trustProxyRequestId: boolean;
  continuousItemUpdateWorker: {
    concurrency: number;
    enabled: boolean;
    itemTimeoutSeconds: number;
    leaseSeconds: number;
    perStoreSchedule: boolean;
    pollSeconds: number;
  };
  dailyItemDiscoverySchedule: {
    enabled: boolean;
  };
  webBotAuth: {
    contactEmail: string;
    identityOrigin: string;
    privateJwkPath?: string;
  };
  discoveryRunner: {
    browserFetchTimeoutSeconds: number;
    apiUrl: string;
    envFile: string;
    mode: DiscoveryRunnerMode;
    packageDir: string;
    pythonExecutable: string;
  };
};

const DEFAULT_CORS_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];

export function loadConfig(): Config {
  const port = readPort();

  return {
    adminAuth: readAdminAuthConfig(),
    trustProxyRequestId: readBooleanEnv('LUDORA_TRUST_PROXY_REQUEST_ID', false),
    bggApiBaseUrl: process.env.BGG_API_BASE_URL ?? 'https://boardgamegeek.com/xmlapi2',
    bggApiToken: process.env.BGG_API_TOKEN,
    host: readEnvWithDefault('HOST', '127.0.0.1'),
    coverFlatteningWorkDir: readEnvWithDefault(
      'LUDORA_COVER_FLATTENING_WORK_DIR',
      path.join(os.tmpdir(), 'ludora-cover-flattening')
    ),
    codexApiBaseUrl: readCodexApiBaseUrl(),
    codexAiModel: readOptionalEnv('CODEX_AI_MODEL')
      ?? readOptionalEnv('OPENAI_TRANSLATION_MODEL')
      ?? 'gpt-6.1-terra',
    localCoverWorkflow: readLocalCoverWorkflowConfig(),
    internalApiToken: readOptionalEnv('LUDORA_INTERNAL_API_TOKEN'),
    port,
    databaseUrl: process.env.LUDORA_DATABASE_URL,
    backgroundDatabaseUrl: readOptionalEnv('LUDORA_BACKGROUND_DATABASE_URL'),
    corsOrigin: readCorsOrigins(),
    continuousItemUpdateWorker: readContinuousItemUpdateWorkerConfig(),
    dailyItemDiscoverySchedule: {
      enabled: readBooleanEnv(
        'LUDORA_DAILY_ITEM_DISCOVERY_ENABLED',
        process.env.NODE_ENV === 'production'
      )
    },
    webBotAuth: readWebBotAuthConfig(),
    discoveryRunner: readDiscoveryRunnerConfig()
  };
}

function readContinuousItemUpdateWorkerConfig(): Config['continuousItemUpdateWorker'] {
  const concurrencyKey = 'LUDORA_CONTINUOUS_ITEM_UPDATE_CONCURRENCY';
  const concurrency = Number(readOptionalEnv(concurrencyKey) ?? '3');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) {
    throw new Error(`${concurrencyKey} must be an integer from 1 to 3`);
  }
  const leaseSeconds = readPositiveNumberEnv('LUDORA_CONTINUOUS_ITEM_UPDATE_LEASE_SECONDS', 300);
  const itemTimeoutSeconds = readPositiveNumberEnv(
    'LUDORA_CONTINUOUS_ITEM_UPDATE_ITEM_TIMEOUT_SECONDS',
    120
  );
  if (itemTimeoutSeconds >= leaseSeconds) {
    throw new Error(
      'LUDORA_CONTINUOUS_ITEM_UPDATE_ITEM_TIMEOUT_SECONDS must be shorter than LUDORA_CONTINUOUS_ITEM_UPDATE_LEASE_SECONDS'
    );
  }
  return {
    concurrency,
    enabled: readBooleanEnv(
      'LUDORA_CONTINUOUS_ITEM_UPDATE_ENABLED',
      process.env.NODE_ENV === 'production'
    ),
    itemTimeoutSeconds,
    leaseSeconds,
    perStoreSchedule: readBooleanEnv('LUDORA_CONTINUOUS_ITEM_UPDATE_PER_STORE', false),
    pollSeconds: readPositiveNumberEnv('LUDORA_CONTINUOUS_ITEM_UPDATE_POLL_SECONDS', 1)
  };
}

function readBooleanEnv(key: string, defaultValue: boolean): boolean {
  const rawValue = readOptionalEnv(key);
  if (!rawValue) {
    return defaultValue;
  }
  if (rawValue.toLowerCase() === 'true') {
    return true;
  }
  if (rawValue.toLowerCase() === 'false') {
    return false;
  }
  throw new Error(`${key} must be true or false`);
}

function readPositiveNumberEnv(key: string, defaultValue: number): number {
  const rawValue = readOptionalEnv(key);
  if (!rawValue) {
    return defaultValue;
  }
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive number`);
  }
  return value;
}

function readOptionalEnv(key: string): string | undefined {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
}

function readCodexApiBaseUrl(): string {
  const value = readOptionalEnv('CODEX_API_BASE_URL')
    ?? readOptionalEnv('OPENAI_BASE_URL')
    ?? DEFAULT_CODEX_API_BASE_URL;
  const parsed = new URL(value);
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error('CODEX_API_BASE_URL must target loopback CodexAPI');
  }
  return value.replace(/\/$/, '');
}

function readAdminAuthConfig(): AdminAuthOptions {
  return {
    cookieName: readEnvWithDefault('ADMIN_SESSION_COOKIE_NAME', 'ludora_admin_session'),
    cookieSameSite: readAdminCookieSameSite(),
    cookieSecure: readAdminCookieSecure(),
    password: readRequiredEnv('ADMIN_PASSWORD'),
    sessionSecret: readRequiredEnv('ADMIN_SESSION_SECRET'),
    sessionTtlHours: readAdminSessionTtlHours(),
    username: readRequiredEnv('ADMIN_USERNAME')
  };
}

function readRequiredEnv(key: string): string {
  const value = readOptionalEnv(key);
  if (!value) {
    throw new Error(`${key} is required`);
  }
  return value;
}

function readAdminSessionTtlHours(): number {
  const rawValue = readEnvWithDefault('ADMIN_SESSION_TTL_HOURS', '12');
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error('ADMIN_SESSION_TTL_HOURS must be a positive number');
  }
  return value;
}

function readAdminCookieSecure(): boolean {
  const rawValue = readOptionalEnv('ADMIN_SESSION_COOKIE_SECURE');
  if (!rawValue) {
    return process.env.NODE_ENV === 'production';
  }
  const normalizedValue = rawValue.toLowerCase();
  if (normalizedValue === 'true') {
    return true;
  }
  if (normalizedValue === 'false') {
    return false;
  }
  throw new Error('ADMIN_SESSION_COOKIE_SECURE must be true or false');
}

function readAdminCookieSameSite(): AdminSameSite {
  const value = readEnvWithDefault('ADMIN_SESSION_COOKIE_SAMESITE', 'lax').toLowerCase();
  if (value === 'lax' || value === 'none' || value === 'strict') {
    return value;
  }
  throw new Error('ADMIN_SESSION_COOKIE_SAMESITE must be lax, none, or strict');
}

function readLocalCoverWorkflowConfig(): Config['localCoverWorkflow'] {
  return {
    gimpPath: process.env.LUDORA_COVER_GIMP_PATH ?? 'gimp-3.exe',
    publicBaseUrl: process.env.LUDORA_COVER_PUBLIC_BASE_URL ?? 'https://ludora.s3.us-east-2.amazonaws.com',
    s3Bucket: process.env.LUDORA_COVER_S3_BUCKET ?? 'ludora',
    s3Prefix: process.env.LUDORA_COVER_S3_PREFIX ?? 'boardgame',
    s3Region: process.env.LUDORA_COVER_S3_REGION ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? 'us-east-2',
    workDir: process.env.LUDORA_COVER_WORK_DIR ?? 'C:\\Users\\mcp13\\OneDrive\\Documentos\\boardgame'
  };
}

function readWebBotAuthConfig(): Config['webBotAuth'] {
  return {
    contactEmail: readEnvWithDefault('LUDORA_WEB_BOT_AUTH_CONTACT_EMAIL', 'robertorojasmo@gmail.com'),
    identityOrigin: readEnvWithDefault(
      'LUDORA_WEB_BOT_AUTH_IDENTITY_ORIGIN',
      'https://admin.ludora.bobbycrimson.com'
    ),
    privateJwkPath: readOptionalEnv('LUDORA_WEB_BOT_AUTH_PRIVATE_JWK_PATH')
  };
}

function readDiscoveryRunnerConfig(): Config['discoveryRunner'] {
  const browserFetchTimeoutSeconds = readPositiveNumberEnv('LUDORA_DISCOVERY_BROWSER_FETCH_TIMEOUT_SECONDS', 120);
  if (browserFetchTimeoutSeconds * 1000 > 2_147_483_647) {
    throw new Error('LUDORA_DISCOVERY_BROWSER_FETCH_TIMEOUT_SECONDS must not exceed 2147483.647');
  }
  return {
    browserFetchTimeoutSeconds,
    apiUrl: readEnvWithDefault('LUDORA_DISCOVERY_API_URL', 'http://localhost:8001'),
    envFile: readEnvWithDefault('LUDORA_DISCOVERY_ENV_FILE', path.resolve(process.cwd(), '.env')),
    mode: readDiscoveryRunnerMode(),
    packageDir: readEnvWithDefault('LUDORA_DISCOVERY_PACKAGE_DIR', defaultDiscoveryPackageDir()),
    pythonExecutable: readEnvWithDefault('LUDORA_DISCOVERY_PYTHON', 'python')
  };
}

function readEnvWithDefault(key: string, defaultValue: string): string {
  return readOptionalEnv(key) ?? defaultValue;
}

function readDiscoveryRunnerMode(): DiscoveryRunnerMode {
  const rawMode = process.env.LUDORA_DISCOVERY_RUNNER?.trim().toLowerCase();
  if (!rawMode || rawMode === 'local') {
    return 'local';
  }
  if (rawMode === 'http') {
    return 'http';
  }
  throw new Error('LUDORA_DISCOVERY_RUNNER must be local or http');
}

function defaultDiscoveryPackageDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), '..', '..', 'ludora-discovery');
}

function readPort(): number {
  const rawPort = process.env.PORT ?? '4001';
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('PORT must be a positive integer');
  }

  return port;
}

function readCorsOrigins(): string[] {
  const rawOrigins = process.env.CORS_ORIGIN;
  if (!rawOrigins) {
    return DEFAULT_CORS_ORIGINS;
  }

  const origins = rawOrigins
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  return origins.length > 0 ? origins : DEFAULT_CORS_ORIGINS;
}
