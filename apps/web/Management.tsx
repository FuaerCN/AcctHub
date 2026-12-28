import {
  Boxes,
  ChartNoAxesCombined,
  FileText,
  Globe,
  KeyRound,
  Newspaper,
  Package,
  Power,
  ReceiptText,
  RefreshCw,
  Settings,
  ShoppingBasket,
  Store,
  Tags,
  Truck,
  Users,
  Webhook,
} from 'lucide-react';
import { Sidebar } from './Sidebar';

const icons = {
  desk: ChartNoAxesCombined,
  operations: ReceiptText,
  products: Package,
  storefront: Store,
  system: Settings,
  catalog: Boxes,
  supply: Package,
  upstream: Truck,
  forms: FileText,
  fulfillment: KeyRound,
  seats: Users,
  sites: Globe,
  content: Newspaper,
  pricing: Tags,
  group: ShoppingBasket,
  trading: Power,
  rotation: RefreshCw,
  hooks: Webhook,
};

import { lazy, Suspense, useState } from 'react';
import type { Person } from './auth';
import { ManageContent } from './Content';
import Forms from './Forms';
import type { Props } from './fields';
import { Group } from './Group';
import { Manage } from './manage';
import { Pricing } from './Pricing';
import { SeatSettings } from './Seats';
import './Management.css';

const Desk = lazy(() => import('./Desk'));
const Supply = lazy(() => import('./Supply'));
const FulfillmentSettings = lazy(() =>
  import('./Fulfillment').then((m) => ({ default: m.FulfillmentSettings }))
);
const Upstream = lazy(() => import('./Upstream').then((m) => ({ default: m.Upstream })));
const Sites = lazy(() => import('./Sites').then((m) => ({ default: m.Sites })));
const Hooks = lazy(() => import('./Hooks').then((m) => ({ default: m.Hooks })));
const Operations = lazy(() => import('./Operations').then((m) => ({ default: m.Operations })));
const Rotation = lazy(() => import('./Rotation').then((m) => ({ default: m.Rotation })));
const Trading = lazy(() => import('./Trading').then((m) => ({ default: m.Trading })));

const groups = {
  products: ['catalog', 'supply', 'upstream', 'forms', 'fulfillment', 'seats'],
  storefront: ['sites', 'content', 'pricing', 'group'],
  system: ['trading', 'rotation', 'hooks'],
} as const;
type GroupName = keyof typeof groups;
type Leaf = (typeof groups)[GroupName][number];
type Page = 'desk' | 'operations' | Leaf;
type Destination = Page | GroupName;
type Options = Props & {
  lang: string;
  duty?: Exclude<Person['duty'], 'support'>;
  onSupport: (id: string) => void;
  onFinance: () => void;
};

function labels(lang: string): Record<Destination, string> {
  const i = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  const w = (...values: [string, string, string, string, string]) => values[i] ?? values[2];
  return {
    desk: w('工作台', '工作臺', 'Dashboard', 'ダッシュボード', '대시보드'),
    operations: w('订单中心', '訂單中心', 'Orders', '注文管理', '주문 관리'),
    products: w('商品与交付', '商品與交付', 'Products & delivery', '商品とお届け', '상품 및 배송'),
    storefront: w('店铺与营销', '商店與行銷', 'Store & promotions', '店舗と販促', '상점 및 마케팅'),
    system: w('系统设置', '系統設定', 'System', 'システム設定', '시스템 설정'),
    catalog: w(
      '商品、兑换码与优惠券',
      '商品、兌換碼與優惠券',
      'Catalog, vouchers & coupons',
      '商品・引換券・クーポン',
      '상품, 교환권 및 쿠폰'
    ),
    supply: w(
      '库存与批量维护',
      '庫存與批次維護',
      'Inventory & bulk updates',
      '在庫と一括編集',
      '재고 및 일괄 관리'
    ),
    upstream: w('上游采购', '上游採購', 'Suppliers', '仕入れ', '공급업체 구매'),
    forms: w('下单表单', '下單表單', 'Order forms', '注文フォーム', '주문 양식'),
    fulfillment: w('交付审核', '交付審核', 'Delivery review', '引き渡し審査', '배송 검토'),
    seats: w(
      '席位与服务期',
      '席位與服務期',
      'Seats & service terms',
      'シートと利用期間',
      '좌석 및 이용 기간'
    ),
    sites: w('站点设置', '站點設定', 'Store settings', 'サイト設定', '사이트 설정'),
    content: w('文章与公告', '文章與公告', 'Articles & news', '記事とお知らせ', '글 및 공지'),
    pricing: w('定价与套餐', '定價與套餐', 'Pricing & bundles', '価格とセット', '가격 및 패키지'),
    group: w('拼团活动', '團購活動', 'Group sales', '共同購入', '공동 구매'),
    trading: w('交易开关', '交易開關', 'Trading controls', '取引の制御', '거래 설정'),
    rotation: w('密钥轮换', '金鑰輪換', 'Key rotation', '鍵のローテーション', '키 교체'),
    hooks: w('事件回调', '事件回呼', 'Webhooks', 'Webhook', '웹훅'),
  };
}

function OwnerPage({ page, options }: { page: Exclude<Page, 'desk' | 'supply'>; options: Options }) {
  const { lang, t, session } = options;
  const props = { lang, t, session };
  switch (page) {
    case 'catalog':
      return <Manage session={session} t={t} />;
    case 'operations':
      return <Operations {...props} />;
    case 'forms':
      return <Forms {...props} />;
    case 'fulfillment':
      return <FulfillmentSettings {...props} />;
    case 'seats':
      return <SeatSettings {...props} />;
    case 'upstream':
      return <Upstream {...props} />;
    case 'sites':
      return <Sites {...props} />;
    case 'content':
      return <ManageContent {...props} />;
    case 'pricing':
      return <Pricing {...props} admin />;
    case 'group':
      return <Group {...props} admin />;
    case 'hooks':
      return <Hooks {...props} />;
    case 'rotation':
      return <Rotation {...props} />;
    case 'trading':
      return <Trading session={session} t={t} />;
  }
}

const categories = ['products', 'storefront', 'system'] as const;
function category(page: Destination) {
  return categories.find((key) => page === key || groups[key].some((value) => value === page));
}

export default function Management(options: Options) {
  const { duty, lang, t, session } = options;
  const [page, setPage] = useState<Destination>(
    duty === 'warehouse' || duty === 'procurement' ? 'supply' : 'desk'
  );
  const words = labels(lang);
  const group = category(page);
  const links: Destination[] =
    duty === 'operations' ? ['desk', 'supply'] : duty ? [] : ['desk', 'operations', ...categories];
  const open = (destination: Destination) => {
    setPage(destination);
    document.getElementById('manage-menu')?.scrollIntoView({ block: 'nearest' });
  };
  function button(value: Destination) {
    const isGroup = categories.some((key) => key === value);
    const selected = value === page || value === group;
    return (
      <button
        type="button"
        key={value}
        id={`manage-${isGroup ? 'group-' : ''}${value}`}
        aria-pressed={selected}
        aria-controls="manage-view"
        onClick={() => open(value)}
      >
        {words[value]}
      </button>
    );
  }
  function content() {
    if (page === 'supply') {
      if (duty === 'finance' || duty === 'audit') return null;
      return <Supply t={t} lang={lang} session={session} duty={duty} />;
    }
    if (page === 'desk') {
      if (duty === 'warehouse' || duty === 'procurement') return null;
      return (
        <Desk
          t={t}
          lang={lang}
          session={session}
          duty={duty}
          onSupport={options.onSupport}
          onFinance={options.onFinance}
          openPage={
            duty === 'operations'
              ? (page) => {
                  if (page === 'supply') open(page);
                }
              : duty
                ? undefined
                : open
          }
        />
      );
    }
    if (duty) return null;
    if (page === 'products' || page === 'storefront' || page === 'system')
      return (
        <>
          <h2>{words[page]}</h2>
          <nav className="manage-choices" aria-label={words[page]}>
            {groups[page].map(button)}
          </nav>
        </>
      );
    return <OwnerPage page={page} options={options} />;
  }
  return (
    <>
      {links.length > 0 && (
        <div id="manage-menu">
          <Sidebar<Destination>
            lang={lang}
            activeTab={page}
            onSelectTab={open}
            navGroups={[
              {
                groupLabel: words.desk,
                items: links.map((value) => ({
                  id: value,
                  label: words[value],
                  icon: icons[value],
                  control: categories.some((k) => k === value) ? `manage-group-${value}` : `manage-${value}`,
                })),
              },
              ...(!duty
                ? categories.map((c) => ({
                    groupLabel: words[c],
                    items: groups[c].map((value) => ({
                      id: value,
                      label: words[value],
                      icon: icons[value],
                      control: page === c ? undefined : `manage-${value}`,
                    })),
                  }))
                : []),
            ]}
          />
        </div>
      )}
      <div id="manage-view">
        <Suspense key={page} fallback={<main role="status">{t.busy}</main>}>
          {page === 'catalog' ? content() : <main>{content()}</main>}
        </Suspense>
      </div>
    </>
  );
}
