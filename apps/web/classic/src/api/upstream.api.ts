/**
 * 上游货源对接、选品同步、SKU 路由与采购账本 API 客户端
 */

import type { UpstreamSourceInput } from '../types';
import * as upstream from './upstream-console';

async function unavailable<T>(index: number): Promise<T> {
  return upstream.unsupported(index);
}

export type {
  UpstreamBindingRecord,
  UpstreamExceptionOrderRecord,
  UpstreamFieldMapping,
  UpstreamFilterRules,
  UpstreamItemRecord,
  UpstreamNormalizedPreview,
  UpstreamOrderLedgerRecord,
  UpstreamOrderTemplate,
  UpstreamPricingRules,
  UpstreamResponseMapping,
  UpstreamSourceInput,
  UpstreamSourceRecord,
  UpstreamSyncLogRecord,
} from '../types';

export const upstreamApi = {
  setBudget: upstream.setBudget,
  listSources: () => upstream.directory(),

  createSource: (_payload: UpstreamSourceInput, _creationKey: string) =>
    unavailable<{ id: number; ok: boolean }>(0),

  updateSource: (
    id: number,
    payload: Partial<UpstreamSourceInput> & {
      version?: number;
      clear_api_key?: boolean;
      clear_api_secret?: boolean;
      clear_webhook_secret?: boolean;
      clear_proxy_relay_token?: boolean;
      cached_balance?: number;
    }
  ) => upstream.configure(id, payload),

  deleteSource: (_id: number) => unavailable<{ ok: boolean }>(0),

  testSource: (id: number) => upstream.test(id),

  checkBalance: (id: number) => upstream.balance(id),

  syncSource: (id: number) => upstream.sync(id),

  listItems: (sourceId: number) => upstream.inventory(sourceId),

  updateItem: (
    itemId: number,
    payload: {
      action?: 'collect' | 'ignore' | 'reset_pending';
      target_category_id?: number;
      lock_local_price?: boolean;
      lock_local_content?: boolean;
      fulfillment_mode?: 'upstream_only' | 'local_first';
    }
  ) => upstream.itemAction(itemId, payload.action),

  listBindings: (productId?: number) => upstream.bindings(productId),

  saveBinding: (payload: {
    product_id: number;
    spec_id: string;
    source_id: number;
    upstream_item_id: string;
    upstream_spec_id?: string;
    fulfillment_mode?: 'local_first' | 'upstream_only';
    routing_strategy?: 'priority' | 'lowest_cost';
    priority?: number;
    cached_cost?: number;
    cached_stock?: number;
    is_enabled?: boolean;
  }) => upstream.save(payload),

  updateBinding: (
    bindingId: number,
    productId: number,
    payload: {
      fulfillment_mode?: 'local_first' | 'upstream_only';
      routing_strategy?: 'priority' | 'lowest_cost';
      priority?: number;
      cached_cost?: number;
      cached_stock?: number;
      is_enabled?: boolean;
      reset_circuit?: boolean;
    }
  ) => upstream.modify(bindingId, productId, payload),

  deleteBinding: (bindingId: number, productId: number) => upstream.modify(bindingId, productId),

  pullCards: (bindingId: number, quantity: number) => upstream.pull(bindingId, quantity),

  getLedger: () => upstream.ledger(),

  pollOrder: (upOrderId: number) => upstream.poll(upOrderId),

  retryFailedOrder: (_orderNo: string, _sourceId?: number) =>
    unavailable<{ ok: boolean; status: string; upstream_order_no?: string; message?: string }>(10),

  manualFulfillOrder: (
    _orderNo: string,
    _payload: { cards_text: string; upstream_order_no?: string; upstream_cost?: number }
  ) =>
    unavailable<{ ok: boolean; status: string; mail_status: 'pending' | 'sent' | 'disabled' | 'failed' }>(10),

  refundFailedOrderToBalance: (_orderNo: string, _walletCompensation: boolean) =>
    unavailable<{ ok: boolean; refundedToWallet: boolean; amount: number }>(10),

  replaceTicketViaUpstream: (
    _ticketId: number,
    _payload: { quantity?: number; source_id?: number; note?: string }
  ) =>
    unavailable<{
      ok: boolean;
      status: string;
      mailStatus: string;
      errorMessage: string;
      cards: string[];
      upstreamOrderNo: string;
      upstreamSourceName: string;
      cost: number;
    }>(10),
  retryReplacementEmail: (_ticketId: number) => unavailable<{ mailStatus: string }>(10),
};
