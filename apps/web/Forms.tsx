import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type Ref, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import { z } from 'zod';
import {
  type Field,
  type FieldKind,
  type FormAnswers,
  type FormDefinition,
  formDefinition,
  formKinds,
  hasChoices,
  validValue,
} from '../../packages/contracts/forms.ts';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const translations = {
  title: ['购买信息', '購買資訊', 'Purchase details', '購入情報', '구매 정보'],
  heading: ['商品购买表单', '商品購買表單', 'Purchase forms', '商品購入フォーム', '상품 구매 양식'],
  policy: [
    '请勿填写密码、验证码或密钥。* 为必填项。',
    '請勿填寫密碼、驗證碼或金鑰。* 為必填欄位。',
    'Never enter passwords, one-time codes or keys. * Required.',
    'パスワード、認証コード、鍵は入力禁止です。* は必須です。',
    '비밀번호, 인증번호, 키를 입력하지 마세요. * 필수 항목입니다.',
  ],
  days: ['信息保留天数', '資料保留天數', 'Retention in days', '保存日数', '보관 일수'],
  option: [
    '选项，每行一项',
    '選項，每行一項',
    'One option per line',
    '選択肢を1行に1件',
    '한 줄에 선택 항목 하나',
  ],
  required: ['必填', '必填', 'Required', '必須', '필수'],
  add: ['添加字段', '新增欄位', 'Add field', '項目を追加', '항목 추가'],
  del: ['删除字段', '刪除欄位', 'Remove field', '項目を削除', '항목 삭제'],
  label: ['字段名称', '欄位名稱', 'Field label', '項目名', '항목 이름'],
  kind: ['字段类型', '欄位類型', 'Field type', '種類', '항목 유형'],
  limit: ['字符上限', '字數上限', 'Character limit', '最大文字数', '최대 글자 수'],
  shared: [
    '本次购买的所有件使用这份信息',
    '本次購買的所有件使用這份資訊',
    'These details apply to every unit in this purchase',
    '今回の全商品に同じ情報が適用されます',
    '이번 구매의 모든 수량에 이 정보가 적용됩니다',
  ],
  help: [
    '最多十项，清空并保存可关闭。请勿收集密码、验证码或密钥。',
    '最多十項，清空並儲存可關閉。請勿收集密碼、驗證碼或金鑰。',
    'Up to ten fields. Save an empty form to disable. Never request passwords, one-time codes or keys.',
    '最大10項目。すべて削除して保存すると無効になります。パスワードや認証コード、鍵を収集しないでください。',
    '최대 10개 항목. 빈 양식을 저장하면 비활성화됩니다. 비밀번호, 인증번호, 키를 요청하지 마세요.',
  ],
  masked: ['查询脱敏信息', '查詢遮罩資訊', 'View masked details', 'マスク表示', '가려진 정보 보기'],
  reveal: [
    '查看原文，记录本次访问',
    '查看原文，記錄此次存取',
    'Reveal and log access',
    '原文を表示して閲覧を記録',
    '원문 보기 및 접근 기록',
  ],
  success: ['已确认', '已確認', 'Confirmed', '確認済み', '확인됨'],
  yes: ['确认', '確認', 'Confirm', '確認', '확인'],
  expiry: ['保留至', '保留至', 'Stored until', '保存期限', '보관 기한'],
  text: ['单行文本', '單行文字', 'Short text', '短文', '한 줄 텍스트'],
  note: ['多行文本', '多行文字', 'Long text', '長文', '여러 줄 텍스트'],
  number: ['数字', '數字', 'Number', '数値', '숫자'],
  email: ['邮箱', '電子郵件', 'Email', 'メール', '이메일'],
  radio: ['单选', '單選', 'Single choice', '単一選択', '단일 선택'],
  select: ['下拉选择', '下拉選單', 'Dropdown', 'プルダウン', '드롭다운'],
  multi: ['多选', '複選', 'Multiple choice', '複数選択', '복수 선택'],
  date: ['日期', '日期', 'Date', '日付', '날짜'],
  confirm: ['确认勾选', '勾選確認', 'Confirmation', '確認チェック', '확인란'],
} as const;
function labels(lang: string) {
  const index = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang);
  return (key: keyof typeof translations) => translations[key][index < 0 ? 2 : index];
}
type Options = Props & { lang: string };
export type FormHandle = { capture: () => FormAnswers | undefined | false };
function Input({ field, name }: { field: Field; name: string }) {
  const id = useId();
  const { label, required, kind, options, limit } = field;
  const title = required ? `${label} *` : label;
  if (kind === 'radio' || kind === 'multi')
    return (
      <fieldset>
        <legend>{title}</legend>
        {options.map((v) => (
          <label key={v}>
            <input
              type={kind === 'radio' ? 'radio' : 'checkbox'}
              name={name}
              required={required && kind === 'radio'}
              value={v}
            />
            {v}
          </label>
        ))}
      </fieldset>
    );
  return (
    <label htmlFor={id}>
      {title}
      {kind === 'confirm' ? (
        <input type="checkbox" id={id} name={name} required={required} value="yes" />
      ) : kind === 'select' ? (
        <select id={id} name={name} required={required}>
          <option value="">—</option>
          {options.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      ) : kind === 'note' ? (
        <textarea id={id} name={name} required={required} autoComplete="off" maxLength={limit} rows={3} />
      ) : (
        <input
          type={kind}
          id={id}
          name={name}
          required={required}
          autoComplete="off"
          step={kind === 'number' ? 'any' : undefined}
          maxLength={kind === 'text' ? limit : undefined}
        />
      )}
    </label>
  );
}
export function PurchaseForm({
  ref,
  sku,
  session,
  t,
  lang,
}: Options & { sku: string; ref: Ref<FormHandle> }) {
  const query = useQuery({
    queryKey: ['purchase-form', sku],
    queryFn: ({ signal }) => api(formDefinition, session, `/forms/${sku}`, { signal }),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const config = query.data;
  const child = useRef<FormHandle>(null);
  useImperativeHandle(
    ref,
    () => ({
      capture() {
        return child.current ? child.current.capture() : false;
      },
    }),
    []
  );
  if (query.error)
    return (
      <p role="alert">
        {t[issue(query.error)]}
        <button type="button" onClick={() => query.refetch()}>
          {t.retry}
        </button>
      </p>
    );
  if (query.isFetching || !config) return <p>{t.busy}</p>;
  return <InlineForm ref={child} config={config} t={t} lang={lang} />;
}

export function InlineForm({
  config,
  t,
  lang,
  ref,
  shared = false,
}: {
  config: FormDefinition;
  t: Props['t'];
  lang: string;
  ref: Ref<FormHandle>;
  shared?: boolean;
}) {
  const w = labels(lang);
  const element = useRef<HTMLFormElement>(null);
  const [error, setError] = useState('');
  useImperativeHandle(
    ref,
    () => ({
      capture() {
        if (!config.fields.length) return undefined;
        if (!element.current?.reportValidity()) return false;
        const data = new FormData(element.current);
        const values = config.fields.map(({ kind }, i) =>
          kind === 'multi' ? data.getAll(String(i)).map(String) : String(data.get(String(i)) ?? '').trim()
        );
        const invalid = config.fields.findIndex((field, i) => !validValue(field, values[i]));
        if (invalid >= 0) {
          setError(config.fields[invalid].label);
          element.current.querySelector<HTMLElement>(`[name="${invalid}"]`)?.focus();
          return false;
        }
        setError('');
        return { revision: config.revision, values };
      },
    }),
    [config]
  );
  if (!config.fields.length) return null;
  return (
    <form ref={element} key={config.revision} onSubmit={(event) => event.preventDefault()} autoComplete="off">
      <strong>{w('title')}</strong>
      {shared && <small>{w('shared')}</small>}
      <small>
        {w('policy')} {w('days')} {config.days}
      </small>
      {config.fields.map((field, i) => (
        <Input key={field.label} field={field} name={String(i)} />
      ))}
      {error && (
        <p role="alert">
          {error} · {t.INVALID}
        </p>
      )}
    </form>
  );
}
function Editor({ session, t, lang, sku, initial }: Options & { sku: string; initial: FormDefinition }) {
  const w = labels(lang),
    client = useQueryClient();
  const [config, setConfig] = useState(initial);
  const save = useMutation({
    mutationFn: async () => {
      const input = formDefinition.safeParse(config);
      if (!input.success) throw new Error('INVALID');
      return api(z.object({ ok: z.literal(true) }), session, `/manage/forms/${sku}`, post(input.data));
    },
    onSuccess: () => client.invalidateQueries(),
  });
  function update(i: number, patch: Partial<Field>) {
    setConfig({ ...config, fields: config.fields.map((f, index) => (index === i ? { ...f, ...patch } : f)) });
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!save.isPending) save.mutate();
      }}
    >
      <p>{w('help')}</p>
      <label>
        {w('days')}
        <input
          type="number"
          required
          min={1}
          max={30}
          value={config.days}
          onChange={(e) => setConfig({ ...config, days: Number(e.target.value) })}
        />
      </label>
      {config.fields.map((field, i) => (
        <fieldset key={String(i)}>
          <legend>{i + 1}</legend>
          <label>
            {w('label')}
            <input
              required
              value={field.label}
              maxLength={80}
              onChange={(e) => update(i, { label: e.target.value })}
            />
          </label>
          <label>
            {w('kind')}
            <select
              value={field.kind}
              onChange={(e) => update(i, { kind: e.target.value as FieldKind, options: [] })}
            >
              {formKinds.map((kind) => (
                <option key={kind} value={kind}>
                  {w(kind)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={field.required}
              onChange={(e) => update(i, { required: e.target.checked })}
            />
            {w('required')}
          </label>
          {hasChoices(field.kind) && (
            <label>
              {w('option')}
              <textarea
                value={field.options.join('\n')}
                rows={3}
                required
                onChange={(e) => update(i, { options: e.target.value.split('\n') })}
              />
            </label>
          )}
          {(field.kind === 'text' || field.kind === 'note') && (
            <label>
              {w('limit')}
              <input
                type="number"
                min={1}
                max={500}
                required
                value={field.limit}
                onChange={(e) => update(i, { limit: Number(e.target.value) })}
              />
            </label>
          )}
          <button
            type="button"
            className="plain"
            onClick={() => setConfig({ ...config, fields: config.fields.filter((_, index) => index !== i) })}
          >
            {w('del')}
          </button>
        </fieldset>
      ))}
      <div className="buttons">
        <button
          type="button"
          className="plain"
          disabled={config.fields.length >= 10 || save.isPending}
          onClick={() =>
            setConfig({
              ...config,
              fields: [
                ...config.fields,
                { kind: 'text', required: true, label: '', limit: 120, options: [] },
              ],
            })
          }
        >
          {w('add')}
        </button>
        <button type="submit" disabled={save.isPending}>
          {t.save}
        </button>
      </div>
      <Notice result={save} t={t} />
    </form>
  );
}
const response = z.object({
  revision: z.number(),
  expiresAt: z.string(),
  items: z.array(
    z.object({
      label: z.string(),
      kind: z.enum(formKinds),
      value: z.union([z.string(), z.array(z.string())]).nullable(),
    })
  ),
});
function Viewer({ t, session, lang }: Options) {
  const w = labels(lang);
  const [id, setId] = useState('');
  const [data, setData] = useState<z.infer<typeof response>>();
  const [visible, show] = useState(false);
  const [error, setError] = useState<Error>();
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (!visible) return;
    const hide = () => {
      setData(undefined);
      show(false);
    };
    const timer = setTimeout(hide, 30000);
    document.addEventListener('visibilitychange', hide);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [visible]);
  async function load(reveal: boolean) {
    if (busy) return;
    setData(undefined);
    setError(undefined);
    show(false);
    const parsed = z.uuid().safeParse(id);
    if (!parsed.success) {
      setError(new Error('INVALID'));
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const result = await api(response, session, `/manage/orders/${parsed.data}/answers`, {
        ...post({ reveal }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted && !document.hidden) {
        setData(result);
        show(reveal);
      }
    } catch (e) {
      if (e instanceof Error) setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void load(false);
      }}
    >
      <label>
        {t.orderNumber}
        <input
          value={id}
          onChange={(e) => {
            setId(e.target.value.trim());
            setData(undefined);
            show(false);
          }}
          required
          disabled={busy}
        />
      </label>
      <button type="submit" disabled={busy}>
        {w('masked')}
      </button>
      {error && <p role="alert">{t[issue(error)]}</p>}
      {data && (
        <>
          <small>
            {w('expiry')} {new Date(data.expiresAt).toLocaleString(lang)}
          </small>
          {data.items.map(({ label, kind, value }) => (
            <p key={label}>
              {label} ·{' '}
              {value === null
                ? '••••'
                : Array.isArray(value)
                  ? value.join(' / ')
                  : kind === 'confirm' && value === 'yes'
                    ? w('success')
                    : value || '—'}
            </p>
          ))}
          {visible ? (
            <button
              type="button"
              onClick={() => {
                setData(undefined);
                show(false);
              }}
            >
              {t.hide}
            </button>
          ) : (
            <button type="button" onClick={() => load(true)}>
              {w('reveal')}
            </button>
          )}
        </>
      )}
    </form>
  );
}
export default function Forms({ session, t, lang }: Options) {
  const w = labels(lang);
  const [sku, setSku] = useState('');
  const items = useQuery({
    queryKey: ['form-offers'],
    queryFn: ({ signal }) =>
      api(z.object({ offers: z.array(z.object({ sku: z.uuid(), title: z.string() })) }), session, '/manage', {
        signal,
      }),
  });
  const definition = useQuery({
    queryKey: ['form-editor', sku],
    enabled: !!sku,
    queryFn: ({ signal }) => api(formDefinition, session, `/manage/forms/${sku}`, { signal }),
  });
  const problem = items.error ?? definition.error;
  return (
    <section>
      <h2>{w('heading')}</h2>
      {problem && <p role="alert">{t[issue(problem)]}</p>}
      <label>
        {t.title}
        <select value={sku} onChange={(e) => setSku(e.target.value)}>
          <option value="">—</option>
          {items.data?.offers.map((item) => (
            <option key={item.sku} value={item.sku}>
              {item.title} · {item.sku.slice(0, 8)}
            </option>
          ))}
        </select>
      </label>
      {definition.isFetching && <p>{t.busy}</p>}
      {sku && definition.data && (
        <Editor
          key={`${sku}:${definition.data.revision}`}
          initial={definition.data}
          sku={sku}
          session={session}
          t={t}
          lang={lang}
        />
      )}
      <h3>{w('title')}</h3>
      <Viewer session={session} t={t} lang={lang} />
    </section>
  );
}
