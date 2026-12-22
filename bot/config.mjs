// Race facts, the two exposure profiles and the launch options.

export const RACE = Object.freeze({
  start: Date.parse('2026-12-22T12:00:00Z'),
  split: Date.parse('2026-12-23T00:00:00Z'),
  end: Date.parse('2026-12-23T12:00:00Z'),
});

export const UNIVERSE = Object.freeze(['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD', 'BNB-USD']);

const shared = {
  entryZ: -1.2, // sigmas from the 4-hour VWAP that count as a pullback
  patientZ: 0, // the same threshold after a long wait
  pauseMinutes: 30,
  entriesPerSplit: 3,
};

export const PROFILES = Object.freeze({
  // One coin at a time, small.
  cautious: Object.freeze({
    ...shared,
    name: 'cautious',
    basket: null,
    perCoin: 0.115,
    totalCap: 0.345,
    rsiEntry: 30,
    stopLoss: 0.008,
    takeProfit: 0.015,
    holdMinutes: 90,
    splitGuard: 0.008,
    bank: 0.0008,
    patienceMinutes: 180,
  }),
  // Three coins together, most of the equity, for up to eight hours.
  leader: Object.freeze({
    ...shared,
    name: 'leader',
    basket: Object.freeze(['ETH-USD', 'SOL-USD', 'XRP-USD']),
    perCoin: 0.88 / 3,
    totalCap: 0.88,
    rsiEntry: null,
    stopLoss: 0.03,
    takeProfit: 0.02,
    holdMinutes: 480,
    splitGuard: 0.03,
    bank: 0.0025,
    patienceMinutes: 120,
  }),
});

// The ranges approved for this race. A profile outside them does not start.
const APPROVED = {
  cautious: {
    perCoin: [0.1, 0.15],
    totalCap: [0.15, 0.35],
    stopLoss: [0.006, 0.01],
    takeProfit: [0.008, 0.015],
    holdMinutes: [30, 90],
    splitGuard: [0.008, 0.01],
  },
  leader: {
    perCoin: [0.1, 0.3],
    totalCap: [0.5, 0.9],
    stopLoss: [0.006, 0.03],
    takeProfit: [0.008, 0.02],
    holdMinutes: [30, 480],
    splitGuard: [0.008, 0.03],
  },
};

export function checkProfile(profile) {
  for (const [field, [low, high]] of Object.entries(APPROVED[profile.name])) {
    const value = profile[field];
    if (!(value >= low && value <= high)) {
      throw new Error(`profile ${profile.name}: ${field} is ${value}, approved range is ${low} to ${high}`);
    }
  }
  const coins = profile.basket?.length ?? 1;
  if (profile.perCoin * coins > profile.totalCap + 1e-9) {
    throw new Error(`profile ${profile.name}: totalCap is under the size of one entry`);
  }
}

// Launch options. Without --live nothing is ever sent, and nothing from the environment is needed.
export function readLaunch(argv, env) {
  let name = null;
  let live = false;
  let minutes = Infinity;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--live') live = true;
    else if (argv[i] === '--profile') name = argv[++i];
    else if (argv[i] === '--minutes') minutes = Number(argv[++i]);
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!(minutes > 0)) throw new Error('--minutes needs a number of minutes');
  if (live && minutes !== Infinity) throw new Error('--minutes is for dry runs, a live run lasts until the race ends');
  if (!name || !Object.hasOwn(PROFILES, name)) {
    throw new Error(`--profile must be one of: ${Object.keys(PROFILES).join(', ')}`);
  }
  const profile = PROFILES[name];
  checkProfile(profile);

  if (live) {
    for (const needed of ['CT_API_KEY', 'RACE_COMMIT8', 'PREDICTED_AGENT_HANDLE']) {
      if (!env[needed]) throw new Error(`a live run needs ${needed} in the environment`);
    }
  }
  const commit8 = env.RACE_COMMIT8 || '00000000';
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 characters of the submitted commit, in lower-case hex');
  }
  return { profile, live, minutes, commit8, apiKey: env.CT_API_KEY || null, handle: env.PREDICTED_AGENT_HANDLE || null };
}
