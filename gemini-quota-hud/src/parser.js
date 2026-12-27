/* Pure parser and formatting utilities for Gemini GraphQL UsagePageQuery & batchexecute quota responses. */
(function (root) {
  'use strict';

  const KNOWN_RPC_IDS = ['qpEbW', 'jSf9Qc'];
  const MIN_VALID_EPOCH_SEC = 1700000000;
  const MAX_VALID_EPOCH_SEC = 4102444800;
  const SHORT_WINDOW_MAX_SEC = 6 * 3600;
  const DAILY_WINDOW_MAX_SEC = 26 * 3600;
  const WEEKLY_WINDOW_MAX_SEC = 8 * 86400;
  const COMPUTE_ACTION = 2;

  const TIER_LABELS = {
    TIER1: 'Pro',
    TIER2: 'Ultra',
    PRO: 'Pro',
    ULTRA: 'Ultra',
    PLUS: 'Plus',
    FREE: 'Free',
    1: 'Free',
    2: 'Pro',
    3: 'Ultra',
    4: 'Plus',
    6: 'Ultra'
  };

  function getAccountPrefix(pathname) {
    if (typeof pathname !== 'string') return '';
    const match = pathname.match(/^(\/u\/\d+)(?:\/|$)/);
    return match ? match[1] : '';
  }

  function getAccountKey(pathname) {
    const prefix = getAccountPrefix(pathname);
    return prefix || '/u/0';
  }

  function safeTruncateJson(value, maxLen) {
    try {
      const str = typeof value === 'string' ? value : JSON.stringify(value);
      if (!str) return '';
      return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
    } catch (_err) {
      return '';
    }
  }

  function stripXssi(rawText) {
    if (typeof rawText !== 'string') return '';
    return rawText.trim().replace(/^\)\]\}'\s*/, '');
  }

  function normalizePercent(value, options) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const opts = options || {};
    let scaled = value;
    if (opts.isRatio === true) {
      if (value < 0) return null;
      scaled = value <= 2 ? value * 100 : value;
    } else if (value > 0 && value < 1 && typeof opts.expectedPercent === 'number' && Number.isFinite(opts.expectedPercent)) {
      const asRatioDiff = Math.abs(value * 100 - opts.expectedPercent);
      const asPercentDiff = Math.abs(value - opts.expectedPercent);
      if (asRatioDiff < asPercentDiff) scaled = value * 100;
    }
    if (scaled < 0 || scaled > 1000) return null;
    return Math.round(Math.min(100, Math.max(0, scaled)) * 10) / 10;
  }

  // proto3 JSON may quote the ratio; accept plain decimals only, and leave null handling to callers.
  function readPercentageField(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const text = value.trim();
      if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
      return Number(text);
    }
    return null;
  }

  function extractResetEpochSec(field) {
    if (typeof field === 'number' && field >= MIN_VALID_EPOCH_SEC && field <= MAX_VALID_EPOCH_SEC) {
      return Math.floor(field);
    }
    if (typeof field === 'string') {
      if (/^\d{10,13}$/.test(field)) {
        const n = Number(field);
        const sec = n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
        if (sec >= MIN_VALID_EPOCH_SEC && sec <= MAX_VALID_EPOCH_SEC) return sec;
      }
      if (/^\d{4}-\d{2}-\d{2}T/.test(field)) {
        const ms = Date.parse(field);
        if (Number.isFinite(ms)) {
          const sec = Math.floor(ms / 1000);
          if (sec >= MIN_VALID_EPOCH_SEC && sec <= MAX_VALID_EPOCH_SEC) return sec;
        }
      }
    }
    if (Array.isArray(field) && field.length >= 1) {
      return extractResetEpochSec(field[0]);
    }
    return null;
  }

  function labelForWindowKind(kind, index) {
    switch (kind) {
      case 'five_hour':
        return { title: '5 小时窗口', shortTitle: '5h' };
      case 'weekly':
        return { title: '每周总额度', shortTitle: '周' };
      case 'daily':
        return { title: '每日额度', shortTitle: '日' };
      default:
        return { title: `配额池 #${index + 1}`, shortTitle: `池${index + 1}` };
    }
  }

  function inferWindowKind(meta, unit, resetEpochSec, nowSec, hintText) {
    const combined = `${hintText || ''} ${JSON.stringify(meta || '')}`.toUpperCase();
    if (combined.includes('WEEKLY') || combined.includes('GXU_WEEKLY') || combined.includes('7D')) {
      return 'weekly';
    }
    if (
      combined.includes('FIVE_HOURLY') ||
      combined.includes('GXU_FIVE_HOURLY') ||
      combined.includes('5H') ||
      combined.includes('SHORT')
    ) {
      return 'five_hour';
    }
    if (combined.includes('DAILY') || combined.includes('24H')) {
      return 'daily';
    }

    if (typeof resetEpochSec === 'number' && typeof nowSec === 'number') {
      const deltaHours = (resetEpochSec - nowSec) / 3600;
      if (deltaHours > 26) return 'weekly';
      if (deltaHours > 6.5) return 'daily';
      if (deltaHours >= -0.5) return 'five_hour';
    }

    if (unit === 7) return 'weekly';
    if (unit === 5) return 'five_hour';
    return 'unknown';
  }

  function sortAndLabelBuckets(entries) {
    const rank = { five_hour: 0, daily: 1, weekly: 2, unknown: 3 };
    const sorted = entries.slice().sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9));
    let unknownCount = 0;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].kind === 'unknown') {
        unknownCount++;
        sorted[i].title = `配额池 #${unknownCount}`;
        sorted[i].shortTitle = `池${unknownCount}`;
      }
    }
    return sorted;
  }

  // Classify sorted compute rows by explicit hints and reset horizon before assigning untimed rows.
  function assignComputeWindowKinds(sortedRows, currentSec) {
    const kinds = new Array(sortedRows.length).fill(null);
    let hasFiveHour = false;
    let hasDaily = false;
    let hasWeekly = false;

    // Pass 0: honor explicit string pool names when present.
    for (let i = 0; i < sortedRows.length; i++) {
      const hint = sortedRows[i].hintText;
      if (!hint) continue;
      const explicit = inferWindowKind('', null, null, null, hint);
      if (explicit === 'five_hour' && !hasFiveHour) {
        kinds[i] = 'five_hour';
        hasFiveHour = true;
      } else if (explicit === 'weekly' && !hasWeekly) {
        kinds[i] = 'weekly';
        hasWeekly = true;
      } else if (explicit === 'daily' && !hasDaily) {
        kinds[i] = 'daily';
        hasDaily = true;
      }
    }

    // Pass 1: classify timed rows that cleanly fit 5-hour or 7-day horizons.
    for (let i = 0; i < sortedRows.length; i++) {
      if (kinds[i] !== null) continue;
      const resetSec = sortedRows[i].resetEpochSec;
      if (typeof resetSec !== 'number') continue;
      const dist = resetSec - currentSec;
      if (dist <= SHORT_WINDOW_MAX_SEC) {
        if (!hasFiveHour) {
          kinds[i] = 'five_hour';
          hasFiveHour = true;
        }
      } else if (dist > DAILY_WINDOW_MAX_SEC && dist <= WEEKLY_WINDOW_MAX_SEC) {
        if (!hasWeekly) {
          kinds[i] = 'weekly';
          hasWeekly = true;
        }
      }
    }

    // Pass 2: assign remaining timed rows (e.g. a weekly window on its last day with <26h left).
    for (let i = 0; i < sortedRows.length; i++) {
      if (kinds[i] !== null) continue;
      const resetSec = sortedRows[i].resetEpochSec;
      if (typeof resetSec !== 'number') continue;
      const dist = resetSec - currentSec;
      if (!hasWeekly) {
        kinds[i] = 'weekly';
        hasWeekly = true;
      } else if (dist > SHORT_WINDOW_MAX_SEC && dist <= DAILY_WINDOW_MAX_SEC && !hasDaily) {
        kinds[i] = 'daily';
        hasDaily = true;
      } else {
        kinds[i] = 'unknown';
      }
    }

    // Pass 3: fill missing standard windows from untimed rows without displacing timed windows.
    for (let i = 0; i < sortedRows.length; i++) {
      if (kinds[i] !== null) continue;
      if (!hasFiveHour) {
        kinds[i] = 'five_hour';
        hasFiveHour = true;
      } else if (!hasWeekly) {
        kinds[i] = 'weekly';
        hasWeekly = true;
      } else {
        kinds[i] = 'unknown';
      }
    }

    return kinds;
  }

  function mergeBucketIntoMap(map, bucket, preferIncoming) {
    if (!bucket) return;
    const key =
      bucket.kind === 'unknown'
        ? `unknown|${bucket.percentUsed}|${bucket.resetEpochSec || ''}`
        : bucket.kind;
    if (!map.has(key)) {
      map.set(key, bucket);
      return;
    }
    const existing = map.get(key);
    const upgradesNullReset = existing.resetEpochSec === null && bucket.resetEpochSec !== null;
    if (preferIncoming || upgradesNullReset) {
      map.set(key, bucket);
    }
  }

  /**
   * Parse GEMINI_WEB_GRAPHQL UsagePageQuery JSON response.
   * Shape: [{ data: { viewer: { rpcs: { getUsageInfo: { subscriptionTier, pools: [...] } } } } }]
   */
  function parseGraphqlUsage(rawText) {
    const cleaned = stripXssi(rawText);
    if (!cleaned || (!cleaned.startsWith('[') && !cleaned.startsWith('{'))) {
      return { ok: false, buckets: [], tier: null, rawSample: null };
    }

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (_err) {
      return { ok: false, buckets: [], tier: null, rawSample: null };
    }

    const items = Array.isArray(parsed) ? parsed : [parsed];
    let usageInfo = null;
    for (let i = 0; i < items.length; i++) {
      const candidate = items[i]?.data?.viewer?.rpcs?.getUsageInfo;
      if (candidate && typeof candidate === 'object') {
        usageInfo = candidate;
        break;
      }
    }

    if (!usageInfo || !Array.isArray(usageInfo.pools)) {
      return {
        ok: false,
        buckets: [],
        tier: null,
        rawSample: safeTruncateJson(parsed, 1600)
      };
    }

    const tierRaw = usageInfo.subscriptionTier;
    const tier = TIER_LABELS[tierRaw] || (typeof tierRaw === 'string' && tierRaw ? tierRaw : null);
    const buckets = [];

    const poolOrder = [
      { type: 'GXU_FIVE_HOURLY', kind: 'five_hour' },
      { type: 'GXU_WEEKLY', kind: 'weekly' }
    ];

    const hasActivePool = usageInfo.pools.some((p) => {
      if (!p || typeof p !== 'object') return false;
      const pct = readPercentageField(p.percentageUsed);
      const reset = extractResetEpochSec(p.gxu && p.gxu.windowRefreshesAt);
      return (pct !== null && pct >= 0) || reset !== null;
    });

    poolOrder.forEach(({ type, kind }) => {
      const pool = usageInfo.pools.find((p) => p && typeof p === 'object' && p.poolType === type);
      if (!pool) return;

      const resetEpochSec = extractResetEpochSec(pool.gxu && pool.gxu.windowRefreshesAt);
      // proto3 JSON writes 0% used as null; trust null when this pool or a sibling pool has active data.
      const rawPct = pool.percentageUsed === null && (resetEpochSec !== null || hasActivePool)
        ? 0
        : readPercentageField(pool.percentageUsed);
      if (rawPct === null || rawPct < 0) return;

      // GraphQL percentageUsed is a 0..1 fraction (e.g. 0.08 = 8%).
      const percentUsed = normalizePercent(rawPct, { isRatio: true });
      if (percentUsed === null) return;
      const percentRemaining = Math.round(Math.max(0, 100 - percentUsed) * 10) / 10;
      const labels = labelForWindowKind(kind, buckets.length);

      buckets.push({
        id: `gql_${kind}`,
        kind,
        title: labels.title,
        shortTitle: labels.shortTitle,
        percentUsed,
        percentRemaining,
        remaining: null,
        limit: null,
        resetEpochSec,
        unit: null,
        mode: null,
        action: COMPUTE_ACTION
      });
    });

    if (!buckets.length) {
      return {
        ok: false,
        buckets: [],
        tier,
        rawSample: safeTruncateJson(usageInfo, 1600)
      };
    }

    return {
      ok: true,
      rpcId: 'UsagePageQuery',
      tier,
      buckets: sortAndLabelBuckets(buckets),
      rawSample: safeTruncateJson(usageInfo, 2200)
    };
  }

  /**
   * Strip XSSI prefix and parse all JSON envelopes from a Google batchexecute response.
   */
  function parseBatchExecuteFrames(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) return [];
    const cleaned = stripXssi(rawText);
    const lines = cleaned.split(/\r?\n/);
    const frames = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || /^\d+$/.test(line)) continue;
      try {
        frames.push(JSON.parse(line));
      } catch (_err) {
        // Ignore non-JSON trailer lines or partial chunks.
      }
    }
    return frames;
  }

  function extractRpcPayloads(rawText, targetRpcIds) {
    const allowed = new Set(
      Array.isArray(targetRpcIds) && targetRpcIds.length ? targetRpcIds : KNOWN_RPC_IDS
    );
    const frames = parseBatchExecuteFrames(rawText);
    const results = [];

    function visitEnvelope(node) {
      if (!Array.isArray(node)) return;
      if (node[0] === 'wrb.fr' && typeof node[1] === 'string' && allowed.has(node[1])) {
        const rpcId = node[1];
        const rawInner = node[2];
        let data = null;
        if (typeof rawInner === 'string') {
          try {
            data = JSON.parse(rawInner);
          } catch (_err) {
            data = null;
          }
        } else if (rawInner && typeof rawInner === 'object') {
          data = rawInner;
        }
        results.push({ rpcId, data, rawInner });
        return;
      }
      for (let i = 0; i < node.length; i++) {
        if (Array.isArray(node[i])) visitEnvelope(node[i]);
      }
    }

    for (let i = 0; i < frames.length; i++) {
      visitEnvelope(frames[i]);
    }
    return results;
  }

  function buildQuotaEntry(fields, nowSec, index) {
    const remainingCount =
      typeof fields.remaining === 'number' && Number.isFinite(fields.remaining)
        ? fields.remaining
        : null;
    const limitCount =
      typeof fields.limit === 'number' && Number.isFinite(fields.limit) && fields.limit > 0
        ? fields.limit
        : null;
    const expectedUsedPct =
      remainingCount !== null && limitCount !== null
        ? ((limitCount - remainingCount) / limitCount) * 100
        : null;

    const percentUsed = normalizePercent(fields.percentUsed, {
      isRatio: Boolean(fields.isRatio),
      expectedPercent: expectedUsedPct
    });

    let finalPercentUsed = percentUsed;
    if (finalPercentUsed === null && expectedUsedPct !== null) {
      finalPercentUsed = normalizePercent(expectedUsedPct);
    }
    if (finalPercentUsed === null) return null;

    const percentRemaining = Math.round(Math.max(0, 100 - finalPercentUsed) * 10) / 10;
    const kind = inferWindowKind(fields.meta, fields.unit, fields.resetEpochSec, nowSec, fields.hintText);
    const labels = labelForWindowKind(kind, index);

    return {
      id: fields.id || `${kind}_${index}`,
      kind,
      title: fields.title || labels.title,
      shortTitle: fields.shortTitle || labels.shortTitle,
      percentUsed: finalPercentUsed,
      percentRemaining,
      remaining: remainingCount,
      limit: limitCount,
      resetEpochSec: fields.resetEpochSec || null,
      unit: fields.unit ?? null,
      mode: fields.mode ?? null,
      action: fields.action ?? null
    };
  }

  function parseQuotaRowTuple(arr) {
    if (!Array.isArray(arr) || arr.length < 3) return null;
    const head = arr[0];
    if (!Array.isArray(head)) return null;

    const mode = typeof head[0] === 'number' ? head[0] : null;
    const action = typeof head[1] === 'number' ? head[1] : null;
    const unit = typeof arr[1] === 'number' || typeof arr[1] === 'string' ? arr[1] : null;
    const rawPct = arr[2];
    const resetEpochSec = extractResetEpochSec(arr[3]);
    const rawCol4 = typeof arr[4] === 'number' && Number.isFinite(arr[4]) ? arr[4] : null;
    const rawCol5 = typeof arr[5] === 'number' && Number.isFinite(arr[5]) ? arr[5] : null;

    // Accept either explicit [mode, action] or empty [] head when unit + resetEpochSec match a compute row.
    const isEmptyComputeHead = head.length === 0 && typeof unit === 'number' && resetEpochSec !== null;
    if (action === null && !isEmptyComputeHead) return null;

    if (typeof rawPct === 'number' && (rawPct < 0 || rawPct > 100)) return null;
    const isCompute = action === COMPUTE_ACTION || isEmptyComputeHead;
    if (
      !(isCompute && typeof unit === 'number') &&
      rawPct === null &&
      resetEpochSec === null &&
      rawCol4 === null &&
      rawCol5 === null
    ) {
      return null;
    }

    // In Google protobuf-JSON, 0% used is serialized as null.
    const percentUsed =
      typeof rawPct === 'number'
        ? rawPct
        : rawPct === null || rawPct === undefined
          ? 0
          : null;
    if (percentUsed === null) return null;

    const remaining = !isCompute && rawCol4 !== null && rawCol5 !== null && rawCol4 <= rawCol5 ? rawCol4 : null;
    const limit = !isCompute && rawCol4 !== null && rawCol5 !== null && rawCol5 > 0 && rawCol4 <= rawCol5 ? rawCol5 : null;

    return {
      head,
      mode,
      action: isCompute ? COMPUTE_ACTION : action,
      unit,
      percentUsed,
      resetEpochSec,
      remaining,
      limit,
      isCompute
    };
  }

  function parseQuotaPayload(data, nowSec) {
    const currentSec = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
    const computeRows = [];
    const otherEntries = [];
    const seenKeys = new Set();

    function pushOtherUnique(entry) {
      if (!entry) return;
      const dedupeKey = `${entry.kind}|${entry.percentUsed}|${entry.resetEpochSec || ''}|${entry.remaining ?? ''}|${entry.limit ?? ''}`;
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      otherEntries.push(entry);
    }

    function tryParseKeyedObject(obj) {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
      const isRatio = typeof obj.percentageUsed === 'number';
      const pct =
        typeof obj.percentageUsed === 'number'
          ? obj.percentageUsed
          : typeof obj.percentUsed === 'number'
            ? obj.percentUsed
            : typeof obj.usagePercentage === 'number'
              ? obj.usagePercentage
              : typeof obj.usedPercent === 'number'
                ? obj.usedPercent
                : null;
      const remPct =
        typeof obj.percentRemaining === 'number'
          ? obj.percentRemaining
          : typeof obj.remainingPercent === 'number'
            ? obj.remainingPercent
            : null;
      const effectiveUsed = pct !== null ? pct : remPct !== null ? 100 - remPct : null;

      const resetSec =
        extractResetEpochSec(obj.resetEpochSec) ||
        extractResetEpochSec(obj.resetTime) ||
        extractResetEpochSec(obj.windowRefreshesAt) ||
        extractResetEpochSec(obj.gxu && obj.gxu.windowRefreshesAt);

      const remaining = typeof obj.remaining === 'number' ? obj.remaining : null;
      const limit = typeof obj.limit === 'number' ? obj.limit : null;

      if (effectiveUsed === null && (remaining === null || limit === null)) return false;

      const hintText = [obj.poolType, obj.pool, obj.poolId, obj.quotaKey, obj.window, obj.name, obj.label]
        .filter(Boolean)
        .join(' ');
      const entry = buildQuotaEntry(
        {
          meta: hintText,
          hintText,
          percentUsed: effectiveUsed,
          isRatio,
          resetEpochSec: resetSec,
          remaining,
          limit
        },
        currentSec,
        otherEntries.length
      );
      if (entry) {
        pushOtherUnique(entry);
        return true;
      }
      return false;
    }

    function walk(node, depth) {
      if (depth > 12 || node === null || node === undefined) return;
      if (Array.isArray(node)) {
        const tuple = parseQuotaRowTuple(node);
        if (tuple) {
          if (tuple.isCompute) {
            computeRows.push(tuple);
          } else {
            const entry = buildQuotaEntry(
              {
                meta: tuple.head,
                mode: tuple.mode,
                action: tuple.action,
                unit: tuple.unit,
                percentUsed: tuple.percentUsed,
                resetEpochSec: tuple.resetEpochSec,
                remaining: tuple.remaining,
                limit: tuple.limit
              },
              currentSec,
              otherEntries.length
            );
            pushOtherUnique(entry);
          }
          return;
        }
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }
      if (typeof node === 'object') {
        if (tryParseKeyedObject(node)) return;
        const keys = Object.keys(node);
        for (let i = 0; i < keys.length; i++) {
          walk(node[keys[i]], depth + 1);
        }
      }
    }

    walk(data, 0);

    const entries = [];
    if (computeRows.length > 0) {
      const byUnit = new Map();
      for (let i = 0; i < computeRows.length; i++) {
        const r = computeRows[i];
        const key = r.unit !== null ? String(r.unit) : `idx_${i}`;
        if (!byUnit.has(key)) {
          byUnit.set(key, r);
          continue;
        }
        const prev = byUnit.get(key);
        // Preserve rows with a real reset timestamp when a duplicate null-reset row follows.
        if (prev.resetEpochSec !== null && r.resetEpochSec === null) continue;
        if (prev.resetEpochSec === null && r.resetEpochSec !== null) {
          byUnit.set(key, r);
          continue;
        }
        if (r.percentUsed > 0 || prev.percentUsed === 0) {
          byUnit.set(key, r);
        }
      }

      // Sort missing resetEpochSec to the end (Infinity) so an unstarted window never swaps with 5h.
      const sortedCompute = [...byUnit.values()].sort((a, b) => {
        const ra = a.resetEpochSec ?? Number.POSITIVE_INFINITY;
        const rb = b.resetEpochSec ?? Number.POSITIVE_INFINITY;
        if (ra !== rb) return ra - rb;
        return (Number(a.unit) || 0) - (Number(b.unit) || 0);
      });

      const kinds = assignComputeWindowKinds(sortedCompute, currentSec);
      sortedCompute.forEach((r, idx) => {
        const kind = kinds[idx];
        if (kind === 'unknown') return;
        const labels = labelForWindowKind(kind, idx);
        const pctUsed = normalizePercent(r.percentUsed);
        if (pctUsed === null) return;
        const pctRemaining = Math.round(Math.max(0, 100 - pctUsed) * 10) / 10;

        entries.push({
          id: `compute_${kind}_${r.unit ?? idx}`,
          kind,
          title: labels.title,
          shortTitle: labels.shortTitle,
          percentUsed: pctUsed,
          percentRemaining: pctRemaining,
          remaining: null,
          limit: null,
          resetEpochSec: r.resetEpochSec || null,
          unit: r.unit,
          mode: r.mode,
          action: r.action
        });
      });
    }

    if (entries.length === 0) {
      otherEntries.forEach((e) => entries.push(e));
    }

    return sortAndLabelBuckets(entries);
  }

  /**
   * Parse jSf9Qc (getUsageInfo) batchexecute response: [tierId, items, useOverage].
   */
  function parseJsF9QcPayload(data, nowSec) {
    if (!Array.isArray(data) || !Array.isArray(data[1])) {
      return { buckets: [], tier: null };
    }
    const currentSec = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
    const tier = TIER_LABELS[data[0]] || null;
    const rows = [];
    const hasActiveItem = data[1].some((item) => {
      if (!Array.isArray(item)) return false;
      return readPercentageField(item[1]) !== null || extractResetEpochSec(item[3]) !== null;
    });

    for (let i = 0; i < data[1].length; i++) {
      const item = data[1][i];
      if (!Array.isArray(item)) continue;
      const pctCandidate = readPercentageField(item[1]);
      const resetEpochSec = extractResetEpochSec(item[3]);
      const isResetNullPool =
        hasActiveItem &&
        item[1] === null &&
        resetEpochSec === null &&
        (item[0] !== null && item[0] !== undefined || item[2] !== null && item[2] !== undefined);
      if (pctCandidate === null && resetEpochSec === null && !isResetNullPool) continue;
      const pctUsed = normalizePercent(pctCandidate === null ? 0 : pctCandidate, {
        isRatio: typeof pctCandidate === 'number' && pctCandidate > 0 && pctCandidate <= 2
      });
      if (pctUsed === null) continue;
      rows.push({
        percentUsed: pctUsed,
        resetEpochSec,
        metricType: item[2] ?? i,
        hintText: typeof item[0] === 'string' ? item[0] : ''
      });
    }

    if (!rows.length) return { buckets: [], tier };

    rows.sort((a, b) => (a.resetEpochSec ?? Number.POSITIVE_INFINITY) - (b.resetEpochSec ?? Number.POSITIVE_INFINITY));
    const kinds = assignComputeWindowKinds(rows, currentSec);
    const buckets = [];
    rows.forEach((r, idx) => {
      const kind = kinds[idx];
      if (kind === 'unknown') return;
      const labels = labelForWindowKind(kind, idx);
      buckets.push({
        id: `jsf_${kind}_${idx}`,
        kind,
        title: labels.title,
        shortTitle: labels.shortTitle,
        percentUsed: r.percentUsed,
        percentRemaining: Math.round(Math.max(0, 100 - r.percentUsed) * 10) / 10,
        remaining: null,
        limit: null,
        resetEpochSec: r.resetEpochSec,
        unit: r.metricType,
        mode: null,
        action: COMPUTE_ACTION
      });
    });

    return { buckets: sortAndLabelBuckets(buckets), tier };
  }

  function parseBatchExecuteQuota(rawInput, nowSec) {
    const texts = Array.isArray(rawInput) ? rawInput : [rawInput];
    const qpData = [];
    const jsfData = [];

    for (let i = 0; i < texts.length; i++) {
      const payloads = extractRpcPayloads(texts[i], KNOWN_RPC_IDS);
      for (let j = 0; j < payloads.length; j++) {
        if (!payloads[j].data) continue;
        if (payloads[j].rpcId === 'jSf9Qc') jsfData.push(payloads[j].data);
        else qpData.push(payloads[j].data);
      }
    }

    let tier = null;
    let hasJsfBuckets = false;
    const byKind = new Map();

    // Prefer jSf9Qc (official getUsageInfo) over coarse qpEbW; qpEbW only fills missing windows.
    if (jsfData.length > 0) {
      for (let i = 0; i < jsfData.length; i++) {
        const res = parseJsF9QcPayload(jsfData[i], nowSec);
        if (res.tier && !tier) tier = res.tier;
        if (res.buckets.length > 0) hasJsfBuckets = true;
        res.buckets.forEach((b) => {
          const existing = byKind.get(b.kind);
          const preserveTimed = Boolean(existing && existing.resetEpochSec !== null && b.resetEpochSec === null);
          mergeBucketIntoMap(byKind, b, !preserveTimed);
        });
      }
    }

    if (qpData.length > 0) {
      const qpBuckets = parseQuotaPayload(qpData, nowSec);
      qpBuckets.forEach((b) => mergeBucketIntoMap(byKind, b, false));
    }

    const buckets = sortAndLabelBuckets([...byKind.values()]);
    const sampleObj = qpData.length && jsfData.length
      ? { qpEbW: qpData, jSf9Qc: jsfData }
      : qpData.length === 1
        ? qpData[0]
        : qpData.length > 1
          ? qpData
          : jsfData[0] || null;

    if (buckets.length > 0) {
      return {
        ok: true,
        rpcId: hasJsfBuckets ? 'jSf9Qc' : 'qpEbW',
        tier,
        buckets,
        rawSample: safeTruncateJson(sampleObj, 2400)
      };
    }

    return {
      ok: false,
      rpcId: null,
      tier,
      buckets: [],
      rawSample: sampleObj ? safeTruncateJson(sampleObj, 1400) : null
    };
  }

  /**
   * Unified entry: merges GraphQL UsagePageQuery (preferred, carries both 5h & weekly)
   * with batchexecute (qpEbW / jSf9Qc) payloads.
   */
  function parseCombinedQuota(sources, nowSec) {
    const src = sources || {};
    const merged = new Map();
    let tier = null;
    let primaryRpc = null;
    const samples = {};

    if (src.graphqlText) {
      const gql = parseGraphqlUsage(src.graphqlText);
      if (gql.tier) tier = gql.tier;
      if (gql.rawSample) samples.UsagePageQuery = gql.rawSample;
      if (gql.ok) {
        primaryRpc = 'UsagePageQuery';
        gql.buckets.forEach((b) => mergeBucketIntoMap(merged, b, true));
      }
    }

    if (src.batchTexts && src.batchTexts.length > 0) {
      const batch = parseBatchExecuteQuota(src.batchTexts, nowSec);
      if (batch.tier && !tier) tier = batch.tier;
      if (batch.rawSample) samples.batchexecute = batch.rawSample;
      if (batch.ok) {
        if (!primaryRpc) primaryRpc = batch.rpcId;
        // Fill any window missing from GraphQL (e.g. if GraphQL signature rotated).
        batch.buckets.forEach((b) => mergeBucketIntoMap(merged, b, false));
      }
    }

    const buckets = sortAndLabelBuckets([...merged.values()]);
    const sampleKeys = Object.keys(samples);
    const rawSample = sampleKeys.length === 1
      ? samples[sampleKeys[0]]
      : sampleKeys.length > 1
        ? safeTruncateJson(samples, 2600)
        : null;

    return {
      ok: buckets.length > 0,
      rpcId: primaryRpc,
      tier,
      buckets,
      rawSample
    };
  }

  function formatCountdown(resetEpochSec, nowSec) {
    if (typeof resetEpochSec !== 'number' || !Number.isFinite(resetEpochSec)) {
      return '重置时间未知';
    }
    const current = typeof nowSec === 'number' ? nowSec : Math.floor(Date.now() / 1000);
    const diff = Math.max(0, Math.floor(resetEpochSec - current));
    if (diff === 0) return '即将重置';

    const days = Math.floor(diff / 86400);
    const hours = Math.floor((diff % 86400) / 3600);
    const mins = Math.floor((diff % 3600) / 60);
    const secs = diff % 60;

    if (days > 0) return `${days}天 ${hours}小时`;
    if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;
    if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
    return `${secs}s`;
  }

  function formatResetClock(resetEpochSec, nowMs) {
    if (typeof resetEpochSec !== 'number' || !Number.isFinite(resetEpochSec)) return '';
    const date = new Date(resetEpochSec * 1000);
    const ref = new Date(typeof nowMs === 'number' ? nowMs : Date.now());
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');

    const sameDay =
      date.getFullYear() === ref.getFullYear() &&
      date.getMonth() === ref.getMonth() &&
      date.getDate() === ref.getDate();

    const tomorrow = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() + 1);
    const isTomorrow =
      date.getFullYear() === tomorrow.getFullYear() &&
      date.getMonth() === tomorrow.getMonth() &&
      date.getDate() === tomorrow.getDate();

    if (sameDay) return `今天 ${hh}:${mm}`;
    if (isTomorrow) return `明天 ${hh}:${mm}`;
    return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
  }

  function getHealthTone(percentRemaining) {
    if (typeof percentRemaining !== 'number') return 'neutral';
    if (percentRemaining <= 15) return 'danger';
    if (percentRemaining <= 40) return 'warn';
    return 'good';
  }

  const api = {
    KNOWN_RPC_IDS,
    getAccountPrefix,
    getAccountKey,
    parseGraphqlUsage,
    parseBatchExecuteFrames,
    extractRpcPayloads,
    parseQuotaPayload,
    parseBatchExecuteQuota,
    parseCombinedQuota,
    formatCountdown,
    formatResetClock,
    getHealthTone
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.__geminiQuotaParser = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
