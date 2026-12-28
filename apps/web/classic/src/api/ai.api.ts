/**
 * 总控 AI 文案与商品优化引擎领域 API 客户端
 */

import { z } from 'zod';
import type { AiProvider } from '../../shared/constants/enums';
import { aiConfig, aiResult, call, suggestion } from './connectors';

export type AiProviderType = AiProvider;

export interface AiConfigResponse {
  provider: AiProviderType;
  base_url: string;
  model: string;
  temperature: number;
  system_prompt: string;
  has_api_key: boolean;
  api_key_masked: string;
}

export interface AiOptimizeSuggestion {
  title?: string;
  title_en?: string;
  subtitle?: string;
  subtitle_en?: string;
  tags?: string[];
  summary_markdown?: string;
  detail_markdown?: string;
  risk_notice?: string;
  faq?: Array<{ q: string; a: string }>;
  reasoning?: string;
}

export const aiApi = {
  getConfig: () => call(z.object({ config: aiConfig }), 'ai'),

  updateConfig: (payload: {
    provider?: AiProviderType;
    base_url?: string;
    api_key?: string;
    clear_api_key?: boolean;
    model?: string;
    temperature?: number;
    system_prompt?: string;
  }) => call(z.object({ ok: z.boolean(), config: aiConfig }), 'ai/save', payload),
  testConnection: () => call(aiResult.extend({ reply: z.string() }), 'ai/test', {}),
  optimizeProduct: (payload: {
    scope?: 'all' | 'titles' | 'detail' | 'faq';
    tone?: 'editorial' | 'conversion' | 'technical';
    instruction?: string;
    product: {
      title: string;
      title_en?: string;
      subtitle?: string;
      subtitle_en?: string;
      category_name?: string;
      delivery_type?: string;
      base_price?: number;
      tags?: string[];
      summary_markdown?: string;
      detail_markdown?: string;
      risk_notice?: string;
      faq?: Array<{ q: string; a: string }>;
    };
  }) => call(aiResult.extend({ suggestion }), 'ai/optimize', payload),
};
