import { z } from 'zod';
import { type Navigation, navigation } from '../../../../../packages/contracts/navigation';
import { api } from '../../../shop';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { session } from './orders.api';

interface Snapshot {
  revision: number;
  sections: Navigation;
}
let current: Snapshot | undefined;
subscribeAuthChanges(() => {
  current = undefined;
});
export function rememberNavigation(snapshot: Snapshot) {
  current = snapshot;
}
export function categorySource(id: number) {
  const item = current?.sections.flatMap((g) => g.categories).find((c) => c.id === id);
  if (!item) throw new Error('STALE');
  return item.source;
}
function next(rows: { id: number }[]) {
  return rows.reduce((n, r) => Math.max(n, r.id + 1), 1);
}
function find<T extends { id: number }>(rows: T[], id: number) {
  const row = rows.find((x) => x.id === id);
  if (!row) throw new Error('STALE');
  return row;
}
function reorder(rows: { id: number; sort_order: number }[], ids: number[]) {
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('INVALID');
  ids.forEach((id, index) => {
    find(rows, id).sort_order = index + 1;
  });
}
async function edit(change: (tree: Navigation) => void) {
  if (!current) throw new Error('STALE');
  const before = current,
    auth = getAuthRevision();
  const sections = structuredClone(before.sections);
  change(sections);
  const result = await api(z.object({ ok: z.literal(true) }), session(), '/manage/navigation', {
    method: 'POST',
    body: JSON.stringify({ revision: before.revision, sections: navigation.parse(sections) }),
  });
  if (auth === getAuthRevision() && before === current) current = { revision: before.revision + 1, sections };
  return result;
}
type Label = { name: string; name_en: string; slug: string; sort_order: number };
type Category = Label & { group_id: number; icon: string; badge_text: string; schema_type: string };
export const navigationApi = {
  createGroup: (payload: Label) =>
    edit((groups) => {
      groups.push({ ...payload, id: next(groups), is_active: 1, categories: [] });
    }),
  updateGroup: (
    id: number,
    payload: { name?: string; name_en?: string; sort_order?: number; is_active?: number }
  ) =>
    edit((groups) => {
      Object.assign(find(groups, id), payload);
    }),
  reorderGroups: (ids: number[]) => edit((groups) => reorder(groups, ids)),
  deleteGroup: (id: number) =>
    edit((groups) => {
      const group = find(groups, id);
      if (group.categories.length) throw new Error('CONFLICT');
      groups.splice(groups.indexOf(group), 1);
    }),
  createCategory: ({ group_id, ...payload }: Category) =>
    edit((groups) => {
      const parent = find(groups, group_id);
      parent.categories.push({
        ...payload,
        id: next(groups.flatMap((g) => g.categories)),
        is_active: 1,
        source: crypto.randomUUID(),
      });
    }),
  updateCategory: (id: number, { group_id, ...patch }: Partial<Category>) =>
    edit((groups) => {
      const old = groups.find((g) => g.categories.some((c) => c.id === id));
      if (!old) throw new Error('STALE');
      const cat = find(old.categories, id);
      if (group_id !== undefined && old.id !== group_id) {
        old.categories.splice(old.categories.indexOf(cat), 1);
        find(groups, group_id).categories.push(cat);
      }
      Object.assign(cat, patch);
    }),
  reorderCategories: (ids: number[]) =>
    edit((groups) =>
      reorder(
        groups.flatMap((g) => g.categories),
        ids
      )
    ),
  deleteCategory: (id: number) =>
    edit((groups) => {
      const group = groups.find((g) => g.categories.some((c) => c.id === id));
      if (!group) throw new Error('STALE');
      group.categories = group.categories.filter((c) => c.id !== id);
    }),
};
