// Figures for comparing simulated races.

const mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;

// What cash earns in one 12-hour split: 4.28% a year, the rf in the venue's window snapshot on 22 December.
const CASH = 0.0428 / 365 / 2;

// The race score: annualised MPPM with gamma 10 over the split returns, each measured against cash.
export const mppm = (returns) => (365 / -9) * Math.log(mean(returns.map((r) => ((1 + r) / (1 + CASH)) ** -9)));

// The same prices upside down, so that a long-only test does not just measure a falling market.
export function mirror(candles) {
  return Object.fromEntries(
    Object.entries(candles).map(([symbol, bars]) => {
      const scale = bars[0].o ** 2;
      return [symbol, bars.map(({ t, o, h, l, c, v }) => ({ t, o: scale / o, h: scale / l, l: scale / h, c: scale / c, v }))];
    }),
  );
}

// runs: [{ equity, splits, fills, holding, openOrders, entries, problems }]
export function describe(runs) {
  const results = runs.map((run) => run.equity / 100_000 - 1).sort((a, b) => a - b);
  const at = (share) => results[Math.floor(share * (results.length - 1))];
  const share = (test) => runs.filter(test).length / runs.length;
  return {
    races: runs.length,
    mean: mean(results),
    median: at(0.5),
    worst5: at(0.05),
    worstSplit: Math.min(...runs.flatMap((run) => run.splits)),
    above: (limit) => results.filter((r) => r > limit).length / results.length,
    traded: share((run) => run.entries > 0),
    scored: share((run) => mppm(run.splits) > 0),
    broken: runs.filter((run) => run.fills < 10 || run.holding || run.openOrders || run.problems).length,
  };
}
