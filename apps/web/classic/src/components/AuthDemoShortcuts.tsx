import { Sparkles } from 'lucide-react';
import type { useCommonModalsI18n } from '../i18n/namespaces/common-modals';

interface AuthDemoShortcutsProps {
  isSubAgentSite: boolean;
  tenantSlug?: string | null;
  dict: ReturnType<typeof useCommonModalsI18n>;
  onQuickFill: (type: 'member' | 'agent' | 'admin') => void;
}

export function AuthDemoShortcuts({
  isSubAgentSite,
  tenantSlug,
  dict: m,
  onQuickFill,
}: AuthDemoShortcutsProps) {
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
