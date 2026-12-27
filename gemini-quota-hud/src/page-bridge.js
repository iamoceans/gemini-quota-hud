/* MAIN-world bridge on gemini.google.com: GraphQL UsagePageQuery + batchexecute qpEbW + passive network observer. */
(function () {
  'use strict';

  if (window.__geminiQuotaHudBridgeInstalled) return;
  window.__geminiQuotaHudBridgeInstalled = true;

  const CHANNEL = 'GEMINI_QUOTA_HUD_V1';
  const ORIGIN = window.location.origin;
  const QUOTA_RPC_ID = 'qpEbW';
  const USAGE_RPC_ID = 'jSf9Qc';
  const WATCH_RPC_IDS = [QUOTA_RPC_ID, USAGE_RPC_ID];
  const RPC_ARGS_COMPUTE = '[[[1,2]]]';

  // Persisted UsagePageQuery used by gemini.google.com/usage for both 5-hour and weekly pools.
  const GQL_PATH = '/_/BardChatUi/graphql/schemas/GEMINI_WEB_GRAPHQL/executeQuery';
  const GQL_SIGNATURE = '2/dWbCvkVB0X16r9NPnxifeOAAqdCqMf0xeWvau9yPy7g=';
  const GQL_VARIABLES = JSON.stringify({
    g1Request: { entrypoints: ['GEMINI_USAGE_SETTINGS_UPGRADE_BANNER'] },
    workspaceRequest: { recommendationsForSurfaceRequests: [] }
  });

  let reqCounter = Math.floor(Math.random() * 800000) + 100000;
  let latestFetchSeq = 0;

  function extractUrl(input) {
    if (typeof input === 'string') return input;
    if (typeof URL !== 'undefined' && input instanceof URL) return input.href;
    if (input && typeof input.url === 'string') return input.url;
    return '';
  }

  function drainResponseStream(res) {
    if (!res || !res.body || typeof res.body.getReader !== 'function') {
      return res && typeof res.text === 'function' ? res.text().then(() => undefined) : Promise.resolve();
    }
    const reader = res.body.getReader();
    function pump() {
      return reader.read().then((chunk) => {
        if (!chunk || chunk.done) return undefined;
        return pump();
      });
    }
    return pump();
  }

  function getAccountPrefix() {
    const match = window.location.pathname.match(/^(\/u\/\d+)(?:\/|$)/);
    return match ? match[1] : '';
  }

  function postToContent(payload) {
    try {
      window.postMessage(Object.assign({ channel: CHANNEL }, payload), ORIGIN);
    } catch (_err) {
      // Ignore cross-frame messaging errors.
    }
  }

  function readWizParams() {
    const wiz = window.WIZ_global_data || {};
    let snlm0e = typeof wiz.SNlM0e === 'string' ? wiz.SNlM0e : '';
    const fsid = typeof wiz.FdrFJe === 'string' || typeof wiz.FdrFJe === 'number' ? String(wiz.FdrFJe) : '';
    const bl = typeof wiz.cfb2h === 'string' ? wiz.cfb2h : '';

    if (!snlm0e) {
      const atInput = document.querySelector('input[name="at"]');
      if (atInput && typeof atInput.value === 'string' && atInput.value) {
        snlm0e = atInput.value;
      }
    }
    return { snlm0e, fsid, bl };
  }

  function bodyToText(body) {
    if (typeof body === 'string') return body;
    if (body instanceof URLSearchParams) return body.toString();
    return '';
  }

  function matchesQuotaBatch(url, bodyText) {
    if (typeof url !== 'string' || !url.includes('batchexecute')) return false;
    for (let i = 0; i < WATCH_RPC_IDS.length; i++) {
      const id = WATCH_RPC_IDS[i];
      if (url.includes(id) || (bodyText && bodyText.includes(id))) return true;
    }
    return false;
  }

  function matchesGraphqlUsage(url) {
    return typeof url === 'string' && url.includes('GEMINI_WEB_GRAPHQL/executeQuery');
  }

  function matchesGenerationRequest(url) {
    return typeof url === 'string' && url.includes('StreamGenerate');
  }

  function emitInterceptedBatch(rawText, url) {
    if (typeof rawText !== 'string' || rawText.length < 10) return;
    if (!WATCH_RPC_IDS.some((id) => rawText.includes(`"${id}"`))) return;

    postToContent({
      type: 'QUOTA_RAW',
      source: 'intercept',
      batchTexts: [rawText],
      endpoint: url,
      accountPrefix: getAccountPrefix(),
      timestamp: Date.now()
    });
  }

  function emitInterceptedGraphql(rawText, url) {
    if (typeof rawText !== 'string' || !rawText.includes('getUsageInfo')) return;
    postToContent({
      type: 'QUOTA_RAW',
      source: 'intercept',
      graphqlText: rawText,
      endpoint: url,
      accountPrefix: getAccountPrefix(),
      timestamp: Date.now()
    });
  }

  function emitGenerationDone() {
    postToContent({
      type: 'GENERATION_DONE',
      accountPrefix: getAccountPrefix(),
      timestamp: Date.now()
    });
  }

  // Passive fetch observer (non-blocking clone).
  const nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      const url = extractUrl(input);
      const bodyText = init ? bodyToText(init.body) : '';
      const isBatchQuota = matchesQuotaBatch(url, bodyText);
      const isGqlUsage = matchesGraphqlUsage(url);
      const isGen = matchesGenerationRequest(url);

      const promise = nativeFetch.apply(this, arguments);

      if (isBatchQuota || isGqlUsage) {
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            return res.clone().text().then((text) => {
              if (isGqlUsage) emitInterceptedGraphql(text, url);
              else emitInterceptedBatch(text, url);
            });
          })
          .catch(() => {});
      } else if (isGen) {
        // Drain the cloned stream body without buffering the full response text.
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            return drainResponseStream(res.clone()).then(emitGenerationDone, emitGenerationDone);
          })
          .catch(() => {});
      }

      return promise;
    };
  }

  // Passive XMLHttpRequest observer.
  const NativeXHR = window.XMLHttpRequest;
  if (NativeXHR && NativeXHR.prototype) {
    const origOpen = NativeXHR.prototype.open;
    const origSend = NativeXHR.prototype.send;

    NativeXHR.prototype.open = function (method, url) {
      this.__gqhUrl = extractUrl(url);
      return origOpen.apply(this, arguments);
    };

    NativeXHR.prototype.send = function (body) {
      const url = this.__gqhUrl || '';
      const bodyText = bodyToText(body);
      const isBatchQuota = matchesQuotaBatch(url, bodyText);
      const isGqlUsage = matchesGraphqlUsage(url);
      const isGen = matchesGenerationRequest(url);

      if (isBatchQuota || isGqlUsage || isGen) {
        this.addEventListener(
          'load',
          function () {
            try {
              if (this.status < 200 || this.status >= 300) return;
              if (isGqlUsage && typeof this.responseText === 'string') {
                emitInterceptedGraphql(this.responseText, url);
              } else if (isBatchQuota && typeof this.responseText === 'string') {
                emitInterceptedBatch(this.responseText, url);
              } else if (isGen) {
                emitGenerationDone();
              }
            } catch (_err) {
              // Ignore non-text XHR response types.
            }
          },
          { once: true }
        );
      }
      return origSend.apply(this, arguments);
    };
  }

  async function callGraphqlUsage(accountPrefix) {
    const qs = new URLSearchParams({
      query_signature: GQL_SIGNATURE,
      variables: GQL_VARIABLES
    });
    const endpoint = `${accountPrefix}${GQL_PATH}`;
    try {
      const response = await nativeFetch(`${endpoint}?${qs.toString()}`, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          Accept: 'application/json'
        }
      });
      if (!response.ok) {
        return { ok: false, code: `HTTP_${response.status}`, message: `GraphQL HTTP ${response.status}` };
      }
      const rawText = await response.text();
      if (!rawText || rawText.trimStart().startsWith('<')) {
        return { ok: false, code: 'HTML_RESPONSE', message: 'GraphQL 返回了非 JSON 响应' };
      }
      return { ok: true, rawText, endpoint };
    } catch (err) {
      return {
        ok: false,
        code: 'NETWORK_ERROR',
        message: err && err.message ? err.message : 'GraphQL 网络请求失败'
      };
    }
  }

  async function callSingleBatchRpc(rpcId, argsJson, sourcePath, wiz, accountPrefix) {
    reqCounter += 100000;
    const params = new URLSearchParams();
    params.set('rpcids', rpcId);
    params.set('source-path', sourcePath);
    if (wiz.fsid) params.set('f.sid', wiz.fsid);
    if (wiz.bl) params.set('bl', wiz.bl);
    params.set('hl', document.documentElement.lang || 'en');
    params.set('_reqid', String(reqCounter));
    params.set('rt', 'c');

    const freq = JSON.stringify([[[rpcId, argsJson, null, 'generic']]]);
    const formBody = new URLSearchParams();
    formBody.set('f.req', freq);
    formBody.set('at', wiz.snlm0e);

    const candidateBases = [
      `${accountPrefix}/_/BardChatUi/data/batchexecute`,
      `${accountPrefix}/_/BardFrontendUi/data/batchexecute`
    ];

    let lastErr = null;
    for (let i = 0; i < candidateBases.length; i++) {
      const endpoint = `${candidateBases[i]}?${params.toString()}`;
      try {
        const response = await nativeFetch(endpoint, {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'X-Same-Domain': '1'
          },
          body: formBody.toString()
        });

        if (!response.ok) {
          lastErr = { code: `HTTP_${response.status}`, message: `请求返回 HTTP ${response.status}` };
          if (response.status === 404 && i < candidateBases.length - 1) continue;
          break;
        }

        const rawText = await response.text();
        return { ok: true, rawText, endpoint: candidateBases[i] };
      } catch (err) {
        lastErr = {
          code: 'NETWORK_ERROR',
          message: err && err.message ? err.message : '网络请求失败'
        };
      }
    }

    return {
      ok: false,
      code: (lastErr && lastErr.code) || 'RPC_FAILED',
      message: (lastErr && lastErr.message) || '无法读取 Gemini 用量接口'
    };
  }

  async function waitForWizParams(maxAttempts, delayMs) {
    for (let i = 0; i < maxAttempts; i++) {
      const wiz = readWizParams();
      if (wiz.snlm0e) return wiz;
      if (i < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    return readWizParams();
  }

  async function fetchQuotaRpc(requestId, isInit) {
    const seq = ++latestFetchSeq;
    const accountPrefix = getAccountPrefix();
    const wizPromise = isInit ? waitForWizParams(6, 800) : Promise.resolve(readWizParams());

    // Fire GraphQL UsagePageQuery immediately (cookie-only, returns both 5h and weekly pools).
    const gqlPromise = callGraphqlUsage(accountPrefix);
    const [gqlRes, wiz] = await Promise.all([gqlPromise, wizPromise]);

    // Skip fallback RPCs and posting if a newer request has already started.
    if (seq !== latestFetchSeq) return;

    const gqlHasPools =
      gqlRes.ok &&
      gqlRes.rawText.includes('getUsageInfo') &&
      gqlRes.rawText.includes('GXU_FIVE_HOURLY') &&
      gqlRes.rawText.includes('GXU_WEEKLY') &&
      /"percentageUsed"\s*:\s*"?\d|"windowRefreshesAt"\s*:\s*"?\d/.test(gqlRes.rawText);
    const batchTexts = [];
    const endpoints = [];
    if (gqlRes.ok) endpoints.push(gqlRes.endpoint);

    // If GraphQL didn't supply pools (or signature rotated), fall back to qpEbW + jSf9Qc.
    let batchErr = null;
    if (!gqlHasPools && wiz.snlm0e) {
      const appPath = window.location.pathname.replace(/^\/u\/\d+/, '') || '/app';
      const [qpRes, jsfRes] = await Promise.all([
        callSingleBatchRpc(QUOTA_RPC_ID, RPC_ARGS_COMPUTE, appPath, wiz, accountPrefix),
        callSingleBatchRpc(USAGE_RPC_ID, '[]', '/usage', wiz, accountPrefix)
      ]);
      if (qpRes.ok) {
        batchTexts.push(qpRes.rawText);
        endpoints.push(qpRes.endpoint);
      } else {
        batchErr = qpRes;
      }
      if (jsfRes.ok) {
        batchTexts.push(jsfRes.rawText);
        if (!endpoints.includes(jsfRes.endpoint)) endpoints.push(jsfRes.endpoint);
      } else if (!batchErr) {
        batchErr = jsfRes;
      }
      if (seq !== latestFetchSeq) return;
    }

    if (gqlRes.ok || batchTexts.length > 0) {
      postToContent({
        type: 'QUOTA_RAW',
        requestId,
        source: gqlHasPools ? 'graphql' : 'rpc',
        graphqlText: gqlRes.ok ? gqlRes.rawText : '',
        batchTexts,
        endpoint: endpoints.join(' + '),
        accountPrefix,
        timestamp: Date.now()
      });
      return;
    }

    const fail = batchErr || (!wiz.snlm0e
      ? { code: 'NO_CSRF_TOKEN', message: '页面会话令牌尚未就绪，请等待 Gemini 加载完成或刷新页面。' }
      : gqlRes);

    postToContent({
      type: 'QUOTA_ERROR',
      requestId,
      code: (fail && fail.code) || 'RPC_FAILED',
      message: (fail && fail.message) || '无法读取 Gemini 用量接口',
      accountPrefix,
      timestamp: Date.now()
    });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window || event.origin !== ORIGIN) return;
    const msg = event.data;
    if (!msg || msg.channel !== CHANNEL) return;

    if (msg.type === 'REQUEST_INIT' || msg.type === 'REQUEST_QUOTA_FETCH') {
      fetchQuotaRpc(msg.requestId || 'manual', msg.type === 'REQUEST_INIT');
    }
  });
})();
