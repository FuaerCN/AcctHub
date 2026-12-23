/**
 * 站点消息、横幅、弹窗与直属下级通知管理中心（同时支持总控与代理分站）
 */

import { BellRing, BookOpen, Loader2, Megaphone, Newspaper, Users } from 'lucide-react';
import type React from 'react';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { fmt } from '../../i18n';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminNoticeI18n } from '../../i18n/namespaces/admin-notice';
import { useUpdateAdminSettingsMutation } from '../../queries/admin.queries';
import {
  useCreateAdminAnnouncementMutation,
  useDeleteAdminAnnouncementMutation,
  useDeleteAdminDownlinePopupHistoryMutation,
  useUpdateAdminAnnouncementMutation,
} from '../../queries/admin-ops.queries';
import {
  useAgentHelpQuery,
  useCreateAgentAnnouncementMutation,
  useDeleteAgentAnnouncementMutation,
  useDeleteAgentDownlinePopupHistoryMutation,
  useUpdateAgentAnnouncementMutation,
  useUpdateAgentNoticeSettingsMutation,
} from '../../queries/agent-ops.queries';
import type { Announcement } from '../../types';
import type { HelpArticleRow } from '../admin/AdminHelpTab';
import { NoticeTickerSection } from './NoticeTickerSection';

const preloadNoticePopup = () => import('./NoticePopupSection');
const preloadNoticeList = () => import('./NoticeListSection');
const preloadNoticeDownlines = () => import('./NoticeDownlinesSection');
const preloadAdminHelp = () => import('../admin/AdminHelpTab');
const preloadWelcomePopup = () => import('../../components/WelcomePopupModal');

const NoticePopupSection = lazy(() => preloadNoticePopup().then((m) => ({ default: m.NoticePopupSection })));
const NoticeListSection = lazy(() => preloadNoticeList().then((m) => ({ default: m.NoticeListSection })));
const NoticeDownlinesSection = lazy(() =>
  preloadNoticeDownlines().then((m) => ({ default: m.NoticeDownlinesSection }))
);
const AdminHelpTab = lazy(() => preloadAdminHelp().then((m) => ({ default: m.AdminHelpTab })));
const WelcomePopupModal = lazy(() => preloadWelcomePopup().then((m) => ({ default: m.WelcomePopupModal })));

const NOTICE_SETTING_KEYS = [
  'ticker_enabled',
  'ticker_mode',
  'ticker_include_notices',
  'announcement_banner',
  'popup_enabled',
  'popup_frequency',
  'popup_title',
  'popup_content',
  'popup_version',
  'downline_popup_enabled',
  'downline_popup_frequency',
  'downline_popup_title',
  'downline_popup_content',
  'downline_popup_version',
  'downline_popup_history',
] as const;

export type NoticeSubTab = 'ticker' | 'popup' | 'notices' | 'downlines' | 'help';

interface AdminNoticeCenterProps {
  mode?: 'admin' | 'agent';
  initialSubTab?: NoticeSubTab;
  settingsDraft: Record<string, string>;
  setSettingsDraft: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  announcements: Announcement[];
  helpArticles?: HelpArticleRow[];
  onStorefrontUpdated?: () => void;
  showToast: (msg: string) => void;
}

export function AdminNoticeCenter({
  mode = 'admin',
  initialSubTab = 'ticker',
  settingsDraft,
  setSettingsDraft,
  announcements,
  helpArticles,
  onStorefrontUpdated,
  showToast,
}: AdminNoticeCenterProps) {
  const an = useAdminNoticeI18n();
  const aa = useAdminAgentsI18n();
  const [subTab, setSubTab] = useState<NoticeSubTab>(initialSubTab);
  const [previewPopupOpen, setPreviewPopupOpen] = useState(false);
  const [previewDownlinePopup, setPreviewDownlinePopup] = useState<{
    open: boolean;
    title?: string;
    content?: string;
  }>({ open: false });

  const isAgent = mode === 'agent';
  const siteLabel = isAgent ? an.siteLabelAgent : an.siteLabelAdmin;
  const agentHelpQuery = useAgentHelpQuery(isAgent && subTab === 'help');
  const agentHelpArticles: HelpArticleRow[] = agentHelpQuery.data?.items ?? [];

  const updateAdminSettingsMutation = useUpdateAdminSettingsMutation();
  const createAdminAnnouncementMutation = useCreateAdminAnnouncementMutation();
  const updateAdminAnnouncementMutation = useUpdateAdminAnnouncementMutation();
  const deleteAdminAnnouncementMutation = useDeleteAdminAnnouncementMutation();
  const deleteAdminPopupHistoryMutation = useDeleteAdminDownlinePopupHistoryMutation();

  const updateAgentNoticeSettingsMutation = useUpdateAgentNoticeSettingsMutation();
  const createAgentAnnouncementMutation = useCreateAgentAnnouncementMutation();
  const updateAgentAnnouncementMutation = useUpdateAgentAnnouncementMutation();
  const deleteAgentAnnouncementMutation = useDeleteAgentAnnouncementMutation();
  const deleteAgentPopupHistoryMutation = useDeleteAgentDownlinePopupHistoryMutation();

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  const activeHelpArticles = isAgent ? agentHelpArticles : (helpArticles ?? []);

  const storefrontAnnouncements = useMemo(
    () => announcements.filter((a) => (a.audience || 'storefront') === 'storefront'),
    [announcements]
  );
  const downlineAnnouncements = useMemo(
    () => announcements.filter((a) => a.audience === 'direct_downlines'),
    [announcements]
  );

  const persistSettings = async (nextDraft: Record<string, string>, toastMsg: string) => {
    try {
      if (isAgent) {
        await updateAgentNoticeSettingsMutation.mutateAsync(nextDraft);
      } else {
        const noticeOnlyPatch: Record<string, string> = {};
        for (const key of NOTICE_SETTING_KEYS) {
          const val = nextDraft[key];
          if (typeof val === 'string') noticeOnlyPatch[key] = val;
        }
        await updateAdminSettingsMutation.mutateAsync(noticeOnlyPatch);
      }
      onStorefrontUpdated?.();
      showToast(toastMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    }
  };

  const deleteDownlinePopupHistory = async (historyId: string) => {
    if (isAgent) await deleteAgentPopupHistoryMutation.mutateAsync(historyId);
    else await deleteAdminPopupHistoryMutation.mutateAsync(historyId);
  };

  const createAnnouncement = async (payload: {
    title: string;
    content: string;
    level: string;
    audience: 'storefront' | 'direct_downlines';
    is_pinned: boolean;
  }) => {
    if (isAgent) await createAgentAnnouncementMutation.mutateAsync(payload);
    else await createAdminAnnouncementMutation.mutateAsync(payload);
    onStorefrontUpdated?.();
  };

  const updateAnnouncement = async (
    id: number,
    payload: {
      title?: string;
      content?: string;
      level?: string;
      audience?: 'storefront' | 'direct_downlines';
      is_pinned?: boolean;
    }
  ) => {
    if (isAgent) await updateAgentAnnouncementMutation.mutateAsync({ id, payload });
    else await updateAdminAnnouncementMutation.mutateAsync({ id, payload });
    onStorefrontUpdated?.();
  };

  const deleteAnnouncement = async (id: number) => {
    if (isAgent) await deleteAgentAnnouncementMutation.mutateAsync(id);
    else await deleteAdminAnnouncementMutation.mutateAsync(id);
    onStorefrontUpdated?.();
  };

  const tickerEnabled = (settingsDraft.ticker_enabled ?? 'true') !== 'false';
  const popupEnabled = (settingsDraft.popup_enabled ?? (isAgent ? 'false' : 'true')) === 'true';
  const downlinePopupEnabled = settingsDraft.downline_popup_enabled === 'true';

  const subTabs: Array<{
    id: NoticeSubTab;
    title: string;
    subtitle: string;
    statusText: string;
    statusOn: boolean;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    {
      id: 'ticker',
      title: an.cardTickerTitle,
      subtitle: fmt(an.cardTickerDesc, { siteLabel }),
      statusText: tickerEnabled
        ? `${settingsDraft.ticker_mode === 'marquee' ? an.cardTickerModeMarquee : an.cardTickerModeVertical} · ${an.cardStatusOn}`
        : an.cardStatusOff,
      statusOn: tickerEnabled,
      icon: Megaphone,
    },
    {
      id: 'popup',
      title: an.cardPopupTitle,
      subtitle: fmt(an.cardPopupDesc, { siteLabel }),
      statusText: popupEnabled ? an.cardStatusOn : an.cardStatusOff,
      statusOn: popupEnabled,
      icon: BellRing,
    },
    {
      id: 'notices',
      title: an.cardListTitle,
      subtitle: fmt(an.cardListDesc, { siteLabel }),
      statusText: fmt(an.cardListCount, { count: storefrontAnnouncements.length }),
      statusOn: storefrontAnnouncements.length > 0,
      icon: Newspaper,
    },
    {
      id: 'downlines',
      title: an.cardDownlineTitle,
      subtitle: fmt(an.cardDownlineDesc, { siteLabel }),
      statusText: `${downlinePopupEnabled ? an.cardDownlinePopupPrefix : ''}${fmt(an.cardDownlineCount, { count: downlineAnnouncements.length })}`,
      statusOn: downlinePopupEnabled || downlineAnnouncements.length > 0,
      icon: Users,
    },
    {
      id: 'help',
      title: an.cardHelpTitle,
      subtitle: fmt(an.cardHelpDesc, { siteLabel }),
      statusText: fmt(an.cardHelpCount, { count: activeHelpArticles.length }),
      statusOn: activeHelpArticles.length > 0,
      icon: BookOpen,
    },
  ];

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 items-stretch">
        {subTabs.map((item) => {
          const Icon = item.icon;
          const active = subTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onMouseEnter={() => {
                if (item.id === 'popup') void preloadNoticePopup();
                else if (item.id === 'notices') void preloadNoticeList();
                else if (item.id === 'downlines') void preloadNoticeDownlines();
                else if (item.id === 'help') void preloadAdminHelp();
              }}
              onClick={() => setSubTab(item.id)}
              className="paper-card h-full rounded-2xl p-4 text-left cursor-pointer transition-all flex flex-col justify-between gap-2 min-w-0"
              style={{
                borderColor: active ? 'var(--accent)' : 'var(--border-color)',
                boxShadow: active ? 'inset 0 0 0 1px var(--accent)' : 'none',
                backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
              }}
            >
              <div className="flex items-center justify-between gap-2 min-w-0 w-full">
                <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold min-w-0 flex-1">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.title}</span>
                </span>
                <span
                  className="text-[10px] font-medium px-2 py-0.5 rounded-full whitespace-nowrap shrink-0"
                  style={{
                    backgroundColor: item.statusOn ? 'var(--success-soft)' : 'var(--bg-subtle)',
                    color: item.statusOn ? 'var(--success)' : 'var(--ink-muted)',
                  }}
                >
                  {item.statusText}
                </span>
              </div>
              <p
                className="text-[11.5px] leading-relaxed line-clamp-2"
                style={{ color: 'var(--ink-secondary)' }}
              >
                {item.subtitle}
              </p>
            </button>
          );
        })}
      </div>

      {subTab === 'ticker' && (
        <NoticeTickerSection
          siteLabel={siteLabel}
          settingsDraft={settingsDraft}
          setSettingsDraft={setSettingsDraft}
          storefrontAnnouncements={storefrontAnnouncements}
          onSaveSettings={persistSettings}
          onJumpToNotices={() => setSubTab('notices')}
          onPreviewPopup={() => setPreviewPopupOpen(true)}
        />
      )}

      <Suspense
        fallback={
          <div
            className="paper-card rounded-2xl p-10 flex items-center justify-center gap-2 text-xs"
            style={{ color: 'var(--ink-muted)' }}
          >
            <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
          </div>
        }
      >
        {subTab === 'popup' && (
          <NoticePopupSection
            siteLabel={siteLabel}
            popupEnabled={popupEnabled}
            settingsDraft={settingsDraft}
            setSettingsDraft={setSettingsDraft}
            onSaveSettings={persistSettings}
            onPreviewPopup={() => setPreviewPopupOpen(true)}
          />
        )}

        {subTab === 'notices' && (
          <NoticeListSection
            siteLabel={siteLabel}
            announcements={storefrontAnnouncements}
            onCreate={createAnnouncement}
            onUpdate={updateAnnouncement}
            onDelete={deleteAnnouncement}
            showToast={showToast}
          />
        )}

        {subTab === 'downlines' && (
          <NoticeDownlinesSection
            downlinePopupEnabled={downlinePopupEnabled}
            settingsDraft={settingsDraft}
            setSettingsDraft={setSettingsDraft}
            announcements={downlineAnnouncements}
            onSaveSettings={persistSettings}
            onPreviewDownlinePopup={(override) =>
              setPreviewDownlinePopup({
                open: true,
                title: override?.title,
                content: override?.content,
              })
            }
            onDeletePopupHistory={deleteDownlinePopupHistory}
            onCreate={createAnnouncement}
            onUpdate={updateAnnouncement}
            onDelete={deleteAnnouncement}
            showToast={showToast}
          />
        )}

        {subTab === 'help' && (
          <AdminHelpTab
            mode={mode}
            articles={activeHelpArticles}
            onStorefrontUpdated={onStorefrontUpdated}
            showToast={showToast}
          />
        )}
      </Suspense>

      {(previewPopupOpen || previewDownlinePopup.open) && (
        <Suspense fallback={null}>
          {previewPopupOpen && (
            <WelcomePopupModal
              open={previewPopupOpen}
              title={settingsDraft.popup_title || fmt(an.previewPopupDefaultTitle, { siteLabel })}
              content={settingsDraft.popup_content || an.previewPopupDefaultBody}
              badge={fmt(an.previewPopupBadge, { siteLabel })}
              showDismissToday={false}
              onClose={() => setPreviewPopupOpen(false)}
            />
          )}

          {previewDownlinePopup.open && (
            <WelcomePopupModal
              open={previewDownlinePopup.open}
              title={
                previewDownlinePopup.title ??
                (settingsDraft.downline_popup_title || an.previewDownlineDefaultTitle)
              }
              content={
                previewDownlinePopup.content ??
                (settingsDraft.downline_popup_content || an.previewDownlineDefaultBody)
              }
              badge={an.previewDownlineBadge}
              showDismissToday={false}
              onClose={() => setPreviewDownlinePopup({ open: false })}
            />
          )}
        </Suspense>
      )}
    </div>
  );
}
