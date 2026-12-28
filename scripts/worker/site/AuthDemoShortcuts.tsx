import { Sparkles } from 'lucide-react';

const copy = {
  'zh-CN': {
    authDemoShortcuts: '快速填入内置体验账号：',
    authMemberBtn: '普通会员 (member@accthub.dev)',
    authAgentBtn: '认证代理 (demo@accthub.dev)',
    authAdminBtn: '总管理员 (admin@accthub.dev)',
    authOwnerBtn: '本店站长账号 (demo@accthub.dev)',
    authPreviewShortcuts: '本地预览快捷填入：',
  },
  'zh-TW': {
    authDemoShortcuts: '快速填入內建體驗帳號：',
    authMemberBtn: '一般會員 (member@accthub.dev)',
    authAgentBtn: '認證代理 (demo@accthub.dev)',
    authAdminBtn: '總管理員 (admin@accthub.dev)',
    authOwnerBtn: '本店站長帳號 (demo@accthub.dev)',
    authPreviewShortcuts: '本機預覽快速填入：',
  },
  en: {
    authDemoShortcuts: 'Quick fill demo accounts:',
    authMemberBtn: 'Member (member@accthub.dev)',
    authAgentBtn: 'Partner Agent (demo@accthub.dev)',
    authAdminBtn: 'Super Admin (admin@accthub.dev)',
    authOwnerBtn: 'Store Owner (demo@accthub.dev)',
    authPreviewShortcuts: 'Preview quick fill:',
  },
  ja: {
    authDemoShortcuts: 'デモアカウント自動入力：',
    authMemberBtn: '一般会員 (member@accthub.dev)',
    authAgentBtn: '認定パートナー (demo@accthub.dev)',
    authAdminBtn: '最高管理者 (admin@accthub.dev)',
    authOwnerBtn: '店主アカウント (demo@accthub.dev)',
    authPreviewShortcuts: 'プレビュー用テスト入力：',
  },
  ko: {
    authDemoShortcuts: '데모 계정 빠른 입력:',
    authMemberBtn: '일반 회원 (member@accthub.dev)',
    authAgentBtn: '인증 파트너 (demo@accthub.dev)',
    authAdminBtn: '최고 관리자 (admin@accthub.dev)',
    authOwnerBtn: '점주 계정 (demo@accthub.dev)',
    authPreviewShortcuts: '미리보기 빠른 입력:',
  },
};

interface AuthDemoShortcutsProps {
  isSubAgentSite: boolean;
  tenantSlug?: string | null;
  lang: string;
  busy: boolean;
  onQuickFill: (type: 'member' | 'agent' | 'admin') => void;
}

export function AuthDemoShortcuts({
  isSubAgentSite,
  tenantSlug,
  lang,
  busy,
  onQuickFill,
}: AuthDemoShortcutsProps) {
  const m = copy[lang as keyof typeof copy] ?? copy.en;
  return (
    <div
      className="mt-4 p-3 rounded-xl border text-xs"
      style={{ borderColor: 'var(--border-color)', backgroundColor: 'var(--bg-canvas)' }}
    >
      <div className="flex items-center gap-1.5 font-medium mb-2" style={{ color: 'var(--ink-secondary)' }}>
        <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
        {isSubAgentSite ? m.authPreviewShortcuts : m.authDemoShortcuts}
      </div>
      <div className="flex flex-wrap gap-2">
        {!isSubAgentSite && (
          <button
            type="button"
            id="demo-member"
            disabled={busy}
            onClick={() => onQuickFill('member')}
            className="px-2.5 py-1 rounded-lg border font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            {m.authMemberBtn}
          </button>
        )}
        {(!isSubAgentSite || tenantSlug === 'studio') && (
          <button
            type="button"
            id="demo-agent"
            disabled={busy}
            onClick={() => onQuickFill('agent')}
            className="px-2.5 py-1 rounded-lg border font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            {isSubAgentSite ? m.authOwnerBtn : m.authAgentBtn}
          </button>
        )}
        {!isSubAgentSite && (
          <button
            type="button"
            id="demo-admin"
            disabled={busy}
            onClick={() => onQuickFill('admin')}
            className="px-2.5 py-1 rounded-lg border font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-strong)', backgroundColor: 'var(--bg-surface)' }}
          >
            {m.authAdminBtn}
          </button>
        )}
      </div>
    </div>
  );
}
