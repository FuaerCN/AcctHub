import { parseCny } from '../../packages/money';
import type words from './i18n/zh-CN';
import { issue } from './shop';

export type Text = typeof words;
export type Props = { t: Text; session: string };
export function Notice({
  t,
  result,
}: {
  t: Text;
  result: { error: Error | null; isSuccess: boolean; isPending: boolean };
}) {
  if (result.error) return <p role="alert">{t[issue(result.error)]}</p>;
  if (result.isPending) return <p>{t.busy}</p>;
  return result.isSuccess ? <p role="status">{t.saved}</p> : null;
}
export function Amount({ label, name = 'cents', value }: { label: string; name?: string; value?: string }) {
  return (
    <label>
      {label}
      <input
        name={name}
        defaultValue={value}
        placeholder="0.00"
        inputMode="decimal"
        pattern="(0|[1-9][0-9]*)(\.[0-9]{1,2})?"
        required
      />
    </label>
  );
}
export function amount(f: FormData, name = 'cents') {
  try {
    return String(parseCny(String(f.get(name))));
  } catch {
    throw new Error('INVALID');
  }
}
export function post(data: unknown) {
  return { method: 'POST', body: JSON.stringify(data) };
}
