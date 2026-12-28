import { useQuery } from '@tanstack/react-query';
import {
  type FormAnswers,
  type FormDefinition,
  formDefinition,
  validValue,
} from '../../../../../../packages/contracts/forms';
import { api } from '../../../../shop';
import { getAuthScope, getAuthToken } from '../../api/http';
import { shop } from '../../api/platform';
import { useI18n } from '../../i18n';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { guestMessages } from './guest-messages';

export function usePurchaseFields(sku: string, enabled: boolean) {
  return useQuery({
    queryKey: ['purchase-fields', getAuthScope(), sku],
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const token = getAuthToken();
      const path = token
        ? `/forms/${encodeURIComponent(sku)}`
        : `/guest/form?slug=${encodeURIComponent(await shop())}&sku=${encodeURIComponent(sku)}`;
      return api(formDefinition, token ?? '', path, { signal });
    },
  });
}

// 不写入查单凭据或缓存。提交时读取当前表单，按服务端版本和字段顺序校验。
export function captureAnswers(form: HTMLFormElement, definition?: FormDefinition): FormAnswers | null {
  if (!definition?.revision || !definition.fields.length) return null;
  const data = new FormData(form);
  const values = definition.fields.map((field, index) => {
    const name = `answer-${index}`;
    return field.kind === 'multi' ? data.getAll(name).map(String) : String(data.get(name) ?? '');
  });
  if (!definition.fields.every((field, index) => validValue(field, values[index]))) return null;
  return { revision: definition.revision, values };
}

export function PurchaseFields({ query }: { query: ReturnType<typeof usePurchaseFields> }) {
  const { locale } = useI18n();
  const m = guestMessages(locale);
  const sf = useStorefrontI18n();
  if (!query.data?.fields.length)
    return query.isFetching ? (
      <p className="text-xs" role="status">
        {sf.loadingProduct}
      </p>
    ) : (
      <button type="button" className="text-xs font-semibold underline" onClick={() => void query.refetch()}>
        {m.reload}
      </button>
    );
  return (
    <fieldset key={query.data.revision} className="min-w-0 space-y-3">
      <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
        {m.policy}
      </p>
      {query.data.fields.map(({ label, kind, options, limit, required }, index) => {
        const name = `answer-${index}`;
        const title = (
          <span className="text-xs font-semibold break-words">
            {label}
            {required && <span style={{ color: 'var(--accent)' }}> *</span>}
          </span>
        );
        if (kind === 'multi' || kind === 'radio')
          return (
            <fieldset key={label} className="min-w-0">
              <legend className="mb-1">{title}</legend>
              <div className="flex flex-wrap gap-3">
                {options.map((option) => (
                  <label key={option} className="flex items-center gap-2 text-xs break-all">
                    <input
                      type={kind === 'multi' ? 'checkbox' : 'radio'}
                      name={name}
                      value={option}
                      required={kind === 'radio' && required}
                    />
                    {option}
                  </label>
                ))}
              </div>
            </fieldset>
          );
        if (kind === 'confirm')
          return (
            <label key={label} className="flex items-center gap-2">
              <input type="checkbox" name={name} required={required} value="yes" />
              {title}
            </label>
          );
        const props = {
          id: `guest-field-${name}`,
          name,
          required,
          className: 'acct-input',
          autoComplete: 'off',
        };
        return (
          <label key={label} htmlFor={props.id} className="block space-y-1">
            {title}
            {kind === 'select' ? (
              <select {...props}>
                <option value="">—</option>
                {options.map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            ) : kind === 'note' ? (
              <textarea {...props} rows={3} maxLength={limit} />
            ) : (
              <input
                {...props}
                type={kind}
                step={kind === 'number' ? 'any' : undefined}
                maxLength={kind === 'text' ? limit : undefined}
              />
            )}
          </label>
        );
      })}
    </fieldset>
  );
}
