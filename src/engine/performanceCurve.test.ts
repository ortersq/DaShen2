import test from 'node:test';
import assert from 'node:assert/strict';
import { A_ADDR, B_ADDR, C_ADDR, E_ADDR } from './copyLogic';
import {
  alignLeaderCurves,
  buildRawNavSeries,
  computeLeader1yStats,
  simulateCopyPortfolioCurve,
} from './performanceCurve';

const DAY_MS = 24 * 3600 * 1000;

test('buildRawNavSeries uses Modified Dietz TWR to strip large withdrawals and deposits', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const avHistory: [number, string][] = [
    [t0, '500000'],
    [t0 + 10 * DAY_MS, '50'], // huge $449,950 withdrawal + -$50k trading loss
    [t0 + 20 * DAY_MS, '450050'], // huge $450k deposit back, 0 pnl
    [t0 + 30 * DAY_MS, '495055'], // +10% real profit
  ];
  const pnlHistory: [number, string][] = [
    [t0, '1000000'],
    [t0 + 10 * DAY_MS, '950000'], // -50k pnl
    [t0 + 20 * DAY_MS, '950000'], // 0 pnl
    [t0 + 30 * DAY_MS, '995005'], // +45005 pnl (+10% on ~450050)
  ];

  const series = buildRawNavSeries(avHistory, pnlHistory);
  assert.equal(series.length, 4);
  assert.equal(series[0].nav, 1.0);
  // Step 1: dpnl=-50000, flow=-449950, dietzBase=500000 - 224975 = 275025, r = -50000/275025 ≈ -0.1818
  assert.ok(series[1].nav > 0.75 && series[1].nav < 0.85);
  // Step 2: prev.av=50 (<100) so r=0, nav stays stable despite 9000x av jump!
  assert.equal(series[2].nav, series[1].nav);
  // Step 3: +10%
  assert.ok(Math.abs(series[3].nav / series[2].nav - 1.1) < 1e-4);
});

test('alignLeaderCurves interpolates TWR NAV so deposits do not inflate portfolio backtest', () => {
  const startMs = Date.UTC(2026, 0, 1);
  const endMs = startMs + 30 * DAY_MS;

  const leaderA = computeLeader1yStats({
    address: A_ADDR,
    name: 'A',
    avHistory: [
      [startMs, '500000'],
      [startMs + 10 * DAY_MS, '50'],
      [startMs + 20 * DAY_MS, '450000'],
      [endMs, '495000'],
    ],
    pnlHistory: [
      [startMs, '100000'],
      [startMs + 10 * DAY_MS, '100000'], // pure withdrawal, 0 pnl
      [startMs + 20 * DAY_MS, '100000'], // pure deposit, 0 pnl
      [endMs, '145000'], // +10% gain
    ],
    startMs,
    endMs,
  });

  const makeFlatOrGain = (addr: string, name: string, mult: number) =>
    computeLeader1yStats({
      address: addr,
      name,
      avHistory: [
        [startMs, '100000'],
        [endMs, String(100000 * mult)],
      ],
      pnlHistory: [
        [startMs, '0'],
        [endMs, String(100000 * (mult - 1))],
      ],
      startMs,
      endMs,
    });

  const stats = [
    leaderA,
    makeFlatOrGain(B_ADDR, 'B', 1.2),
    makeFlatOrGain(C_ADDR, 'C', 1.2),
    makeFlatOrGain(E_ADDR, 'E', 1.5),
  ];

  const timeline = alignLeaderCurves(stats, startMs, endMs);
  assert.ok(timeline.length >= 2);
  // Leader A final TWR return must be ~+10%, NOT inflated by 9000x av bounce
  const lastRow = timeline[timeline.length - 1];
  assert.ok(Math.abs(lastRow.returnPctByLeader[A_ADDR] - 10) < 0.5);

  const sim = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 2000,
    mode: 'fleet_4core',
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  // Weighted return: 0.30*10% + 0.25*20% + 0.25*20% + 0.20*50% = 3 + 5 + 5 + 10 = ~23%
  assert.ok(sim.finalEquityUsd > 2400 && sim.finalEquityUsd < 2600);
});

test('simulateCopyPortfolioCurve supports auto_hysteresis tier upgrades and milestone dates', () => {
  const startMs = Date.UTC(2026, 0, 1);
  const midMs = startMs + 15 * DAY_MS;
  const endMs = startMs + 30 * DAY_MS;

  const timeline = [
    {
      t: startMs,
      date: '2026-01-01',
      navByLeader: { [A_ADDR]: 1.0, [B_ADDR]: 1.0, [C_ADDR]: 1.0, [E_ADDR]: 1.0 },
      returnPctByLeader: { [A_ADDR]: 0, [B_ADDR]: 0, [C_ADDR]: 0, [E_ADDR]: 0 },
    },
    {
      t: midMs,
      date: '2026-01-16',
      navByLeader: { [A_ADDR]: 1.5, [B_ADDR]: 1.2, [C_ADDR]: 1.1, [E_ADDR]: 1.0 },
      returnPctByLeader: { [A_ADDR]: 50, [B_ADDR]: 20, [C_ADDR]: 10, [E_ADDR]: 0 },
    },
    {
      t: endMs,
      date: '2026-01-31',
      navByLeader: { [A_ADDR]: 1.5, [B_ADDR]: 3.0, [C_ADDR]: 3.0, [E_ADDR]: 4.0 },
      returnPctByLeader: { [A_ADDR]: 50, [B_ADDR]: 200, [C_ADDR]: 200, [E_ADDR]: 300 },
    },
  ];

  // Start with $400 -> Tier 1 (100% A). After +50% on A -> $600 -> Tier 2 (33/34/33, no E).
  const sim = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 400,
    mode: 'auto_hysteresis',
    rebalanceMode: 'independent_buckets',
    applyFeeDrag: false,
  });

  assert.equal(sim.points[0].tier, 1);
  assert.equal(sim.points[0].weights[A_ADDR], 1.0);
  assert.equal(sim.points[1].portfolioEquityUsd, 600);
  // Step 2 uses Tier 2 resolved from prevEquity=$600 (>= 500, < 1200)
  assert.equal(sim.points[2].tier, 2);
  assert.equal(sim.points[2].weights[E_ADDR], 0);
  assert.equal(sim.reached2200Date, null); // final equity is ~1400
  assert.equal(sim.reached3000Date, null);

  // Start with $2,000 -> crosses $2,200, $3,000, $4,000
  const sim2000 = simulateCopyPortfolioCurve(timeline, {
    initialCapitalUsd: 2000,
    mode: 'fleet_4core',
    rebalanceMode: 'dynamic_rebalance',
    applyFeeDrag: false,
  });
  assert.equal(sim2000.reached2200Date, '2026-01-16');
  assert.equal(sim2000.reached3000Date, '2026-01-31');
  assert.equal(sim2000.reached4000Date, '2026-01-31');
});
