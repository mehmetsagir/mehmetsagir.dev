import { createHash } from 'crypto';
import { mkdir, readFile, rename, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';

import { type CometOrbit, cometOrbits } from './nightpass-comets';

/**
 * Copy of the public CelesTrak orbit files for the Nightpass app.
 *
 * CelesTrak does not answer every network. This server asks it a few times a
 * day and the app reads the copy from here. Requests from the app never cause
 * a request to CelesTrak. The comets come from NASA/JPL in the same way.
 */

const SOURCE = process.env.NIGHTPASS_ORBIT_SOURCE ?? 'https://celestrak.org';
const FOLDER =
  process.env.NIGHTPASS_ORBIT_FOLDER ?? join(tmpdir(), 'nightpass-orbits');

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** How long a file may be overdue. Then it is not handed out any more and the
 *  app asks CelesTrak itself. */
const GRACE = 12 * HOUR;
/** Comets move slowly: their orbits hold for weeks. */
const COMET_GRACE = 21 * 24 * HOUR;

const group = (name: string) =>
  `/NORAD/elements/gp.php?GROUP=${name}&FORMAT=json`;

/** The app's file names. `recent` comes before the file that is cut by it. */
const FEEDS: Record<string, { path?: string; every: number }> = {
  stations: { path: group('stations'), every: 2 * HOUR },
  visual: { path: group('visual'), every: 2 * HOUR },
  recent: { path: group('last-30-days'), every: 2 * HOUR },
  'starlink-supplemental': {
    path: '/NORAD/elements/supplemental/sup-gp.php?FILE=starlink&FORMAT=json',
    every: 6 * HOUR
  },
  starlink: { path: group('starlink'), every: 12 * HOUR },
  navigation: { path: group('gnss'), every: 12 * HOUR },
  weather: { path: group('weather'), every: 12 * HOUR },
  'earth-observation': { path: group('resource'), every: 12 * HOUR },
  science: { path: group('science'), every: 12 * HOUR },
  oneweb: { path: group('oneweb'), every: 12 * HOUR },
  geostationary: { path: group('geo'), every: 12 * HOUR },
  comets: { every: 24 * HOUR }
};

/** What the app's orbit calculation reads; the rest is left out. */
const FIELDS = [
  'OBJECT_NAME',
  'OBJECT_ID',
  'EPOCH',
  'MEAN_MOTION',
  'ECCENTRICITY',
  'INCLINATION',
  'RA_OF_ASC_NODE',
  'ARG_OF_PERICENTER',
  'MEAN_ANOMALY',
  'EPHEMERIS_TYPE',
  'CLASSIFICATION_TYPE',
  'NORAD_CAT_ID',
  'ELEMENT_SET_NO',
  'REV_AT_EPOCH',
  'BSTAR'
];

type OrbitRecord = Record<string, string | number>;

interface Copy {
  packed: Buffer;
  etag: string;
  count: number;
  fetchedAt: number;
}

interface Mirror {
  copies: Record<string, Copy | undefined>;
  nextTry: Record<string, number | undefined>;
  problems: Record<string, string | undefined>;
  isRunning: boolean;
  isStarted: boolean;
}

// The timer and the routes are bundled apart; this is what they share.
const shared = globalThis as typeof globalThis & { nightpassOrbits?: Mirror };
const mirror: Mirror = (shared.nightpassOrbits ??= {
  copies: {},
  nextTry: {},
  problems: {},
  isRunning: false,
  isStarted: false
});

const launchOf = (record: OrbitRecord) => String(record.OBJECT_ID).slice(0, 8);

const unpacked = (copy: Copy) =>
  JSON.parse(gunzipSync(copy.packed).toString('utf8'));

/** Checks an answer and brings it into the app's shape. */
function slimmed(name: string, body: unknown): OrbitRecord[] {
  if (!Array.isArray(body)) throw new Error('not a list');
  let records = (body as OrbitRecord[])
    .filter(record => record?.MEAN_MOTION && record.EPOCH)
    .map(
      record =>
        Object.fromEntries(
          FIELDS.filter(field => field in record).map(field => [
            field,
            record[field]
          ])
        ) as OrbitRecord
    );
  if (name === 'starlink-supplemental') {
    // Only trains that are still together: launched in the last 30 days.
    const recent = mirror.copies.recent;
    if (!recent) throw new Error('needs the recent launches first');
    const launches = new Set((unpacked(recent) as OrbitRecord[]).map(launchOf));
    records = records.filter(record => launches.has(launchOf(record)));
    return records;
  }
  if (records.length === 0) throw new Error('empty');
  const before = mirror.copies[name]?.count ?? 0;
  if (records.length < before / 2)
    throw new Error(`only ${records.length} instead of ${before}`);
  return records;
}

const copyOf = (
  records: OrbitRecord[] | CometOrbit[],
  fetchedAt: number
): Copy => {
  const text = JSON.stringify(records);
  return {
    packed: gzipSync(text),
    etag: `"${createHash('sha256').update(text).digest('hex').slice(0, 24)}"`,
    count: records.length,
    fetchedAt
  };
};

async function store(name: string, records: OrbitRecord[] | CometOrbit[]) {
  const copy = copyOf(records, Date.now());
  mirror.copies[name] = copy;
  mirror.nextTry[name] = copy.fetchedAt + FEEDS[name].every;
  mirror.problems[name] = undefined;
  await keep(name, copy).catch(() => undefined);
}

async function refresh(name: string) {
  const { path, every } = FEEDS[name];
  try {
    if (!path) {
      const before = mirror.copies[name];
      await store(name, await cometOrbits(before ? unpacked(before) : []));
      return;
    }
    const response = await fetch(SOURCE + path, {
      headers: { Accept: 'application/json', 'User-Agent': 'orbit-copy/1.0' },
      cache: 'no-store',
      signal: AbortSignal.timeout(90_000)
    });
    if (!response.ok) {
      // A refusal (403: nothing new, 429: too often) is not asked again early.
      mirror.nextTry[name] = Date.now() + every;
      mirror.problems[name] = `answer ${response.status}`;
      return;
    }
    await store(name, slimmed(name, await response.json()));
  } catch (error) {
    mirror.nextTry[name] = Date.now() + 30 * MINUTE;
    mirror.problems[name] = error instanceof Error ? error.message : 'unknown';
  }
}

/** On disk, so that a restart does not have to fetch everything again. */
async function keep(name: string, copy: Copy) {
  await mkdir(FOLDER, { recursive: true });
  const file = join(FOLDER, `${name}.json`);
  const { packed, ...rest } = copy;
  await writeFile(
    `${file}.new`,
    JSON.stringify({ ...rest, packed: packed.toString('base64') })
  );
  await rename(`${file}.new`, file);
}

async function restore() {
  for (const name of Object.keys(FEEDS)) {
    try {
      const saved = JSON.parse(
        await readFile(join(FOLDER, `${name}.json`), 'utf8')
      );
      mirror.copies[name] = {
        ...saved,
        packed: Buffer.from(saved.packed, 'base64')
      };
      mirror.nextTry[name] = saved.fetchedAt + FEEDS[name].every;
    } catch {
      // Nothing saved yet.
    }
  }
}

async function refreshDue() {
  if (mirror.isRunning) return;
  mirror.isRunning = true;
  try {
    for (const name of Object.keys(FEEDS)) {
      if ((mirror.nextTry[name] ?? 0) > Date.now()) continue;
      await refresh(name);
      await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  } finally {
    mirror.isRunning = false;
  }
}

/** Called once when the server starts. */
export async function startOrbitMirror() {
  if (mirror.isStarted) return;
  mirror.isStarted = true;
  await restore();
  setInterval(refreshDue, 5 * MINUTE).unref();
  await refreshDue();
}

const isFresh = (name: string, copy: Copy) =>
  Date.now() - copy.fetchedAt <
  FEEDS[name].every + (FEEDS[name].path ? GRACE : COMET_GRACE);

export function orbitFile(name: string): Copy | undefined {
  const copy = Object.hasOwn(FEEDS, name) ? mirror.copies[name] : undefined;
  return copy && isFresh(name, copy) ? copy : undefined;
}

export function orbitStatus() {
  return Object.keys(FEEDS).map(name => {
    const copy = mirror.copies[name];
    return {
      file: name,
      satellites: copy?.count ?? 0,
      fetchedAt: copy ? new Date(copy.fetchedAt).toISOString() : null,
      isServed: copy ? isFresh(name, copy) : false,
      problem: mirror.problems[name] ?? null
    };
  });
}
