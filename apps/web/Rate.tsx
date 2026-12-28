import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ok } from './auth';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api } from './shop';

const labels: Record<string, string> = {
  'zh-CN': '分销接口采购让利（毛利百分比，保留至少 1 分售价）',
  'zh-TW': '分銷介面採購折讓（毛利百分比，售價至少 1 分）',
  en: 'Reseller API discount (% of margin, minimum price ¥0.01)',
  ja: '販売 API の仕入割引（粗利の割合、最低価格 ¥0.01）',
  ko: '판매 API 할인율 (매출총이익 기준, 최저가 ¥0.01)',
};
export function Rate({
  session,
  t,
  email,
  rate,
  version,
}: Props & { email: string; rate: number; version: number }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (bps: number) => api(ok, session, '/finance/rates', post({ email, version, bps })),
    onSettled: () => client.invalidateQueries({ queryKey: ['finance'] }),
  });
  const label = labels[document.documentElement.lang] ?? labels.en;
  return (
    <form
      key={version}
      onSubmit={async (e) => {
        e.preventDefault();
        const value = Number(new FormData(e.currentTarget).get('rate'));
        if (
          value !== rate / 100 &&
          (await askDecision([email, label, `${rate / 100}% → ${value}%`].join('\n')))
        )
          change.mutate(Math.round(value * 100));
      }}
    >
      <label>
        {label}
        <input type="number" step=".01" min="0" max="100" defaultValue={rate / 100} required name="rate" />
      </label>
      <Notice t={t} result={change} />
      <button type="submit" disabled={change.isPending}>
        {t.save}
      </button>
    </form>
  );
}
