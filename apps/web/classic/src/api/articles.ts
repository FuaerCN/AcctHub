import { z } from 'zod';
import { api } from '../../../shop';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { key, shop } from './platform';

const fields = z.object({
  category: z.string(),
  sort: z.number(),
  level: z.string(),
  pinned: z.boolean(),
  audience: z.enum(['storefront', 'direct_downlines']),
});
const article = z.object({
  id: z.uuid(),
  kind: z.enum(['help', 'notice']),
  title: z.string(),
  body: z.string(),
  popup: z.boolean(),
  published: z.boolean(),
  version: z.int(),
  presentation: fields.optional(),
  changed_at: z.string().optional(),
});
type Article = z.infer<typeof article>;
type Edit = {
  category?: string;
  sort_order?: number;
  title?: string;
  content?: string;
  level?: string;
  audience?: 'storefront' | 'direct_downlines';
  is_pinned?: boolean;
};
const drafts = new Map<number, Article>();
subscribeAuthChanges(() => drafts.clear());

export async function content(admin = false, signal?: AbortSignal, branchToken?: () => string) {
  const token = branchToken?.();
  const revision = getAuthRevision();
  const slug = admin
    ? ''
    : __ACCTHUB_SANDBOX__
      ? (await api(z.object({ slug: z.string() }), session(), '/auth/me', { signal })).slug
      : await shop();
  const rows = await api(
    z.array(article),
    admin ? (token ?? session()) : '',
    admin ? '/manage/articles' : `/shops/${slug}/articles`,
    { signal }
  );
  if (revision !== getAuthRevision() || token !== branchToken?.()) throw new Error('STALE');
  const data = rows
    .filter((x) => x.published)
    .map((x) => {
      const id = key(`article:${x.id}:${x.version}`);
      if (admin) drafts.set(id, x);
      return {
        id,
        kind: x.kind,
        title: x.title,
        title_en: '',
        content: x.body,
        content_en: '',
        category: x.presentation?.category ?? '',
        sort_order: x.presentation?.sort ?? 0,
        level: x.presentation?.level ?? 'info',
        is_pinned: Number(x.presentation?.pinned ?? x.popup),
        audience: x.presentation?.audience ?? 'storefront',
        created_at: x.changed_at ?? '',
      };
    });
  return {
    help_articles: data.filter((x) => x.kind === 'help').sort((a, b) => a.sort_order - b.sort_order),
    announcements: data.filter((x) => x.kind === 'notice').sort((a, b) => b.is_pinned - a.is_pinned),
  };
}
export async function publish(
  kind: Article['kind'],
  payload: Edit,
  id?: number,
  remove = false,
  token?: string
) {
  const row = id === undefined ? undefined : drafts.get(id);
  if (id !== undefined && row?.kind !== kind) throw new Error('STALE');
  const style = row?.presentation;
  const uuid = row?.id ?? crypto.randomUUID();
  const result = await api(z.object({ ok: z.literal(true) }), token ?? session(), '/manage/articles', {
    method: 'POST',
    body: JSON.stringify({
      id: uuid,
      version: row?.version ?? 0,
      kind,
      title: payload.title ?? row?.title,
      body: payload.content ?? row?.body,
      published: !remove,
      popup: row?.popup ?? false,
      presentation: {
        category: payload.category ?? style?.category,
        sort: payload.sort_order ?? style?.sort,
        level: payload.level ?? style?.level,
        audience: payload.audience ?? style?.audience,
        pinned: payload.is_pinned ?? style?.pinned,
      },
    }),
  });
  return { ...result, id: key(`article:${uuid}:${(row?.version ?? 0) + 1}`) };
}
