import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import { assignments, duty, type staffChange } from '../../packages/contracts/staff.ts';
import { ok } from './auth';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const words = {
  'zh-CN': [
    '员工与岗位',
    '运营',
    '客服',
    '仓管',
    '采购',
    '财务',
    '审计',
    '邀请已有账号',
    '接受邀请',
    '撤销岗位并退出登录',
    '已生效',
    '邀请有效期至',
    '每人一个岗位。换岗前请先撤销原岗位，撤销会结束该员工所有会话。',
  ],
  'zh-TW': [
    '員工與職務',
    '營運',
    '客服',
    '倉管',
    '採購',
    '財務',
    '稽核',
    '邀請已有帳戶',
    '接受邀請',
    '撤銷職務並登出',
    '已生效',
    '邀請有效期至',
    '每人一個職務。調職前請先撤銷原職務，撤銷會結束該員工所有工作階段。',
  ],
  en: [
    'Staff and duties',
    'Operations',
    'Support',
    'Inventory',
    'Procurement',
    'Finance',
    'Audit',
    'Invite existing account',
    'Accept invitation',
    'Revoke and sign out',
    'Active',
    'Invitation expires',
    'One duty per person. Revoking a duty ends all sessions. Revoke before changing duties.',
  ],
  ja: [
    'スタッフと担当',
    '運営',
    'サポート',
    '在庫',
    '仕入れ',
    '経理',
    '監査',
    '既存アカウントを招待',
    '招待を承認',
    '解除してログアウト',
    '有効',
    '招待期限',
    '担当は一人一つです。変更前に解除してください。解除すると全セッションが終了します。',
  ],
  ko: [
    '직원 및 직무',
    '운영',
    '고객 지원',
    '재고',
    '구매',
    '회계',
    '감사',
    '기존 계정 초대',
    '초대 수락',
    '직무 해제 및 로그아웃',
    '활성',
    '초대 만료',
    '한 명당 한 직무입니다. 변경 전에 해제하세요. 해제 시 모든 세션이 종료됩니다.',
  ],
};
export default function Staff({ session, t, lang, admin }: Props & { lang: string; admin: boolean }) {
  const text = words[lang as keyof typeof words] ?? words.en;
  const [heading, , , , , , , invite, accept, revoke, active, until, hint] = text;
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['staff'],
    queryFn: ({ signal }) => api(assignments, session, '/staff', { signal }),
  });
  const apply = useMutation({
    mutationFn: (input: z.infer<typeof staffChange>) => api(ok, session, '/staff', post(input)),
    onSettled: async () => {
      await list.refetch();
      await client.invalidateQueries({ queryKey: ['me'] });
    },
  });
  if (!admin && !list.data?.length && !list.error) return null;
  return (
    <details id="staff">
      <summary>{heading}</summary>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {admin && (
        <>
          <p>{hint}</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              apply.mutate({
                action: 'invite',
                email: String(f.get('email')),
                duty: duty.parse(f.get('duty')),
              });
            }}
          >
            <label>
              {t.email}
              <input name="email" type="email" required maxLength={254} />
            </label>
            <select name="duty" aria-label={heading}>
              {duty.options.map((job, i) => (
                <option key={job} value={job}>
                  {text[i + 1]}
                </option>
              ))}
            </select>
            <button type="submit" disabled={apply.isPending}>
              {invite}
            </button>
          </form>
        </>
      )}
      <Notice t={t} result={apply} />
      {list.data?.map((row) => (
        <article key={row.id}>
          <strong>
            {row.email} · {text[duty.options.indexOf(row.duty) + 1]}
          </strong>
          <p>{row.active ? active : `${until} ${row.expires.toLocaleString(lang)}`}</p>
          {admin ? (
            <button
              type="button"
              disabled={apply.isPending}
              onClick={async () => {
                if (await askDecision(`${revoke} · ${row.email}?`))
                  apply.mutate({ action: 'revoke', id: row.id });
              }}
            >
              {revoke}
            </button>
          ) : (
            !row.active && (
              <button
                type="button"
                disabled={apply.isPending}
                onClick={() => apply.mutate({ action: 'accept', id: row.id })}
              >
                {accept}
              </button>
            )
          )}
        </article>
      ))}
    </details>
  );
}
