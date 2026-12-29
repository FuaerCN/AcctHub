import './AuthDialog.css';
import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';

const translations = {
  'zh-CN': {
    authLoginTitle: '欢迎回到 AcctHub',
    authRegisterTitle: '注册 AcctHub 账户',
    authLoginSub: '登录后可使用站内余额、查看订单凭证与管理个人中心',
    authRegisterSub: '本站点账号独立隔离',
    authCloseAria: '关闭弹窗',
    authEmailLabel: '电子邮箱',
    authPassLabel: '密码',
    authLoginBtn: '立即登录',
  },
  'zh-TW': {
    authLoginTitle: '歡迎回到 AcctHub',
    authRegisterTitle: '註冊 AcctHub 帳戶',
    authLoginSub: '登入後可使用站內餘額、查看訂單憑證與管理個人中心',
    authRegisterSub: '本站點帳號獨立隔離',
    authCloseAria: '關閉彈窗',
    authEmailLabel: '電子信箱',
    authPassLabel: '密碼',
    authLoginBtn: '立即登入',
  },
  en: {
    authLoginTitle: 'Welcome back to AcctHub',
    authRegisterTitle: 'Create AcctHub Account',
    authLoginSub: 'Use wallet balance, access credential vault, and manage your reseller store',
    authRegisterSub: 'Accounts are isolated per site',
    authCloseAria: 'Close dialog',
    authEmailLabel: 'Email Address',
    authPassLabel: 'Password',
    authLoginBtn: 'Sign In',
  },
  ja: {
    authLoginTitle: 'AcctHub へようこそ',
    authRegisterTitle: 'AcctHub アカウント登録',
    authLoginSub: 'ログインして残高決済、購入履歴確認、パートナー店舗管理をご利用いただけます',
    authRegisterSub: 'アカウントはサイトごとに独立して管理されます',
    authCloseAria: '閉じる',
    authEmailLabel: 'メールアドレス',
    authPassLabel: 'パスワード',
    authLoginBtn: 'ログイン',
  },
  ko: {
    authLoginTitle: 'AcctHub 로그인',
    authRegisterTitle: 'AcctHub 회원가입',
    authLoginSub: '로그인하여 지갑 잔액 결제, 발급 내역 및 파트너 스토어를 관리하세요',
    authRegisterSub: '계정은 사이트별로 독립적으로 관리됩니다',
    authCloseAria: '팝업 닫기',
    authEmailLabel: '이메일 주소',
    authPassLabel: '비밀번호',
    authLoginBtn: '로그인하기',
  },
};
export const authCopy = (lang: string) => translations[lang as keyof typeof translations] ?? translations.en;
export function AuthDialog({
  lang,
  register = false,
  show = false,
  busy,
  children,
}: {
  lang: string;
  register?: boolean;
  show?: boolean;
  busy: boolean;
  children: ReactNode;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (show) modal.current?.showModal();
  }, [show]);
  const m = authCopy(lang);
  return (
    <dialog
      ref={modal}
      id="access"
      className="classic acct-dialog"
      aria-labelledby="auth-dialog-title"
      aria-describedby="auth-dialog-description"
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
    >
      <div className="p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="auth-dialog-title" className="font-editorial text-2xl font-semibold">
              {register ? m.authRegisterTitle : m.authLoginTitle}
            </h2>
            <p
              id="auth-dialog-description"
              className="text-xs mt-1"
              style={{ color: 'var(--ink-secondary)' }}
            >
              {register ? m.authRegisterSub : m.authLoginSub}
            </p>
          </div>
          <button
            type="button"
            onClick={() => modal.current?.close()}
            disabled={busy}
            data-close-access=""
            className="w-8 h-8 shrink-0 rounded-full inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
            aria-label={m.authCloseAria}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
