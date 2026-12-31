import type { Database } from './db.js';
import { DiscoveryOperationError, type DiscoveryOperationsClient } from './discoveryOperationsClient.js';

const DISCOVERY_START_HOUR = 5;
const AFFILIATE_HOURS = [1, 9, 17];
const RETRY_MS = 5 * 60_000;
const RETRY_WINDOW_MS = 2 * 60 * 60_000;
const DISCOVERY_TIME_ZONE = 'America/Mexico_City';

const mexicoCityDateTimeFormatter = new Intl.DateTimeFormat('en-US', {
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
  minute: '2-digit',
  month: '2-digit',
  second: '2-digit',
  timeZone: DISCOVERY_TIME_ZONE,
  year: 'numeric'
});

type LocalDate = {
  day: number;
  month: number;
  year: number;
};

export type DailyItemDiscoveryScheduleManager = {
  disarm(): void;
  start(): void;
  shutdown(): Promise<void>;
};

export function nextMexicoCityDiscoveryAt(now: Date, affiliate = false): Date {
  const localDate = mexicoCityLocalDate(now);
  const hours = affiliate ? AFFILIATE_HOURS : [DISCOVERY_START_HOUR];
  for (const hour of hours) {
    const start = mexicoCityDateAtHour(localDate, hour);
    if (start >= now) return start;
  }
  return mexicoCityDateAtHour(addLocalDays(localDate, 1), hours[0]);
}

async function scheduledStoreIds(database: Database, affiliate: boolean): Promise<number[]> {
  // Explicit store IDs bypass discovery_active in the runner. Resolve the
  // enabled set at launch, including on retries, and never send an empty set.
  const { rows } = await database.query(
    `select id from stores
     where discovery_active = true
       and (lower(trim(coalesce(platform, ''))) = 'ml_affiliate') = $1::boolean
     order by id`,
    [affiliate]
  );
  return rows.map(row => {
    const id = Number((row as { id: unknown }).id);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid scheduled discovery store ID');
    return id;
  });
}

export function createDailyItemDiscoveryScheduleManager(options: {
  database: Database;
  now?: () => Date;
  operationsClient: Pick<DiscoveryOperationsClient, 'startItemDiscoveryRun'>;
}): DailyItemDiscoveryScheduleManager {
  const now = options.now ?? (() => new Date());
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const activeLaunches = new Set<Promise<void>>();
  let stopped = false;
  let shutdownPromise: Promise<void> | null = null;

  function disarm(): void {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }

  function at(instant: Date, callback: () => void): void {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!stopped) callback();
    }, Math.max(0, instant.getTime() - now().getTime()));
    timers.add(timer);
  }

  function launch(affiliate: boolean, scheduledAt: Date): void {
    const prefix = affiliate ? '[ml-affiliate-sync]' : '[item-discovery-schedule]';
    const launchPromise = scheduledStoreIds(options.database, affiliate)
      .then(async store_ids => {
        if (stopped || !store_ids.length) return;
        const run = await options.operationsClient.startItemDiscoveryRun({ store_ids });
        console.info(prefix + ' automatic run started', run.id);
      })
      .catch((error: unknown) => {
        if (error instanceof DiscoveryOperationError && error.status === 409) {
          const retry = new Date(now().getTime() + RETRY_MS);
          if (affiliate && !stopped && retry.getTime() <= scheduledAt.getTime() + RETRY_WINDOW_MS) {
            console.warn(prefix + ' discovery busy, retry scheduled', retry.toISOString());
            at(retry, () => launch(affiliate, scheduledAt));
            return;
          }
          console.warn(prefix + ' automatic run skipped', error);
          return;
        }
        console.error(prefix + ' automatic launch failed', error);
      })
      .finally(() => activeLaunches.delete(launchPromise));
    activeLaunches.add(launchPromise);
  }

  function schedule(affiliate: boolean, from: Date): void {
    const scheduledAt = nextMexicoCityDiscoveryAt(from, affiliate);
    const prefix = affiliate ? '[ml-affiliate-sync]' : '[item-discovery-schedule]';
    console.info(prefix + ' next run scheduled', scheduledAt.toISOString());
    at(scheduledAt, () => {
      schedule(affiliate, new Date(Math.max(now().getTime(), scheduledAt.getTime() + 1)));
      launch(affiliate, scheduledAt);
    });
  }

  return {
    disarm,
    start(): void {
      if (stopped || timers.size) return;
      const start = now();
      schedule(false, start);
      schedule(true, start);
    },
    shutdown(): Promise<void> {
      disarm();
      shutdownPromise ??= Promise.all(activeLaunches).then(() => {
        console.info('[item-discovery-schedule] stopped');
      });
      return shutdownPromise;
    }
  };
}

function mexicoCityLocalDate(instant: Date): LocalDate {
  const parts = dateTimeParts(instant);
  return { day: parts.day, month: parts.month, year: parts.year };
}

function mexicoCityDateAtHour(localDate: LocalDate, hour: number): Date {
  const utcGuess = Date.UTC(localDate.year, localDate.month - 1, localDate.day, hour);
  let offset = mexicoCityOffsetMilliseconds(new Date(utcGuess));
  let candidate = utcGuess - offset;
  const candidateOffset = mexicoCityOffsetMilliseconds(new Date(candidate));
  if (candidateOffset !== offset) {
    offset = candidateOffset;
    candidate = utcGuess - offset;
  }
  return new Date(candidate);
}

function mexicoCityOffsetMilliseconds(instant: Date): number {
  const parts = dateTimeParts(instant);
  const localAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return localAsUtc - instant.getTime();
}

function dateTimeParts(instant: Date): LocalDate & { hour: number; minute: number; second: number } {
  const values = Object.fromEntries(
    mexicoCityDateTimeFormatter
      .formatToParts(instant)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)])
  );
  return {
    day: values.day,
    hour: values.hour,
    minute: values.minute,
    month: values.month,
    second: values.second,
    year: values.year
  };
}

function addLocalDays(localDate: LocalDate, days: number): LocalDate {
  const date = new Date(Date.UTC(localDate.year, localDate.month - 1, localDate.day + days));
  return {
    day: date.getUTCDate(),
    month: date.getUTCMonth() + 1,
    year: date.getUTCFullYear()
  };
}
