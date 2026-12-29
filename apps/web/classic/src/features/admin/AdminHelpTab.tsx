/**
 * 帮助中心富文本教程文章管理面板
 */

import { Pencil, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { RichTextEditor } from '../../components/editor/RichTextEditor';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';
import { useAdminCatalogI18n } from '../../i18n/namespaces/admin-catalog';
import { useAdminOpsI18n } from '../../i18n/namespaces/admin-ops';
import {
  useCreateAdminHelpMutation,
  useDeleteAdminHelpMutation,
  useUpdateAdminHelpMutation,
} from '../../queries/admin-ops.queries';
import {
  useCreateAgentHelpMutation,
  useDeleteAgentHelpMutation,
  useUpdateAgentHelpMutation,
} from '../../queries/agent-ops.queries';

function hasRichTextContent(html: string): boolean {
  return (
    html
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .trim().length > 0
  );
}

export interface HelpArticleRow {
  id: number;
  category: string;
  title: string;
  content: string;
  sort_order: number;
}

interface AdminHelpTabProps {
  mode?: 'admin' | 'agent';
  articles: HelpArticleRow[];
  onStorefrontUpdated?: () => void;
  showToast: (msg: string) => void;
}

export function AdminHelpTab({
  mode = 'admin',
  articles,
  onStorefrontUpdated,
  showToast,
}: AdminHelpTabProps) {
  const ao = useAdminOpsI18n();
  const aa = useAdminAgentsI18n();
  const act = useAdminCatalogI18n();
  const createAdminHelpMutation = useCreateAdminHelpMutation();
  const updateAdminHelpMutation = useUpdateAdminHelpMutation();
  const deleteAdminHelpMutation = useDeleteAdminHelpMutation();
  const createAgentHelpMutation = useCreateAgentHelpMutation();
  const updateAgentHelpMutation = useUpdateAgentHelpMutation();
  const deleteAgentHelpMutation = useDeleteAgentHelpMutation();
  const [editingHelpId, setEditingHelpId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [helpDraft, setHelpDraft] = useState({
    category: ao.helpDefaultEditCat,
    title: '',
    content: '',
    sort_order: 1,
  });
  const [newHelp, setNewHelp] = useState({
    category: ao.helpDefaultNewCat,
    title: '',
    content: '',
    sort_order: 10,
  });

  const isAgent = mode === 'agent';
  const creating = createAdminHelpMutation.isPending || createAgentHelpMutation.isPending;

  const handleUpdate = async (id: number) => {
    if (busyId !== null) return;
    if (!helpDraft.category.trim() || !helpDraft.title.trim() || !hasRichTextContent(helpDraft.content)) {
      showToast(ao.helpNewContentPh);
      return;
    }
    setBusyId(id);
    try {
      if (isAgent) await updateAgentHelpMutation.mutateAsync({ id, payload: helpDraft });
      else await updateAdminHelpMutation.mutateAsync({ id, payload: helpDraft });
      setEditingHelpId(null);
      onStorefrontUpdated?.();
      showToast(ao.helpUpdatedToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (id: number) => {
    if (busyId !== null) return;
    setBusyId(id);
    try {
      if (isAgent) await deleteAgentHelpMutation.mutateAsync(id);
      else await deleteAdminHelpMutation.mutateAsync(id);
      onStorefrontUpdated?.();
      showToast(ao.helpDeletedToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async () => {
    if (creating) return;
    if (!newHelp.category.trim() || !newHelp.title.trim() || !hasRichTextContent(newHelp.content)) {
      showToast(ao.helpNewContentPh);
      return;
    }
    try {
      if (isAgent) await createAgentHelpMutation.mutateAsync(newHelp);
      else await createAdminHelpMutation.mutateAsync(newHelp);
      setNewHelp({ category: ao.helpDefaultNewCat, title: '', content: '', sort_order: 10 });
      onStorefrontUpdated?.();
      showToast(ao.helpCreatedToast);
    } catch (err) {
      showToast(err instanceof Error ? err.message : aa.domActionFailErr);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div className="paper-card rounded-2xl p-6 space-y-3">
        <h2 className="font-editorial text-xl font-semibold">{ao.helpTitle}</h2>
        {articles.map((art) => {
          const isEditing = editingHelpId === art.id;
          return (
            <div
              key={art.id}
              className="p-4 rounded-xl border space-y-2"
              style={{
                borderColor: isEditing ? 'var(--accent)' : 'var(--border-color)',
                backgroundColor: 'var(--bg-canvas)',
              }}
            >
              {isEditing ? (
                <>
                  <div className="grid grid-cols-3 gap-2">
                    <input
                      aria-label={ao.helpCatPh}
                      value={helpDraft.category}
                      onChange={(e) => setHelpDraft({ ...helpDraft, category: e.target.value })}
                      placeholder={ao.helpCatPh}
                      className="acct-input text-xs"
                    />
                    <input
                      aria-label={ao.helpTitlePh}
                      value={helpDraft.title}
                      onChange={(e) => setHelpDraft({ ...helpDraft, title: e.target.value })}
                      placeholder={ao.helpTitlePh}
                      className="acct-input text-xs col-span-2"
                    />
                  </div>
                  <RichTextEditor
                    value={helpDraft.content}
                    onChange={(html) => setHelpDraft({ ...helpDraft, content: html })}
                    minHeight={200}
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setEditingHelpId(null)}
                      className="px-3 py-1 rounded-lg border text-xs cursor-pointer"
                      style={{ borderColor: 'var(--border-color)' }}
                    >
                      {ao.helpCancelBtn}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === art.id}
                      onClick={() => void handleUpdate(art.id)}
                      className="px-3 py-1 rounded-lg text-xs font-medium cursor-pointer disabled:opacity-50"
                      style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
                    >
                      {ao.helpSaveBtn}
                    </button>
                  </div>
                </>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <span
                      className="text-[10.5px] px-2 py-0.5 rounded-full font-medium"
                      style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
                    >
                      {art.category}
                    </span>
                    <div className="text-xs font-semibold mt-1.5">{art.title}</div>
                    <p className="text-xs mt-1 line-clamp-2" style={{ color: 'var(--ink-secondary)' }}>
                      {art.content
                        .replace(/<[^>]+>/g, ' ')
                        .replace(/\s+/g, ' ')
                        .trim()}
                    </p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingHelpId(art.id);
                        setHelpDraft({
                          category: art.category,
                          title: art.title,
                          content: art.content,
                          sort_order: art.sort_order,
                        });
                      }}
                      className="p-1.5 rounded-lg cursor-pointer"
                      style={{ color: 'var(--accent)' }}
                      aria-label={act.catEditBtn}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={busyId === art.id}
                      onClick={() => void handleDelete(art.id)}
                      className="p-1.5 rounded-lg cursor-pointer disabled:opacity-50"
                      style={{ color: 'var(--danger)' }}
                      aria-label={ao.memDeleteBtn}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleCreate();
        }}
        className="paper-card rounded-2xl p-6 space-y-3 self-start"
      >
        <h2 className="font-editorial text-xl font-semibold">{ao.helpCreateTitle}</h2>
        <div className="grid grid-cols-3 gap-2">
          <input
            aria-label={ao.helpNewCatPh}
            required
            placeholder={ao.helpNewCatPh}
            value={newHelp.category}
            onChange={(e) => setNewHelp({ ...newHelp, category: e.target.value })}
            className="acct-input"
          />
          <input
            aria-label={ao.helpNewTitlePh}
            required
            placeholder={ao.helpNewTitlePh}
            value={newHelp.title}
            onChange={(e) => setNewHelp({ ...newHelp, title: e.target.value })}
            className="acct-input col-span-2"
          />
        </div>
        <RichTextEditor
          value={newHelp.content}
          onChange={(html) => setNewHelp({ ...newHelp, content: html })}
          placeholder={ao.helpNewContentPh}
          minHeight={220}
        />
        <button
          type="submit"
          disabled={creating}
          className="px-5 py-2.5 rounded-xl text-xs font-medium cursor-pointer disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        >
          {ao.helpPublishBtn}
        </button>
      </form>
    </div>
  );
}
