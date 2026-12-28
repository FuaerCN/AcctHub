import type React from 'react';
import { useMemo } from 'react';
import type { DocsDict } from '../../i18n/namespaces/docs/zh-CN';
import { ApiDocsSidebar } from './ApiDocsSidebar';
import { ApiEndpointCard, type LiveCallResult } from './ApiEndpointCard';
import { buildEndpoints, buildGroupMeta, type CodeLang, type EndpointSpec } from './api-docs.catalog';

interface ApiDocsCatalogSectionProps {
  dict: DocsDict;
  isSuperAdmin: boolean;
  activeGroup: string;
  onSelectGroup: (group: string) => void;
  codeLang: CodeLang;
  origin: string;
  canLiveDebug: boolean;
  cooldownSec: number;
  copiedId: string | null;
  liveResults: Record<string, LiveCallResult>;
  onCopySnippet: (epId: string, snippet: string) => void;
  onRunLive: (ep: EndpointSpec) => void;
  heroSection: React.ReactNode;
}

export function ApiDocsCatalogSection({
  dict,
  isSuperAdmin,
  activeGroup,
  onSelectGroup,
  codeLang,
  origin,
  canLiveDebug,
  cooldownSec,
  copiedId,
  liveResults,
  onCopySnippet,
  onRunLive,
  heroSection,
}: ApiDocsCatalogSectionProps) {
  const groupMeta = useMemo(() => buildGroupMeta(dict), [dict]);
  const endpoints = useMemo(() => buildEndpoints(dict), [dict]);
  const allowedGroups = useMemo(
    () => groupMeta.filter((g) => g.id !== 'admin' || isSuperAdmin),
    [groupMeta, isSuperAdmin]
  );
  const allowedEndpoints = useMemo(
    () => endpoints.filter((e) => e.group !== 'admin' || isSuperAdmin),
    [endpoints, isSuperAdmin]
  );
  const visibleEndpoints = useMemo(
    () =>
      activeGroup === 'all' ? allowedEndpoints : allowedEndpoints.filter((e) => e.group === activeGroup),
    [activeGroup, allowedEndpoints]
  );

  return (
    <div className="flex flex-col lg:flex-row items-start gap-8">
      <ApiDocsSidebar
        activeGroup={activeGroup}
        allowedGroups={allowedGroups}
        allowedCount={allowedEndpoints.length}
        visibleEndpoints={visibleEndpoints}
        onSelectGroup={onSelectGroup}
      />

      <main className="w-full min-w-0 lg:flex-1 space-y-6 [overflow-wrap:anywhere]">
        {heroSection}
        <div className="space-y-5">
          {visibleEndpoints.map((ep) => (
            <ApiEndpointCard
              key={ep.id}
              ep={ep}
              codeLang={codeLang}
              origin={origin}
              canLiveDebug={canLiveDebug}
              cooldownSec={cooldownSec}
              copiedId={copiedId}
              live={liveResults[ep.id]}
              onCopySnippet={onCopySnippet}
              onRunLive={onRunLive}
            />
          ))}
        </div>
      </main>
    </div>
  );
}
