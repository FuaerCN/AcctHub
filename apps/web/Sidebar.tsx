import './Portal.css';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type React from 'react';
import { useState } from 'react';

const labels = {
  'zh-CN': {
    sidebarExpand: '展开侧栏',
    sidebarCollapse: '收起侧栏',
    sidebarTitle: '运营总控后台',
    sidebarNavAria: '运营总控侧边导航',
  },
  'zh-TW': {
    sidebarExpand: '展開側欄',
    sidebarCollapse: '收合側欄',
    sidebarTitle: '營運總控後台',
    sidebarNavAria: '營運總控側邊導覽',
  },
  en: {
    sidebarExpand: 'Expand sidebar',
    sidebarCollapse: 'Collapse sidebar',
    sidebarTitle: 'Admin Console',
    sidebarNavAria: 'Admin console navigation',
  },
  ja: {
    sidebarExpand: 'サイドバーを展開',
    sidebarCollapse: 'サイドバーを折りたたむ',
    sidebarTitle: '運営管理コンソール',
    sidebarNavAria: '管理コンソールサイドナビゲーション',
  },
  ko: {
    sidebarExpand: '사이드바 펼치기',
    sidebarCollapse: '사이드바 접기',
    sidebarTitle: '운영 총괄 콘솔',
    sidebarNavAria: '운영 콘솔 사이드 내비게이션',
  },
};
type Entry<T> = {
  id: T;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  badge?: number;
  badgeTone?: 'danger';
  control?: string;
};
export function Sidebar<T extends string>({
  lang,
  title,
  eyebrow = 'ADMIN CONSOLE',
  navGroups,
  activeTab,
  onSelectTab,
}: {
  lang: string;
  title?: string;
  eyebrow?: string;
  navGroups: { groupLabel: string; items: Entry<T>[] }[];
  activeTab: T;
  onSelectTab: (tab: T) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const ac = labels[lang as keyof typeof labels] ?? labels.en;
  const onToggleCollapse = () => setCollapsed(!collapsed);
  const renderNav = () => {
    const isCollapsed = collapsed;
    return (
      <nav className="space-y-3" aria-label={ac.sidebarNavAria}>
        {navGroups.map((grp, gIdx) => (
          <div key={grp.groupLabel} className="space-y-1">
            <div className="h-5 px-2.5 flex items-center relative overflow-hidden">
              <span
                className={`text-[10.5px] font-semibold uppercase tracking-wider whitespace-nowrap transition-opacity duration-150 ${
                  isCollapsed ? 'opacity-0 pointer-events-none' : 'opacity-100'
                }`}
                style={{ color: 'var(--ink-muted)' }}
              >
                {grp.groupLabel}
              </span>
              {gIdx > 0 && (
                <span
                  aria-hidden="true"
                  className={`absolute left-2.5 w-4 h-px transition-opacity duration-150 ${
                    isCollapsed ? 'opacity-100' : 'opacity-0 pointer-events-none'
                  }`}
                  style={{ backgroundColor: 'var(--border-strong)' }}
                />
              )}
            </div>
            {grp.items.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              const hasBadge = Boolean(item.badge && item.badge > 0);
              return (
                <button
                  key={item.id}
                  id={item.control}
                  aria-pressed={active}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  aria-label={isCollapsed ? item.label : undefined}
                  title={isCollapsed ? item.label : undefined}
                  onClick={() => {
                    onSelectTab(item.id);
                  }}
                  className="w-full h-9 px-2.5 flex items-center rounded-xl text-xs font-medium transition-colors cursor-pointer overflow-hidden"
                  style={{
                    backgroundColor: active ? 'var(--accent)' : 'transparent',
                    color: active ? '#FAF9F5' : 'var(--ink-secondary)',
                  }}
                >
                  <span className="relative shrink-0 inline-flex items-center justify-center w-4 h-4">
                    <Icon className="w-4 h-4" />
                    {isCollapsed && hasBadge && (
                      <span
                        className="absolute -top-1 -right-1 w-2 h-2 rounded-full"
                        style={{
                          backgroundColor: active
                            ? '#FAF9F5'
                            : item.badgeTone === 'danger'
                              ? 'var(--danger)'
                              : 'var(--warning)',
                        }}
                      />
                    )}
                  </span>
                  <span
                    className={`ml-2.5 flex-1 text-left truncate whitespace-nowrap transition-opacity duration-150 ${
                      isCollapsed ? 'opacity-0 pointer-events-none' : 'opacity-100'
                    }`}
                  >
                    {item.label}
                  </span>
                  {hasBadge && (
                    <span
                      className={`ml-1.5 text-[10.5px] font-mono-num font-semibold px-1.5 py-0.5 rounded-full leading-none shrink-0 transition-opacity duration-150 ${
                        isCollapsed ? 'opacity-0 pointer-events-none' : 'opacity-100'
                      }`}
                      style={{
                        backgroundColor: active
                          ? 'rgba(255,255,255,0.22)'
                          : item.badgeTone === 'danger'
                            ? 'var(--danger-soft)'
                            : 'var(--warning-soft)',
                        color: active
                          ? '#FAF9F5'
                          : item.badgeTone === 'danger'
                            ? 'var(--danger)'
                            : 'var(--warning)',
                      }}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </nav>
    );
  };
  return (
    <div className="classic console-nav">
      {' '}
      <aside
        className={`flex flex-col paper-card rounded-2xl p-3 sticky top-[81px] max-h-[calc(100dvh-97px)] shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${
          collapsed ? 'w-[62px]' : 'w-[236px]'
        }`}
      >
        <div
          className="h-11 pb-2.5 mb-2.5 border-b flex items-center overflow-hidden shrink-0"
          style={{ borderColor: 'var(--border-color)' }}
        >
          <button
            type="button"
            onClick={onToggleCollapse}
            className="w-9 h-9 rounded-xl inline-flex items-center justify-center shrink-0 cursor-pointer hover:bg-black/5 transition-colors"
            style={{ color: 'var(--ink-secondary)' }}
            title={collapsed ? ac.sidebarExpand : ac.sidebarCollapse}
            aria-label={collapsed ? ac.sidebarExpand : ac.sidebarCollapse}
          >
            {collapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>
          <div
            className={`ml-2 min-w-0 whitespace-nowrap transition-opacity duration-150 ${
              collapsed ? 'opacity-0 pointer-events-none' : 'opacity-100'
            }`}
          >
            <div
              className="text-[10px] font-mono-num uppercase tracking-widest leading-tight"
              style={{ color: 'var(--accent)' }}
            >
              {eyebrow}
            </div>
            <div className="font-editorial text-sm font-semibold leading-tight mt-0.5 truncate max-w-[155px]">
              {title || ac.sidebarTitle}
            </div>
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">{renderNav()}</div>
      </aside>
    </div>
  );
}
