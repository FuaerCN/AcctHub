import type { Offer } from '../../packages/contracts/store.ts';

const rows: [string, string, string, number, string[]][] = [
  [
    'ChatGPT Plus 独享成品账号（质保全程｜周号防掉）',
    '热门 AI 订阅/ChatGPT · OpenAI',
    '5580',
    12,
    ['成品账号', '自动发货', '质保全程', '推荐'],
  ],
  [
    'AcctHub 多模型聚合 API 算力池（Claude / GPT / Gemini 一键通用）',
    '算力与 API 中转/多模型聚合 API',
    '3500',
    0,
    ['API中转', '多模型算力池', '自动发货'],
  ],
  [
    'Netflix 4K HDR 全球独立车位（带专属 PIN 码）',
    '流媒体与数字工具/Netflix · Spotify',
    '2490',
    2,
    ['4K超清', '独立PIN', '质保全程'],
  ],
  [
    'Gemini Advanced Pro 1个月美区成品号（含 2TB 空间）',
    '热门 AI 订阅/Gemini · Google',
    '3890',
    10,
    ['美区独享', '成品账号', '自动发货'],
  ],
  [
    'Cursor Pro 开发者编程订阅（稳定高频不限速）',
    '热门 AI 订阅/Cursor & 编程',
    '11800',
    7,
    ['编程必备', '成品账号', '自动发货'],
  ],
  [
    'Claude Pro 官方直充 · 月卡（低风控优选方案）',
    '热门 AI 订阅/Claude 专属',
    '14800',
    8,
    ['官方充值', '推荐', '自动发货'],
  ],
  ['Claude Team 独立席位 · 5 人共享团队', '热门 AI 订阅/Claude 专属', '3990', 3, ['独立席位', '质保全程']],
  ['Midjourney 标准版 · 设计师创作空间', '热门 AI 订阅/设计 & 视频 AI', '2990', 8, ['独立席位', '自动发货']],
  ['Spotify Premium · 个人订阅', '流媒体与数字工具/Netflix · Spotify', '1690', 8, ['音乐', '自动发货']],
  ['YouTube Premium · 月度会员', '流媒体与数字工具/YouTube', '1990', 8, ['视频', '自动发货']],
  ['Notion Plus · 协作空间', '流媒体与数字工具/Notion', '2590', 6, ['办公', '独立席位']],
  ['Studio', '热门 AI 订阅/设计 & 视频 AI', '1290', 6, ['设计', '独立席位']],
  ['Notes', '流媒体与数字工具/Notion', '890', 6, ['办公', '独立席位']],
  [
    'Netflix 4K 家庭组 2 人拼团合租 · 满员自动发车',
    '流媒体与数字工具/Netflix · Spotify',
    '2990',
    6,
    ['2人拼团', '满员发卡', '超时退款'],
  ],
];
const english = [
  'ChatGPT Plus · Dedicated account',
  'AcctHub Unified Multi-Model API Pool',
  'Netflix 4K HDR · Private PIN',
  'Gemini Advanced Pro · 1 month',
  'Cursor Pro · Developer subscription',
  'Claude Pro · Monthly subscription',
  'Claude Team · Individual seat',
  'Midjourney · Standard',
  'Spotify Premium',
  'YouTube Premium',
  'Notion Plus',
  'Studio',
  'Notes',
  'Netflix 4K · Two-person group',
];
const families = [
  'ChatGPT · OpenAI',
  'API',
  'Netflix · Spotify',
  'Gemini · Google',
  'Cursor',
  'Claude',
  'Claude',
  'Design',
  'Netflix · Spotify',
  'YouTube',
  'Notion',
  'Design',
  'Notion',
  'Netflix · Spotify',
];
const labels = {
  en: ['Frontier AI', 'Streaming & Digital', 'API & Compute', 'Test item · No real service is issued'],
  'zh-TW': ['熱門 AI 訂閱', '影音與數位工具', '算力與 API', '模擬商品 · 不提供真實服務'],
  ja: ['AI サービス', '動画とツール', 'API とコンピュート', 'デモ商品 · 実際のサービスは提供されません'],
  ko: ['AI 구독', '미디어 및 도구', 'API 및 컴퓨팅', '테스트 상품 · 실제 서비스는 제공되지 않습니다'],
};
export const products: Offer[] = rows.map(([title, category, price, available, tags], priority) => ({
  title,
  category,
  price,
  available,
  tags,
  priority,
  translations: Object.fromEntries(
    Object.entries(labels).map(([lang, w]) => [
      lang,
      {
        title: english[priority],
        category: [
          w[priority === 1 ? 2 : [2, 8, 9, 10, 12, 13].includes(priority) ? 1 : 0],
          families[priority],
        ].join('/'),
        description: w[3],
      },
    ])
  ),
  kind: 'license',
  featured: priority < 10 || title === 'Studio',
  sku: `c252e15e-849f-4d95-9015-${String(priority + 1).padStart(12, '0')}`,
  description:
    priority === 13
      ? '支持一键开团或加入拼团，2 人满团即刻交付，24 小时未满自动退款。团购价 ¥19.9/人，仅供演示。'
      : [title.split(' ')[0], category, ...tags].join(' · '),
}));
