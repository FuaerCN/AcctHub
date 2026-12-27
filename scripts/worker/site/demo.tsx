import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { z } from 'zod';
import type { Access } from '../../../apps/web/auth';
import { post } from '../../../apps/web/fields';
import { App } from '../../../apps/web/main';
import { api, issue } from '../../../apps/web/shop';
import './demo.css';

const words: Record<string, string[]> = {
  'zh-CN': [
    '模拟账号登录',
    '买家',
    '商家管理员',
    '分销商',
    '每个标签页独立体验，切换账号可查看同一店铺。',
    '演示环境 · 仅模拟余额购买，管理功能以查看为主。请勿输入真实资料。',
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
    '示範環境 · 僅模擬餘額購買，管理功能以檢視為主。請勿輸入真實資料。',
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
  async function login(role: string) {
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
    <main className="demo-login">
      <section>
        <small>ACCTHUB / DEMO</small>
        <h1>{w[0]}</h1>
        <p>{w[4]}</p>
        {['member', 'admin', 'agent'].map((role, i) => (
          <button
            type="button"
            key={role}
            id={`demo-${role}`}
            disabled={busy}
            onClick={() => void login(role)}
          >
            <strong>{w[i + 1]}</strong>
            <span>{role}@example.invalid →</span>
          </button>
        ))}
        <p>{busy ? t.busy : w[8]}</p>
        {error && <p role="alert">{error}</p>}
      </section>
    </main>
  );
};
function Banner({ lang, session, exit }: { lang: string; session: string; exit: () => void }) {
  const w = words[lang] ?? words.en;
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
    <aside className="demo-banner">
      <span>{w[5]}</span>
      <button type="button" className="plain" id="demo-reset" onClick={() => void reset()}>
        {w[6]}
      </button>
    </aside>
  );
}
const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <React.StrictMode>
      <App login={Login} banner={Banner} />
    </React.StrictMode>
  );
