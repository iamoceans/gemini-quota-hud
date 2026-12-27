import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const parser = require('../src/parser.js');

test('getAccountPrefix and getAccountKey handle default and multi-account paths', () => {
  assert.equal(parser.getAccountPrefix('/app/e9a84339b0462e29'), '');
  assert.equal(parser.getAccountKey('/app/e9a84339b0462e29'), '/u/0');
  assert.equal(parser.getAccountPrefix('/u/2/app/abc'), '/u/2');
  assert.equal(parser.getAccountKey('/u/2/app/abc'), '/u/2');
  assert.equal(parser.getAccountPrefix('/u/1/usage'), '/u/1');
});

test('parseGraphqlUsage parses UsagePageQuery with GXU_FIVE_HOURLY, GXU_WEEKLY, and tier', () => {
  const payload = [
    {
      data: {
        viewer: {
          rpcs: {
            getUsageInfo: {
              subscriptionTier: 'TIER1',
              pools: [
                {
                  poolType: 'GXU_FIVE_HOURLY',
                  percentageUsed: 0.08,
                  gxu: { windowRefreshesAt: '2026-11-28T05:39:12Z' }
                },
                {
                  poolType: 'GXU_WEEKLY',
                  percentageUsed: 0.345,
                  gxu: { windowRefreshesAt: '2026-12-03T12:00:00Z' }
                }
              ]
            }
          }
        }
      }
    }
  ];
  const raw = `)]}'\n${JSON.stringify(payload)}`;
  const result = parser.parseGraphqlUsage(raw);

  assert.equal(result.ok, true);
  assert.equal(result.tier, 'Pro');
  assert.equal(result.buckets.length, 2);

  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 8);
  assert.equal(result.buckets[0].percentRemaining, 92);
  assert.equal(result.buckets[0].resetEpochSec, Math.floor(Date.parse('2026-11-28T05:39:12Z') / 1000));

  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 34.5);
  assert.equal(result.buckets[1].percentRemaining, 65.5);
  assert.equal(result.buckets[1].resetEpochSec, Math.floor(Date.parse('2026-12-03T12:00:00Z') / 1000));
});

test('parseQuotaPayload handles live user qpEbW shape with [null,2] and [] heads', () => {
  const nowSec = 1795806860;
  const liveData = [
    [[[[null, 2], 2, 8, [1795815552, 901416000], 48384, 44304]], ''],
    [[[[], 2, 8, [1795815552, 901416000], 48384, 44304]], '']
  ];
  const buckets = parser.parseQuotaPayload(liveData, nowSec);
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].kind, 'five_hour');
  assert.equal(buckets[0].percentUsed, 8);
  assert.equal(buckets[0].percentRemaining, 92);
  assert.equal(buckets[0].remaining, null);
  assert.equal(buckets[0].limit, null);
  assert.equal(buckets[0].resetEpochSec, 1795815552);
});

test('parseQuotaPayload does not swap 5h and weekly when weekly resetEpochSec is null', () => {
  const nowSec = 1795800000;
  const reset5h = nowSec + 7200;
  const data = [
    [
      [[1, 2], 2, null, null],
      [[1, 2], 1, 12, [reset5h, 0]]
    ]
  ];
  const buckets = parser.parseQuotaPayload(data, nowSec);
  assert.equal(buckets.length, 2);
  assert.equal(buckets[0].kind, 'five_hour');
  assert.equal(buckets[0].percentUsed, 12);
  assert.equal(buckets[0].resetEpochSec, reset5h);
  assert.equal(buckets[1].kind, 'weekly');
  assert.equal(buckets[1].percentUsed, 0);
  assert.equal(buckets[1].percentRemaining, 100);
  assert.equal(buckets[1].resetEpochSec, null);
});

test('parseBatchExecuteQuota merges multiple responses and ignores extra non-compute feature counters', () => {
  const nowSec = 1795800000;
  const reset5h = nowSec + 3 * 3600;
  const resetWeekly = nowSec + 4 * 86400;

  const computePayload = [[[[1, 2], 1, 24.5, [reset5h, 0], 755, 1000], [[1, 2], 2, 62, [resetWeekly, 0]]]];
  const allPayload = [[[[1, 2], 1, 24.5, [reset5h, 0]], [[1, 5], 1, null, [reset5h, 0], 10, 10]]];
  const raw1 = `)]}'\n100\n${JSON.stringify([['wrb.fr', 'qpEbW', JSON.stringify(computePayload), null, null, null, 'generic']])}\n`;
  const raw2 = `)]}'\n100\n${JSON.stringify([['wrb.fr', 'qpEbW', JSON.stringify(allPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([raw1, raw2], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets.length, 2);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentRemaining, 75.5);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentRemaining, 38);
});

test('parseCombinedQuota prefers GraphQL pools and falls back to batchexecute if GraphQL fails', () => {
  const nowSec = 1795800000;
  const reset5h = nowSec + 3600;
  const batchRaw = `)]}'\n${JSON.stringify([['wrb.fr', 'qpEbW', JSON.stringify([[[[null, 2], 2, 15, [reset5h, 0]]]]), null, null, null, 'generic']])}\n`;

  const fallbackResult = parser.parseCombinedQuota({
    graphqlText: '<html>login</html>',
    batchTexts: [batchRaw]
  }, nowSec);
  assert.equal(fallbackResult.ok, true);
  assert.equal(fallbackResult.buckets.length, 1);
  assert.equal(fallbackResult.buckets[0].percentUsed, 15);
  assert.equal(fallbackResult.buckets[0].percentRemaining, 85);
});

test('parseQuotaPayload preserves small percentages like 0.5% instead of inflating to 50%', () => {
  const nowSec = 1795800000;
  const data = [[[[1, 2], 1, 0.5, [nowSec + 7200, 0]]]];
  const buckets = parser.parseQuotaPayload(data, nowSec);
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].percentUsed, 0.5);
  assert.equal(buckets[0].percentRemaining, 99.5);
});

test('parseBatchExecuteQuota handles empty or unsupported Workspace payloads safely', () => {
  const emptyFrame = [['wrb.fr', 'qpEbW', '[]', null, null, null, 'generic']];
  const raw = `)]}'\n${JSON.stringify(emptyFrame)}\n`;
  const result = parser.parseBatchExecuteQuota(raw, 1795800000);
  assert.equal(result.ok, false);
  assert.equal(result.buckets.length, 0);
});

test('formatCountdown and getHealthTone return expected labels and thresholds', () => {
  const now = 1795800000;
  assert.equal(parser.formatCountdown(now + 2 * 3600 + 5 * 60, now), '2h 05m');
  assert.equal(parser.formatCountdown(now + 2 * 86400 + 3 * 3600, now), '2天 3小时');
  assert.equal(parser.formatCountdown(now + 45, now), '45s');
  assert.equal(parser.formatCountdown(now - 10, now), '即将重置');

  assert.equal(parser.getHealthTone(80), 'good');
  assert.equal(parser.getHealthTone(35), 'warn');
  assert.equal(parser.getHealthTone(10), 'danger');
});

test('parseGraphqlUsage treats null percentageUsed as 0% and accepts quoted ratios', () => {
  const build = (pools) => ")]}'\n" + JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools } } } } }]);

  const nullPct = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: null, gxu: { windowRefreshesAt: 1796000000 } }
  ]));
  assert.equal(nullPct.ok, true);
  assert.equal(nullPct.buckets.length, 1);
  assert.equal(nullPct.buckets[0].percentUsed, 0);
  assert.equal(nullPct.buckets[0].percentRemaining, 100);

  const quotedPct = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: '0.08', gxu: { windowRefreshesAt: 1796000000 } }
  ]));
  assert.equal(quotedPct.ok, true);
  assert.equal(quotedPct.buckets.length, 1);
  assert.equal(quotedPct.buckets[0].percentUsed, 8);
  assert.equal(quotedPct.buckets[0].percentRemaining, 92);

  // A pool without the field at all still means "no data", not 0%.
  const missingPct = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', gxu: { windowRefreshesAt: 1796000000 } }
  ]));
  assert.equal(missingPct.ok, false);
  assert.equal(missingPct.buckets.length, 0);
});

test('parseGraphqlUsage rejects junk percentage fields and keeps null-without-window as no data', () => {
  const build = (pools) => ")]}'\n" + JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools } } } } }]);

  // null with no window is treated as missing data, so the batchexecute fallback still has a chance.
  const nullNoWindow = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: null }
  ]));
  assert.equal(nullNoWindow.ok, false);
  assert.equal(nullNoWindow.buckets.length, 0);

  // Junk values must not turn into 0%.
  ['', '   ', 'abc', '0x1', true, false].forEach((junk) => {
    const result = parser.parseGraphqlUsage(build([
      { poolType: 'GXU_FIVE_HOURLY', percentageUsed: junk, gxu: { windowRefreshesAt: 1796000000 } }
    ]));
    assert.equal(result.ok, false, `junk value ${JSON.stringify(junk)} should be dropped`);
  });

  // Quoted whole percentages still work.
  const quotedZero = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: '0', gxu: { windowRefreshesAt: 1796000000 } }
  ]));
  assert.equal(quotedZero.buckets[0].percentUsed, 0);

  const quotedHundred = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: '1', gxu: { windowRefreshesAt: 1796000000 } }
  ]));
  assert.equal(quotedHundred.buckets[0].percentUsed, 100);
  assert.equal(quotedHundred.buckets[0].percentRemaining, 0);
});

test('parseBatchExecuteQuota classifies 3-row jSf9Qc payload with real weekly window instead of null-reset pool', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600 + 20 * 60;
  const resetWeekly = nowSec + 5 * 86400 + 11 * 3600;

  // Simulates live jSf9Qc: [tierId=2 (Pro), [5h pool, weekly pool, extra/overage pool with null reset & 0% used]]
  const jsfPayload = [
    2,
    [
      [1, 0.05, 1, [[reset5h, 0]]],
      [2, 0.016, 2, [[resetWeekly, 0]]],
      [3, 0, 3, null]
    ],
    false
  ];
  const qpPayload = [[[[null, 2], 2, 5, [reset5h, 0], 48384, 44304]], ''];
  const rawQp = `)]}'\n${JSON.stringify([['wrb.fr', 'qpEbW', JSON.stringify(qpPayload), null, null, null, 'generic']])}\n`;
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawQp, rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'Pro');
  assert.equal(result.buckets.length, 2);

  const fiveHour = result.buckets.find((b) => b.kind === 'five_hour');
  const weekly = result.buckets.find((b) => b.kind === 'weekly');

  assert.ok(fiveHour);
  assert.equal(fiveHour.percentUsed, 5);
  assert.equal(fiveHour.percentRemaining, 95);
  assert.equal(fiveHour.resetEpochSec, reset5h);

  assert.ok(weekly);
  assert.equal(weekly.percentUsed, 1.6);
  assert.equal(weekly.percentRemaining, 98.4);
  assert.equal(weekly.resetEpochSec, resetWeekly);
});

test('parseBatchExecuteQuota handles Day-7 weekly window (<24h left) with a 3rd null-reset pool', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 2 * 3600;
  const resetWeekly = nowSec + 10 * 3600;

  const jsfPayload = [
    2,
    [
      [1, 0.1, 1, [[reset5h, 0]]],
      [2, 0.6, 2, [[resetWeekly, 0]]],
      [3, 0, 3, null]
    ],
    false
  ];
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets.length, 2);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 10);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 60);
  assert.equal(result.buckets[1].resetEpochSec, resetWeekly);
});

test('parseBatchExecuteQuota does not let 5h-idle null row steal weekly from timed weekly row', () => {
  const nowSec = 1797780000;
  const resetWeekly = nowSec + 5 * 86400;

  const jsfPayload = [
    2,
    [
      [1, 0, 1, null],
      [2, 0.3, 2, [[resetWeekly, 0]]]
    ],
    false
  ];
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 0);
  assert.equal(result.buckets[0].resetEpochSec, null);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 30);
  assert.equal(result.buckets[1].resetEpochSec, resetWeekly);
});

test('parseQuotaPayload does not let a 3rd null-reset compute row overwrite timed weekly row', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600;
  const resetWeekly = nowSec + 5 * 86400;
  const data = [
    [
      [[1, 2], 1, 5, [reset5h, 0]],
      [[1, 2], 2, 1.6, [resetWeekly, 0]],
      [[1, 2], 3, null, null]
    ]
  ];
  const buckets = parser.parseQuotaPayload(data, nowSec);
  const weeklyBuckets = buckets.filter((b) => b.kind === 'weekly');
  assert.equal(weeklyBuckets.length, 1);
  assert.equal(weeklyBuckets[0].percentUsed, 1.6);
  assert.equal(weeklyBuckets[0].resetEpochSec, resetWeekly);
});

test('parseBatchExecuteQuota prefers jSf9Qc over coarse qpEbW for 5-hour window', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600;
  const resetWeekly = nowSec + 5 * 86400;

  const qpPayload = [[[[null, 2], 2, 5, [reset5h, 0], 48384, 45965]], ''];
  const jsfPayload = [
    2,
    [
      [1, 0.024, 1, [[reset5h, 0]]],
      [2, 0.016, 2, [[resetWeekly, 0]]]
    ],
    false
  ];
  const rawQp = `)]}'\n${JSON.stringify([['wrb.fr', 'qpEbW', JSON.stringify(qpPayload), null, null, null, 'generic']])}\n`;
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawQp, rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.rpcId, 'jSf9Qc');
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 2.4);
  assert.equal(result.buckets[0].percentRemaining, 97.6);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 1.6);
});

test('parseGraphqlUsage keeps reset 5h pool (null/null) as 0% used when weekly pool is active', () => {
  const build = (pools) => ")]}'\n" + JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools } } } } }]);
  const result = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: null, gxu: { windowRefreshesAt: null } },
    { poolType: 'GXU_WEEKLY', percentageUsed: 0.04, gxu: { windowRefreshesAt: '2026-12-28T10:00:00Z' } }
  ]));

  assert.equal(result.ok, true);
  assert.equal(result.buckets.length, 2);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 0);
  assert.equal(result.buckets[0].percentRemaining, 100);
  assert.equal(result.buckets[0].resetEpochSec, null);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 4);
});

test('parseBatchExecuteQuota keeps reset jSf9Qc 5h row (null/null) as 0% used when weekly is active', () => {
  const nowSec = 1797780000;
  const resetWeekly = nowSec + 5 * 86400;
  const jsfPayload = [
    2,
    [
      [1, null, 1, null],
      [2, 0.04, 2, [[resetWeekly, 0]]],
      [3, null, 3, null]
    ],
    false
  ];
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets.length, 2);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 0);
  assert.equal(result.buckets[0].percentRemaining, 100);
  assert.equal(result.buckets[0].resetEpochSec, null);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 4);
  assert.equal(result.buckets[1].resetEpochSec, resetWeekly);
});

test('parseGraphqlUsage clamps overage ratios above 1 to 100% used', () => {
  const build = (pools) =>
    ")]}'\n" + JSON.stringify([{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier: 'TIER1', pools } } } } }]);

  const res102 = parser.parseGraphqlUsage(build([
    { poolType: 'GXU_FIVE_HOURLY', percentageUsed: 1.02, gxu: { windowRefreshesAt: 1796000000 } },
    { poolType: 'GXU_WEEKLY', percentageUsed: 1.5, gxu: { windowRefreshesAt: 1796500000 } }
  ]));
  assert.equal(res102.ok, true);
  assert.equal(res102.buckets.length, 2);
  assert.equal(res102.buckets[0].percentUsed, 100);
  assert.equal(res102.buckets[0].percentRemaining, 0);
  assert.equal(res102.buckets[1].percentUsed, 100);
  assert.equal(res102.buckets[1].percentRemaining, 0);
});

test('parseBatchExecuteQuota clamps jSf9Qc overage ratio above 1 to 100% used', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600;
  const resetWeekly = nowSec + 5 * 86400;
  const jsfPayload = [
    2,
    [
      [1, 1.02, 1, [[reset5h, 0]]],
      [2, 0.4, 2, [[resetWeekly, 0]]]
    ],
    false
  ];
  const rawJsf = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsfPayload), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([rawJsf], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets[0].kind, 'five_hour');
  assert.equal(result.buckets[0].percentUsed, 100);
  assert.equal(result.buckets[0].percentRemaining, 0);
  assert.equal(result.buckets[1].kind, 'weekly');
  assert.equal(result.buckets[1].percentUsed, 40);
});

test('parseQuotaPayload preserves timed row when duplicate same-unit row has null resetEpochSec', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600;
  const data = [
    [
      [[1, 2], 1, 24, [reset5h, 0]],
      [[1, 2], 1, 0, null]
    ]
  ];
  const buckets = parser.parseQuotaPayload(data, nowSec);
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].kind, 'five_hour');
  assert.equal(buckets[0].percentUsed, 24);
  assert.equal(buckets[0].resetEpochSec, reset5h);
});

test('parseBatchExecuteQuota preserves timed jSf9Qc row across multiple frames', () => {
  const nowSec = 1797780000;
  const reset5h = nowSec + 3 * 3600;
  const resetWeekly = nowSec + 5 * 86400;
  const jsf1 = [2, [[1, 0.1, 1, [[reset5h, 0]]], [2, 0.25, 2, [[resetWeekly, 0]]]], false];
  const jsf2 = [2, [[1, 0.1, 1, [[reset5h, 0]]], [2, 0, 2, null]], false];
  const raw1 = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsf1), null, null, null, 'generic']])}\n`;
  const raw2 = `)]}'\n${JSON.stringify([['wrb.fr', 'jSf9Qc', JSON.stringify(jsf2), null, null, null, 'generic']])}\n`;

  const result = parser.parseBatchExecuteQuota([raw1, raw2], nowSec);
  assert.equal(result.ok, true);
  assert.equal(result.buckets.length, 2);
  const weekly = result.buckets.find((b) => b.kind === 'weekly');
  assert.ok(weekly);
  assert.equal(weekly.percentUsed, 25);
  assert.equal(weekly.resetEpochSec, resetWeekly);
});

test('formatResetClock formats same-day, tomorrow, and cross-year dates', () => {
  const ref = new Date(2026, 11, 31, 14, 0, 0);
  const sameDay = Math.floor(new Date(2026, 11, 31, 18, 5, 0).getTime() / 1000);
  const tomorrow = Math.floor(new Date(2027, 0, 1, 9, 30, 0).getTime() / 1000);
  const later = Math.floor(new Date(2027, 0, 5, 7, 45, 0).getTime() / 1000);

  assert.equal(parser.formatResetClock(sameDay, ref.getTime()), '今天 18:05');
  assert.equal(parser.formatResetClock(tomorrow, ref.getTime()), '明天 09:30');
  assert.equal(parser.formatResetClock(later, ref.getTime()), '1月5日 07:45');
  assert.equal(parser.formatResetClock(null, ref.getTime()), '');
});
