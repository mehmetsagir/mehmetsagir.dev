/**
 * Comets for the Nightpass app: the brightest ones of the next two months and
 * the famous ones the app tells a story about.
 *
 * NASA/JPL's comet database says which ones are bright. Its orbits can be
 * years old and the planets have pulled at the comets since, so today's orbit
 * of each chosen comet comes from JPL Horizons. The app calculates the
 * position from it.
 */

const DATABASE = 'https://ssd-api.jpl.nasa.gov/sbdb_query.api';
const HORIZONS = 'https://ssd.jpl.nasa.gov/api/horizons.api';

/** The app has a photo or a text of its own for these. */
const FAMOUS = [
  '1P',
  '2P',
  '3I',
  '10P',
  '29P',
  '67P',
  '78P',
  '161P',
  'C/1995 O1',
  'C/2020 F3',
  'C/2023 A3',
  'C/2024 G3',
  'C/2025 A6'
];
const BRIGHTEST = 14;
/** Fainter ones are only seen by observatories. */
const FAINTEST = 17;
/** Comets break up. One that nobody has seen for this many days is left out. */
const UNSEEN_DAYS = 240;

const DAY = 86_400_000;

type Path = {
  /** Eccentricity, perihelion distance (AU). */
  e: number;
  q: number;
  /** Inclination, node, argument of perihelion (degrees, ecliptic J2000). */
  i: number;
  node: number;
  peri: number;
  /** Time of perihelion (Julian date). */
  tp: number;
  /** Total magnitude: h + 5 log(distance) + k log(distance from the Sun). */
  h: number;
  k: number;
};

export type CometOrbit = Path & { id: string; name: string; epoch: number };

const julianDate = (time: number) => time / DAY + 2_440_587.5;
const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** The x for which the rising function `f` is 0. */
function root(f: (x: number) => number, low: number, high: number) {
  for (let step = 0; step < 70; step++) {
    const middle = (low + high) / 2;
    if (f(middle) < 0) low = middle;
    else high = middle;
  }
  return low;
}

/** Position seen from the Sun (AU, ecliptic J2000). */
function position({ e, q, i, node, peri, tp }: Path, jd: number) {
  const gauss = 0.01720209895;
  const t = jd - tp;
  let nu: number;
  let r: number;
  if (Math.abs(e - 1) < 1e-4) {
    const w = (3 * gauss * t) / (2 * q * Math.sqrt(2 * q));
    const y = Math.cbrt(w + Math.sqrt(w * w + 1));
    const s = y - 1 / y;
    nu = 2 * Math.atan(s);
    r = q * (1 + s * s);
  } else if (e < 1) {
    const a = q / (1 - e);
    const turns = (gauss * t) / a ** 1.5 / (2 * Math.PI);
    const m = (turns - Math.round(turns)) * 2 * Math.PI;
    const x = root(x => x - e * Math.sin(x) - m, -Math.PI, Math.PI);
    nu =
      2 *
      Math.atan2(
        Math.sqrt(1 + e) * Math.sin(x / 2),
        Math.sqrt(1 - e) * Math.cos(x / 2)
      );
    r = a * (1 - e * Math.cos(x));
  } else {
    const a = q / (e - 1);
    const m = (gauss * t) / a ** 1.5;
    const x = root(x => e * Math.sinh(x) - x - m, -30, 30);
    nu = 2 * Math.atan(Math.sqrt((e + 1) / (e - 1)) * Math.tanh(x / 2));
    r = a * (e * Math.cosh(x) - 1);
  }
  const u = nu + radians(peri);
  const n = radians(node);
  const tilt = Math.cos(radians(i));
  return [
    r * (Math.cos(n) * Math.cos(u) - Math.sin(n) * Math.sin(u) * tilt),
    r * (Math.sin(n) * Math.cos(u) + Math.cos(n) * Math.sin(u) * tilt),
    r * Math.sin(u) * Math.sin(radians(i))
  ];
}

/** Position of the Earth seen from the Sun, to about 0.01 degrees. */
function earth(jd: number) {
  const days = jd - 2_451_545;
  const g = radians(357.528 + 0.9856003 * days);
  const longitude = radians(
    280.46 + 0.9856474 * days + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)
  );
  const distance = 1.00014 - 0.01671 * Math.cos(g);
  return [-distance * Math.cos(longitude), -distance * Math.sin(longitude), 0];
}

function magnitude(path: Path, jd: number) {
  const comet = position(path, jd);
  const home = earth(jd);
  const distance = Math.hypot(
    ...comet.map((value, axis) => value - home[axis])
  );
  return (
    path.h +
    5 * Math.log10(distance) +
    path.k * Math.log10(Math.hypot(...comet))
  );
}

/** "24P/Schaumasse" is 24P, "C/2025 A6 (Lemmon)" is C/2025 A6. */
const idOf = (fullName: string) =>
  /^\d+[PDI]/.exec(fullName)?.[0] ?? fullName.split(' (')[0];

/** One of the pieces of a comet that broke, such as "2026 X2-B" or "128P-A". */
const isPiece = (designation: string) => /-[A-Z]+\d*$/.test(designation);

async function answer(url: string, query: Record<string, string>) {
  const response = await fetch(`${url}?${new URLSearchParams(query)}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'orbit-copy/1.0' },
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`JPL answer ${response.status}`);
  return response.json();
}

/** The comets that get brightest within the next two months. */
async function brightest(now: number): Promise<string[]> {
  const list: { fields: string[]; data: (string | null)[][] } = await answer(
    DATABASE,
    {
      fields: 'pdes,full_name,last_obs,e,q,i,om,w,tp,M1,K1',
      'sb-kind': 'c',
      'sb-cdata': '{"AND":["M1|DF"]}'
    }
  );
  if (!Array.isArray(list.data) || list.data.length < 500)
    throw new Error('comet database: too few');
  const today = julianDate(now);
  return list.data
    .flatMap(row => {
      const [designation, fullName, lastSeen] = row.map(value => value ?? '');
      const isSeen = now - Date.parse(lastSeen) < UNSEEN_DAYS * DAY;
      if (isPiece(designation) || !isSeen) return [];
      const numbers = row.slice(3).map(value => parseFloat(value ?? ''));
      if (!numbers.every(Number.isFinite)) return [];
      const [e, q, i, node, peri, tp, h, k] = numbers;
      const path = { e, q, i, node, peri, tp, h, k };
      const peak = Math.min(
        ...[0, 10, 20, 30, 40, 50, 60].map(day => magnitude(path, today + day))
      );
      return peak < FAINTEST ? [{ id: idOf(fullName.trim()), peak }] : [];
    })
    .sort((a, b) => a.peak - b.peak)
    .slice(0, BRIGHTEST)
    .map(comet => comet.id);
}

/** Today's orbit. */
async function orbit(id: string, epoch: number): Promise<CometOrbit> {
  const { result } = await answer(HORIZONS, {
    format: 'json',
    COMMAND: `'DES=${id};CAP;NOFRAG'`,
    OBJ_DATA: "'YES'",
    MAKE_EPHEM: "'YES'",
    EPHEM_TYPE: "'ELEMENTS'",
    CENTER: "'500@10'",
    REF_PLANE: "'ECLIPTIC'",
    OUT_UNITS: "'AU-D'",
    CSV_FORMAT: "'YES'",
    TP_TYPE: "'ABSOLUTE'",
    TLIST: `'${epoch}'`
  });
  const text = String(result);
  const name = /Target body name: (.*?)\s{2,}/.exec(text)?.[1];
  const line = /\$\$SOE\s+(.*)/.exec(text)?.[1].split(',');
  const constant = (label: string) =>
    parseFloat(new RegExp(`${label}=\\s*(-?[\\d.]+)`).exec(text)?.[1] ?? '');
  // After the two dates: EC, QR, IN, OM, W, Tp.
  const [e, q, i, node, peri, tp] = (line ?? []).slice(2, 8).map(parseFloat);
  const path = {
    e,
    q,
    i,
    node,
    peri,
    tp,
    h: constant('M1'),
    k: constant('k1')
  };
  if (!name || !Object.values(path).every(Number.isFinite))
    throw new Error(`no orbit for ${id}`);
  return { id, name, epoch, ...path };
}

/** `before`: the last list; a comet that JPL has no answer for keeps its orbit
 *  from there. */
export async function cometOrbits(before: CometOrbit[]) {
  const now = Date.now();
  // Midnight, so that the file stays the same when it is made twice a day.
  const epoch = Math.floor(julianDate(now) - 0.5) + 0.5;
  const ids = Array.from(new Set([...(await brightest(now)), ...FAMOUS]));
  const orbits: CometOrbit[] = [];
  let failures = 0;
  // JPL asks for one request at a time.
  for (const id of ids) {
    try {
      orbits.push(await orbit(id, epoch));
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures === 3) throw error;
      const old = before.find(comet => comet.id === id);
      if (old) orbits.push(old);
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return orbits;
}
