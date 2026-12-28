import { useMutation, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import type { Person } from './auth';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const text: Record<string, string[]> = {
  'zh-CN': [
    '代理分店',
    '分店独立核算，余额、佣金、库存和订单均不与父店共享。',
    '使用当前邮箱作为分店管理员，设置与父店不同的密码。',
    '确认开店',
    '登录分店',
    '已达 32 层上限。',
    '请联系管理员配置跨店登录主站。',
    '店铺标识需以小写字母或数字开头，可含短横线，最长 48 位。',
  ],
  'zh-TW': [
    '代理分店',
    '分店獨立核算，餘額、佣金、庫存與訂單均不與母店共用。',
    '目前信箱將作為分店管理員，請設定與母店不同的密碼。',
    '確認開店',
    '登入分店',
    '已達 32 層上限。',
    '請聯絡管理員設定跨店登入主站。',
    '店鋪識別碼以小寫字母或數字開頭，可含連字號，最多 48 位。',
  ],
  en: [
    'Agent stores',
    'Balances, commissions, inventory and orders are separate from the parent store.',
    'Your email becomes the store administrator login. Choose a different password.',
    'Confirm opening',
    'Sign in to store',
    'The 32-level limit has been reached.',
    'Ask the administrator to configure the main sign-in site.',
    'Start with a lowercase letter or digit. Use lowercase letters, digits and hyphens, up to 48 characters.',
  ],
  ja: [
    '代理店の支店',
    '残高、報酬、在庫、注文は親店舗と別に管理されます。',
    '現在のメールアドレスを支店管理者に使用します。親店舗とは別のパスワードを設定してください。',
    '開設を確定',
    '支店にログイン',
    '上限の32階層に達しました。',
    '管理者にログインサイトの設定を依頼してください。',
    '小文字英数字で始め、英小文字・数字・ハイフンを48文字以内で入力してください。',
  ],
  ko: [
    '대리점 지점',
    '잔액, 수수료, 재고 및 주문은 본점과 별도로 관리됩니다.',
    '현재 이메일을 관리자 계정으로 사용하며 본점과 다른 비밀번호를 설정해야 합니다.',
    '개설 확인',
    '지점 로그인',
    '최대 32단계에 도달했습니다.',
    '관리자에게 로그인 사이트 설정을 요청하세요.',
    '소문자 또는 숫자로 시작하고 소문자, 숫자, 하이픈만 48자까지 입력하세요.',
  ],
};
const schema = z.object({
  depth: z.number(),
  shopLimit: z.int().min(0).max(100),
  origin: z.string().nullable(),
  items: z.array(z.object({ slug: z.string(), email: z.string(), created: z.string() })),
});
export function Branches({ t, session, lang, user }: Props & { lang: string; user: Person }) {
  const [title, hint, account, confirm, enter, limit, missing, slugHint] = text[lang] ?? text.en;
  const query = useQuery({
    queryKey: ['branches', user.slug, user.email],
    enabled: user.role !== 'member',
    queryFn: ({ signal }) => api(schema, session, '/branches', { signal }),
  });
  const create = useMutation({
    gcTime: 0,
    mutationFn: (data: FormData) =>
      api(
        z.object({ slug: z.string() }),
        session,
        '/branches',
        post({ slug: data.get('slug'), password: data.get('password'), confirmed: true })
      ),
    onSettled: async (_result, _error, data) => {
      data.delete('password');
      await query.refetch();
    },
  });
  if (user.role === 'member') return null;
  const data = query.data;
  return (
    <section>
      <div className="between">
        <h2>{title}</h2>
        <button
          className="plain"
          type="button"
          disabled={query.isFetching || create.isPending}
          onClick={() => query.refetch()}
        >
          {t.refresh}
        </button>
      </div>
      <p>{hint}</p>
      {query.error && <p role="alert">{t[issue(query.error)]}</p>}
      {data && (
        <>
          {data.origin === null && <p role="alert">{missing}</p>}
          {data.items.map((item) => (
            <article className="order" key={item.slug}>
              <h3>{item.slug}</h3>
              <p>{item.email}</p>
              <small>{new Date(item.created).toLocaleString(lang)}</small>
              {data.origin !== null && (
                <p>
                  <a
                    target="_blank"
                    rel="noopener noreferrer"
                    href={`${data.origin}/?shop=${encodeURIComponent(item.slug)}`}
                  >
                    {enter} ↗
                  </a>
                </p>
              )}
            </article>
          ))}
          {user.role === 'agent' && (
            <p>
              {title} · {data.items.length} / {data.shopLimit}
            </p>
          )}
          {(user.role === 'admin' ? !data.items.length : data.items.length < data.shopLimit) &&
            (user.role === 'admin' ? (
              <small>{t.empty}</small>
            ) : data.depth >= 32 ? (
              <p>{limit}</p>
            ) : (
              data.origin !== null && (
                <form
                  key={data.items.length}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const fields = new FormData(e.currentTarget);
                    if (!(await askDecision(`${confirm} · ${String(fields.get('slug'))}\n${hint}`))) return;
                    create.mutate(fields);
                  }}
                >
                  <p>{account}</p>
                  <small>
                    {t.admin} · {user.email}
                  </small>
                  <label>
                    {t.slug}
                    <input
                      name="slug"
                      required
                      maxLength={48}
                      pattern="[a-z0-9][a-z0-9\-]*"
                      autoCapitalize="off"
                      autoComplete="off"
                    />
                  </label>
                  <small>{slugHint}</small>
                  <label>
                    {t.newPassword}
                    <input
                      type="password"
                      name="password"
                      autoComplete="new-password"
                      minLength={12}
                      maxLength={128}
                      required
                    />
                  </label>
                  <small>{t.pwdHint}</small>
                  <button type="submit" disabled={create.isPending}>
                    {confirm}
                  </button>
                  <Notice t={t} result={create} />
                </form>
              )
            ))}
        </>
      )}
    </section>
  );
}
