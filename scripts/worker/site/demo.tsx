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
import { Banner, key, words } from './Banner';
import './demo.css';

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
