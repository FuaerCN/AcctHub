import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { z } from 'zod';
import { type FormAnswers, formDefinition } from '../../packages/contracts/forms.ts';
import { catalog } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import { Bundles } from './Bundles';
import { askDecision } from './decision';
import { type FormHandle, InlineForm } from './Forms';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const sale = z.object({
  form: formDefinition.nullable(),
  id: z.uuid(),
  title: z.string(),
  goal: z.number(),
  joined: z.number(),
  price: z.string(),
  deadline: z.string(),
  available: z.boolean(),
  mine: z.boolean(),
});
const receipt = z.object({ id: z.uuid() });

function Organize({ session, t }: Props) {
  const client = useQueryClient();
  const store = useQuery({
    queryKey: ['store'],
    queryFn: ({ signal }) => api(catalog, session, '/store', { signal }),
  });
  const create = useMutation({
    mutationFn: (form: FormData) =>
      api(
        receipt,
        session,
        '/groups',
        post({
          sku: form.get('sku'),
          goal: Number(form.get('goal')),
          price: amount(form, 'price'),
          deadline: new Date(String(form.get('deadline'))).toISOString(),
        })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['groups'] }),
  });
  return (
    <article>
      <h3>{t.createGroup}</h3>
      <small>{t.groupRules}</small>
      <form
        id="group-form"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          create.mutate(new FormData(form), { onSuccess: () => form.reset() });
        }}
      >
        <label>
          {t.offers}
          <select required name="sku" defaultValue="">
            <option value="" disabled>
              {t.offers}
            </option>
            {store.data?.offers.map((o) => (
              <option key={o.sku} value={o.sku}>
                {o.title} · ¥{formatCny(BigInt(o.price))} · {t.stock} {o.available}
              </option>
            ))}
          </select>
        </label>
        <div className="pair">
          <Amount label={t.groupPrice} name="price" />
          <label>
            {t.goal}
            <input type="number" name="goal" min="2" max="50" defaultValue="2" required />
          </label>
        </div>
        <label>
          {t.deadline}
          <input name="deadline" required type="datetime-local" />
        </label>
        <Notice t={t} result={create} />
        <button type="submit" disabled={create.isPending}>
          {t.createGroup}
        </button>
      </form>
    </article>
  );
}

export function Group(props: Props & { admin: boolean; lang: string }) {
  return (
    <>
      <Groups {...props} />
      <Bundles {...props} />
    </>
  );
}
function Groups({ session, t, admin, lang }: Props & { admin: boolean; lang: string }) {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['groups'],
    queryFn: ({ signal }) => api(z.object({ items: z.array(sale) }), session, '/groups', { signal }),
    refetchInterval:
      import.meta.env.MODE === 'demo' ? false : (query) => (query.state.data?.items.length ? 30000 : false),
  });
  // 其他买家补齐名额或定时任务流团时，立即同步订单和余额。
  const previous = useRef<string[]>([]);
  useEffect(() => {
    if (!list.data) return;
    const current = list.data.items.filter((row) => row.mine).map((row) => row.id);
    if (previous.current.some((id) => !current.includes(id))) {
      void client.invalidateQueries({ queryKey: ['orders'] });
      void client.invalidateQueries({ queryKey: ['store'] });
    }
    previous.current = current;
  }, [client, list.data]);
  const handles = useRef(new Map<string, FormHandle>());
  const answers = useRef<FormAnswers | undefined>(undefined);
  const join = useMutation({
    mutationFn: (row: z.infer<typeof sale>) =>
      api(
        receipt,
        session,
        `/groups/${row.id}/join`,
        post({ expectedCents: row.price, form: answers.current })
      ),
    onSettled: () => {
      answers.current = undefined;
      return Promise.all(
        ['store', 'orders', 'groups'].map((key) => client.invalidateQueries({ queryKey: [key] }))
      );
    },
  });
  if (!admin && !list.error && !list.data?.items.length && !join.error && !join.data) return null;
  return (
    <section>
      <h2>{t.groups}</h2>
      {admin ? <Organize t={t} session={session} /> : <p>{t.groupHint}</p>}
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {join.error && <p role="alert">{t[issue(join.error)]}</p>}
      {join.data && (
        <p role="status">
          {t.joinedGroup} · {join.data.id}
        </p>
      )}
      {list.data?.items.map((row) => (
        <article key={row.id} className="between order">
          <div>
            <b>
              {row.title} · ¥{formatCny(BigInt(row.price))}
            </b>
            <small>
              {row.joined}/{row.goal} · {new Date(row.deadline).toLocaleString(lang)}
            </small>
            {!admin && !row.mine && row.available && row.form && (
              <InlineForm
                ref={(handle) => {
                  if (handle) handles.current.set(row.id, handle);
                  else handles.current.delete(row.id);
                }}
                config={row.form}
                t={t}
                lang={lang}
              />
            )}
          </div>
          {!admin && (
            <button
              type="button"
              disabled={row.mine || !row.available || join.isPending}
              onClick={async () => {
                const form = handles.current.get(row.id)?.capture();
                if (form === false || (row.form && !form)) return;
                if (await askDecision(`${row.title} · ¥${formatCny(BigInt(row.price))}\n${t.groupHint}`)) {
                  answers.current = form;
                  join.mutate(row);
                }
              }}
            >
              {row.mine ? t.joinedGroup : row.available ? t.joinGroup : t.closed}
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
