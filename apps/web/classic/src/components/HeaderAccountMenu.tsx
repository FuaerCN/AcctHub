/**
 * 顶部导航栏右侧登录账户胶囊与下拉菜单
 */

import { ChevronDown, LogOut, ReceiptText, ShieldCheck, Store, Wallet } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useI18n } from '../i18n';
import { fundsText } from '../i18n/funds';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import { prefetchAccountRoute } from '../lib/routePrefetch';
import type { UserProfile } from '../types';

interface HeaderAccountMenuProps {
  user: UserProfile;
  isAdmin: boolean;
  showBackendEntry: boolean;
  onOpenBackend: () => void;
  onLogout: () => void;
}

const MENU_ACTION_CLS =
  'w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium cursor-pointer text-left transition-colors text-[var(--ink-primary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent)]';

export function HeaderAccountMenu({
  user,
  isAdmin,
  showBackendEntry,
  onOpenBackend,
  onLogout,
}: HeaderAccountMenuProps) {
  const { messages: t, locale } = useI18n();
  const funds = fundsText[locale];
  const m = useCommonModalsI18n();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenuOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
      );
      if (items.length === 0) return;
      e.preventDefault();
      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Home') {
        items[0].focus();
      } else if (e.key === 'End') {
        items[items.length - 1].focus();
      } else if (e.key === 'ArrowDown') {
        items[(idx + 1) % items.length].focus();
      } else {
        items[(idx - 1 + items.length) % items.length].focus();
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget && !menuRef.current?.contains(e.relatedTarget as Node)) {
        setMenuOpen(false);
      }
    };
    const menuEl = menuRef.current;
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    menuEl?.addEventListener('focusout', onFocusOut);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
      menuEl?.removeEventListener('focusout', onFocusOut);
    };
  }, [menuOpen]);

  const accountMenuItems: Array<{ label: string; to?: string; onClick?: () => void; icon: typeof Wallet }> = [
    { label: m.hdrEnterAccount, to: '/account/home', icon: Wallet },
    { label: m.hdrMyOrders, to: '/account/orders', icon: ReceiptText },
    ...(showBackendEntry
      ? [
          {
            label: isAdmin ? m.hdrEnterAdmin : m.hdrAgentOpsShort,
            onClick: onOpenBackend,
            icon: isAdmin ? ShieldCheck : Store,
          },
        ]
      : []),
  ];

  return (
    <div className="relative shrink-0" ref={menuRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-controls="acct-header-account-menu"
        onPointerEnter={prefetchAccountRoute}
        onFocus={prefetchAccountRoute}
        onClick={() => setMenuOpen((o) => !o)}
        onKeyDown={(e) => {
          if (!menuOpen && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setMenuOpen(true);
              requestAnimationFrame(() => {
                menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
              });
            }
          }
        }}
        className="h-9 flex items-center gap-2 pl-1.5 pr-3 rounded-full border cursor-pointer transition-colors whitespace-nowrap"
        style={{
          borderColor: 'var(--border-color)',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        <span
          className="w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-semibold shrink-0"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          {user.display_name.slice(0, 1).toUpperCase()}
        </span>
        <div className="text-left leading-none hidden sm:block">
          <div className="text-[12px] font-semibold max-w-[92px] truncate">{user.display_name}</div>
          <div className="text-[10.5px] font-mono-num mt-0.5" style={{ color: 'var(--success)' }}>
            ¥{user.balance.toFixed(2)}
          </div>
        </div>
        <ChevronDown className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--ink-muted)' }} />
      </button>

      {menuOpen && (
        <div
          id="acct-header-account-menu"
          role="menu"
          aria-label={user.display_name}
          className="absolute right-0 mt-2 w-56 rounded-2xl p-2 paper-card z-50"
          style={{ borderColor: 'var(--border-strong)' }}
        >
          <div className="px-3 py-2 border-b mb-1" style={{ borderColor: 'var(--border-color)' }}>
            <div className="text-xs font-semibold truncate">{user.email}</div>
            <div className="flex items-center justify-between mt-1">
              <span className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
                {user.role === 'admin'
                  ? m.hdrRoleAdmin
                  : user.role === 'agent'
                    ? m.hdrRoleAgent
                    : m.hdrRoleMember}
              </span>
              <span className="text-xs font-mono-num font-semibold" style={{ color: 'var(--success)' }}>
                ¥{user.balance.toFixed(2)}
              </span>
            </div>
            {user.hold && (
              <div className="mt-2 text-xs break-words space-y-1" style={{ color: 'var(--ink-muted)' }}>
                <p>
                  {funds[2]} · ¥{user.hold.wallet.toFixed(2)} · {funds[3]} ¥{user.hold.promo.toFixed(2)}
                </p>
                <p>{user.hold.title}</p>
                <p className="break-all">{user.hold.id}</p>
                <p>{funds[4]}</p>
              </div>
            )}
          </div>
          {accountMenuItems.map((item) => {
            const ItemIcon = item.icon;
            return (
              <button
                key={item.label}
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  if (item.onClick) item.onClick();
                  else if (item.to) navigate(item.to);
                }}
                className={`${MENU_ACTION_CLS} mt-1 first:mt-0`}
              >
                <ItemIcon className="w-3.5 h-3.5" aria-hidden="true" />
                {item.label}
              </button>
            );
          })}
          <hr className="my-1 border-0 border-t" style={{ borderColor: 'var(--border-color)' }} />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onLogout();
            }}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-medium cursor-pointer text-left transition-colors text-[var(--danger)] hover:bg-[var(--danger-soft)]"
          >
            <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
            {t.logout}
          </button>
        </div>
      )}
    </div>
  );
}
