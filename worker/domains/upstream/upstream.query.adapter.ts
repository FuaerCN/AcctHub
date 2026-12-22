import type { Env } from '../../env';
import { extractCardsArray } from './upstream.catalog.adapter';
import { hasCompleteUpstreamUnits } from './upstream.order.adapter';
import { runSandboxQueryOrder } from './upstream.sandbox';
import {
  applyAuthToRequest,
  evaluateUpstreamBusinessError,
  firstNonEmptyString,
  firstPositiveCurrencyValue,
  getByPath,
  isUpstreamPendingStatus,
  resolveSiblingUrl,
  safeParseJson,
  upstreamFetch,
  upstreamTransport,
} from './upstream.signer';
import {
  type ResponseMappingConfig,
  UPSTREAM_TERMINAL_FAILURE_STATUSES,
  type UpstreamPlaceOrderResult,
  type UpstreamSourceRow,
} from './upstream.types';

/** 主动轮询查单（用于 Cron 定时查单及后台手动立即查单） */
export async function queryUpstreamOrder(
  env: Env,
  source: UpstreamSourceRow,
  params: { outTradeNo: string; upstreamOrderNo?: string; upstreamItemId?: string; quantity?: number }
): Promise<UpstreamPlaceOrderResult> {
  if (source.adapter_type === 'mock_sandbox') {
    return runSandboxQueryOrder(env, params);
  }

  const respMap = safeParseJson<ResponseMappingConfig>(source.response_mapping_json || '{}', {});
  let queryUrl = source.query_order_url || '';
  if (!queryUrl && source.adapter_type === 'accthub_v1') {
    queryUrl = resolveSiblingUrl(source.base_url, '', '/api/v1/reseller/order');
  } else if (!queryUrl && source.adapter_type === 'acgfaka') {
    queryUrl = resolveSiblingUrl(source.base_url, '', '/api/v1/supplier/order/query');
  } else if (!queryUrl && source.adapter_type === 'dujiaoka_like') {
    queryUrl = resolveSiblingUrl(source.base_url, '', '/api/order/query');
  }
  if (!queryUrl) {
    return {
      status: 'pending',
      upstreamOrderNo: params.upstreamOrderNo || '',
      cards: [],
      actualCost: 0,
      errorMessage: '该上游源未配置查单接口 URL，等待 Webhook 回调或人工处理',
      rawResponse: {},
    };
  }

  const qParams: Record<string, unknown> =
    source.adapter_type === 'accthub_v1'
      ? params.upstreamOrderNo
        ? { order_no: params.upstreamOrderNo }
        : { idempotency_key: params.outTradeNo }
      : {
          out_trade_no: params.outTradeNo,
          ...(params.upstreamOrderNo
            ? { trade_no: params.upstreamOrderNo, order_no: params.upstreamOrderNo }
            : {}),
        };
  try {
    const authReq = await applyAuthToRequest(env, source, queryUrl, qParams, {});
    const request = upstreamTransport(source, authReq, 'GET');
    const res = await upstreamFetch(env, source, request.url, {
      ...request,
      timeoutMs: 10_000,
      maxBytes: 256 * 1024,
    });
    const rawObj = (res.json && typeof res.json === 'object' ? res.json : { raw: res.rawText }) as Record<
      string,
      unknown
    >;
    if (!res.ok) {
      return {
        status: 'pending',
        upstreamOrderNo: params.upstreamOrderNo || '',
        cards: [],
        actualCost: 0,
        errorMessage: `查单 HTTP ${res.status}`,
        rawResponse: rawObj,
      };
    }

    const cardsCandidates = [
      respMap.cards_path ? getByPath(rawObj, respMap.cards_path) : undefined,
      getByPath(rawObj, 'cards'),
      getByPath(rawObj, 'data.cards'),
      getByPath(rawObj, 'data.secret'),
      getByPath(rawObj, 'data.card_info'),
      getByPath(rawObj, 'card'),
    ];
    let cards: string[] = [];
    for (const cand of cardsCandidates) {
      const extracted = extractCardsArray(cand);
      if (extracted.length > 0) {
        cards = extracted;
        break;
      }
    }
    const echoedOutTradeNo = firstNonEmptyString(
      getByPath(rawObj, 'out_trade_no'),
      getByPath(rawObj, 'data.out_trade_no'),
      getByPath(rawObj, 'idempotency_key'),
      getByPath(rawObj, 'data.idempotency_key'),
      getByPath(rawObj, 'customer_ref'),
      getByPath(rawObj, 'data.customer_ref')
    );
    const upOrderNo = firstNonEmptyString(
      respMap.order_no_path ? getByPath(rawObj, respMap.order_no_path) : undefined,
      getByPath(rawObj, 'order_no'),
      getByPath(rawObj, 'data.trade_no'),
      getByPath(rawObj, 'data.order_no'),
      getByPath(rawObj, 'trade_no'),
      params.upstreamOrderNo
    );
    const st = firstNonEmptyString(
      respMap.status_path ? getByPath(rawObj, respMap.status_path) : undefined,
      getByPath(rawObj, 'data.status'),
      getByPath(rawObj, 'status')
    ).toLowerCase();

    const expectedQty = params.quantity ?? 1;
    const terminalWithoutDelivery = UPSTREAM_TERMINAL_FAILURE_STATUSES.has(st);
    const isPendingStatus = isUpstreamPendingStatus(st, respMap, { includePaid: true });
    const businessError = evaluateUpstreamBusinessError(rawObj, respMap);
    if (businessError) {
      if (cards.length > 0) {
        return {
          status: 'pending',
          upstreamOrderNo: upOrderNo,
          ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
          cards: [],
          actualCost: 0,
          errorMessage: `上游查单返回业务错误（${businessError}）但附带凭证，已拦截交付待人工核对`,
          rawResponse: rawObj,
        };
      }
      if (terminalWithoutDelivery) {
        return {
          status: 'failed',
          upstreamOrderNo: upOrderNo,
          ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
          cards: [],
          actualCost: 0,
          errorMessage: businessError,
          rawResponse: rawObj,
        };
      }
      return {
        status: 'pending',
        upstreamOrderNo: upOrderNo,
        ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
        cards: [],
        actualCost: 0,
        errorMessage: businessError,
        rawResponse: rawObj,
      };
    }

    if (hasCompleteUpstreamUnits(cards, expectedQty) && !terminalWithoutDelivery && !isPendingStatus) {
      const actualCost =
        firstPositiveCurrencyValue(
          respMap.cost_path ? getByPath(rawObj, respMap.cost_path) : undefined,
          getByPath(rawObj, 'total_deducted'),
          getByPath(rawObj, 'data.total_deducted'),
          getByPath(rawObj, 'data.cost'),
          getByPath(rawObj, 'cost'),
          getByPath(rawObj, 'data.amount'),
          getByPath(rawObj, 'amount')
        ) ?? 0;
      return {
        status: 'succeeded',
        upstreamOrderNo: upOrderNo,
        ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
        cards,
        actualCost,
        errorMessage: '',
        rawResponse: rawObj,
      };
    }
    if (cards.length === 0 && terminalWithoutDelivery) {
      return {
        status: 'failed',
        upstreamOrderNo: upOrderNo,
        ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
        cards: [],
        actualCost: 0,
        errorMessage: String(
          (respMap.error_path ? getByPath(rawObj, respMap.error_path) : undefined) ??
            getByPath(rawObj, 'msg') ??
            getByPath(rawObj, 'message') ??
            getByPath(rawObj, 'error') ??
            `上游订单状态：${st}`
        ),
        rawResponse: rawObj,
      };
    }
    const trimmedCards = cards.map((c) => c.trim()).filter(Boolean);
    const hasIntraBatchDup =
      !terminalWithoutDelivery &&
      !isPendingStatus &&
      trimmedCards.length === expectedQty &&
      new Set(trimmedCards).size < expectedQty;
    const pendingError =
      terminalWithoutDelivery && cards.length > 0
        ? `上游查单返回终态失败（${st}）但附带凭证，已拦截交付待人工核对`
        : cards.length > 0 && !hasCompleteUpstreamUnits(cards, expectedQty)
          ? `上游查单凭证数量或唯一性不满足采购件数（收到 ${cards.length} 件，需 ${expectedQty} 件不同凭证），等待完整回执`
          : '';
    return {
      status: 'pending',
      upstreamOrderNo: upOrderNo,
      ...(echoedOutTradeNo ? { echoedOutTradeNo } : {}),
      cards: hasIntraBatchDup ? cards : [],
      actualCost: 0,
      errorMessage: pendingError,
      rawResponse: rawObj,
    };
  } catch (err) {
    return {
      status: 'pending',
      upstreamOrderNo: params.upstreamOrderNo || '',
      cards: [],
      actualCost: 0,
      errorMessage: err instanceof Error ? err.message : '查单网络失败',
      rawResponse: {},
    };
  }
}
