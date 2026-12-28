import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import { AuthDialog, authCopy } from '../../../apps/web/AuthDialog';
import type { Access } from '../../../apps/web/auth';
import { Notice, ProductRow, TagNames } from '../../../apps/web/Catalog';
import { post } from '../../../apps/web/fields';
import { App } from '../../../apps/web/main';
import { FilterOffers } from '../../../apps/web/PublicShop';
import { api, issue } from '../../../apps/web/shop';
import { products } from '../products';
import { AuthDemoShortcuts } from './AuthDemoShortcuts';
import './demo.css';

const words: Record<string, string[]> = {
  'zh-CN': [
    '模拟账号登录',
    '买家',
    '商家管理员',
    '分销商',
    '每个标签页独立体验，切换账号可查看同一店铺。',
    '演示环境 · 模拟支付与购买，管理功能以查看为主。请勿输入真实资料。',
    '重置演示',
    '重置后将进入全新的演示店铺，继续吗？',
    '每人 ¥50.00 模拟余额 · 每日 UTC 00:00 自动重置',
  ],
  'zh-TW': [
    '模擬帳號登入',
    '買家',
    '商家管理員',
    '分銷商',
    '每個分頁獨立體驗，切換帳號可查看同一店鋪。',
    '示範環境 · 模擬付款與購買，管理功能以檢視為主。請勿輸入真實資料。',
    '重設示範',
    '重設後將進入新的示範店鋪，繼續嗎？',
    '每人 ¥50.00 模擬餘額 · 每日 UTC 00:00 重設',
  ],
  en: [
    'Sign in with a demo account',
    'Buyer',
    'Store admin',
    'Reseller',
    'Each tab has its own shop. Switch accounts to see the same shop.',
    'Demo · Use test funds only. Management is mostly read-only. Do not enter personal data.',
    'Reset demo',
    'Start over with a new demo shop?',
    '¥50.00 test funds per account · Resets daily at 00:00 UTC',
  ],
  ja: [
    'デモアカウントでログイン',
    '購入者',
    '店舗管理者',
    '販売代理店',
    'タブごとに店舗が分かれ、同じタブで役割を切り替えられます。',
    'デモ環境 · テスト残高のみ使用。管理は主に閲覧用です。実際の個人情報は入力しないでください。',
    'デモをリセット',
    '新しいデモ店舗に切り替えますか？',
    '各アカウントにテスト残高 ¥50.00 · 毎日 UTC 00:00 にリセット',
  ],
  ko: [
    '데모 계정 로그인',
    '구매자',
    '매장 관리자',
    '리셀러',
    '탭마다 독립된 매장을 사용하며 같은 탭에서 계정을 전환할 수 있습니다.',
    '데모 환경 · 테스트 잔액만 사용합니다. 관리 기능은 주로 조회 전용입니다. 실제 정보를 입력하지 마세요.',
    '데모 초기화',
    '새 데모 매장으로 전환할까요?',
    '계정당 테스트 잔액 ¥50.00 · 매일 UTC 00:00 초기화',
  ],
};
const key = 'accthub.demo.seed';
function seed() {
  let value = sessionStorage.getItem(key);
  if (!value) {
    value = (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
    sessionStorage.setItem(key, value);
  }
  return value;
}
const Login: typeof Access = ({ lang = 'zh-CN', t, enter }) => {
  const w = words[lang] ?? words.en;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [account, choose] = useState('member');
  const copy = authCopy(lang);
  async function login(role: string) {
    if (busy) return;
    choose(role);
    setBusy(true);
    setError('');
    try {
      const { token } = await api(
        z.object({ token: z.string().length(64) }),
        '',
        '/demo/login',
        post({ seed: seed(), role })
      );
      enter(token);
    } catch (e) {
      setError(t[issue(e instanceof Error ? e : new Error())]);
      setBusy(false);
    }
  }
  return (
    <main className="market">
      <Notice>{w[5]}</Notice>
      <FilterOffers t={t} items={products}>
        {(items) =>
          items.map((item) => (
            <ProductRow
              key={item.sku}
              t={t}
              item={item}
              buy={() => document.querySelector<HTMLDialogElement>('#access')?.showModal()}
            />
          ))
        }
      </FilterOffers>
      <AuthDialog lang={lang} busy={busy}>
        <AuthDemoShortcuts
          busy={busy}
          isSubAgentSite={false}
          lang={lang}
          onQuickFill={(role) => void login(role)}
        />
        <form
          className="auth-fields"
          onSubmit={(e) => {
            e.preventDefault();
            void login(account);
          }}
        >
          <label>
            {copy.authEmailLabel}
            <input
              readOnly
              autoComplete="off"
              className="acct-input"
              value={`${account === 'agent' ? 'demo' : account}@accthub.dev`}
            />
          </label>
          <label>
            {copy.authPassLabel}
            <input readOnly type="password" autoComplete="off" className="acct-input" value="••••••••••••" />
          </label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" disabled={busy} id="auth-submit">
            {busy ? t.busy : copy.authLoginBtn}
          </button>
          <p className="text-xs text-center">{w[8]}</p>
        </form>
      </AuthDialog>
    </main>
  );
};
const labels: Record<string, string[]> = {
  'zh-CN': [
    '模拟充值',
    '已到账',
    '每种渠道可体验一次，不会扣款。',
    '兑换 ¥10',
    '切换买家和分销商参加同一场双人团。',
    '重试',
  ],
  'zh-TW': [
    '模擬儲值',
    '已入帳',
    '每種管道可體驗一次，不會扣款。',
    '兌換 ¥10',
    '切換買家與分銷商參加同一場雙人團。',
    '重試',
  ],
  en: [
    'Test top-up',
    'Credited',
    'Once per channel. No real charge.',
    'Redeem ¥10',
    'Join the same group as buyer and reseller to complete it.',
    'Retry',
  ],
  ja: [
    '模擬入金',
    '入金済み',
    '各決済方法につき1回。実際の請求はありません。',
    '¥10 を引き換える',
    '購入者と販売代理店を切り替えて同じグループに参加してください。',
    '再試行',
  ],
  ko: [
    '모의 충전',
    '충전 완료',
    '결제 수단별 1회이며 실제 결제되지 않습니다.',
    '¥10 교환',
    '구매자와 리셀러로 전환해 같은 공동구매에 참여하세요.',
    '재시도',
  ],
};
const register = z.object({ paid: z.array(z.string()), code: z.string().nullable() });
function Cashier({ session, lang }: { session: string; lang: string }) {
  const [title, paid, hint, redeem, group, retry] = labels[lang] ?? labels.en;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['store', 'demo-cashier'],
    queryFn: ({ signal }) => api(register, session, '/demo/cashier', { signal }),
    retry: false,
  });
  const pay = useMutation({
    mutationFn: async (channel: string) => {
      if (channel === 'voucher')
        await api(z.object({ cents: z.string() }), session, '/redeem', post({ code: query.data?.code }));
      else await api(register, session, '/demo/cashier', post({ provider: channel }));
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ['store'] });
    },
  });
  return (
    <section className="demo-cashier">
      <strong>{title} · ¥20</strong> {hint}
      <div>
        {['Stripe', 'Alipay', 'Epay', 'USDT'].map((channel) => {
          const done = query.data?.paid.includes(channel);
          return (
            <button
              id={`demo-${channel}`}
              type="button"
              key={channel}
              disabled={!query.data || pay.isPending || done}
              onClick={() => pay.mutate(channel)}
            >
              {channel}
              {done ? ` ✓ ${paid}` : ''}
            </button>
          );
        })}
        {query.data?.code && (
          <>
            <code>{query.data.code}</code>
            <button
              id="demo-voucher"
              type="button"
              disabled={pay.isPending}
              onClick={() => pay.mutate('voucher')}
            >
              {redeem}
            </button>
          </>
        )}
        {query.error && (
          <button type="button" onClick={() => void query.refetch()}>
            {retry}
          </button>
        )}
        {pay.error && <span role="alert">{retry}</span>}
      </div>
      <small>{group}</small>
    </section>
  );
}

function Banner({ lang, session, exit }: { lang: string; session: string; exit: () => void }) {
  const w = words[lang] ?? words.en;
  if (!session) return null;
  async function reset() {
    if (!window.confirm(w[7])) return;
    if (session)
      await api(z.object({ ok: z.boolean() }), session, '/auth/logout', { method: 'POST' }).catch(
        () => undefined
      );
    sessionStorage.removeItem(key);
    exit();
  }
  return (
    <details className="demo-banner">
      <summary>
        {w[0]} · {labels[lang]?.[0]} <span>⌄</span>
      </summary>
      <span>{w[5]}</span>
      <button type="button" className="plain" id="demo-reset" onClick={() => void reset()}>
        {w[6]}
      </button>
      {session && <Cashier key={session} lang={lang} session={session} />}
    </details>
  );
}
const names: Record<string, string[]> = {
  成品账号: ['成品帳號', 'Ready Account', 'アカウント', '계정'],
  自动发货: ['自動發貨', 'Auto Delivery', '自動配信', '자동 발송'],
  质保全程: ['全程保障', 'Full Warranty', '全期間保証', '전체 보증'],
  推荐: ['推薦', 'Featured', 'おすすめ', '추천'],
  API中转: ['API 中轉', 'API Relay', 'API 中継', 'API 중계'],
  多模型算力池: ['多模型算力池', 'Multi-model', 'マルチモデル', '멀티 모델'],
  '4K超清': ['4K 超清', '4K UHD', '4K UHD', '4K UHD'],
  独立PIN: ['獨立 PIN', 'Private PIN', '専用 PIN', '개별 PIN'],
  美区独享: ['美區獨享', 'US Region', '米国版', '미국 지역'],
  编程必备: ['程式開發', 'Coding', '開発', '개발'],
  官方充值: ['官方儲值', 'Official Top-up', '公式チャージ', '공식 충전'],
  独立席位: ['獨立席位', 'Private Seat', '専用席', '개별 좌석'],
  音乐: ['音樂', 'Music', '音楽', '음악'],
  视频: ['影片', 'Video', '動画', '동영상'],
  办公: ['辦公', 'Office', '仕事', '업무'],
  设计: ['設計', 'Design', 'デザイン', '디자인'],
};
const translate = (tag: string, lang: string) =>
  names[tag]?.[['zh-TW', 'en', 'ja', 'ko'].indexOf(lang)] ?? tag;
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <TagNames.Provider value={translate}>
        <App login={Login} banner={Banner} />
      </TagNames.Provider>
    </React.StrictMode>
  );
