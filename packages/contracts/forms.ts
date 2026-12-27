import { z } from 'zod';

export const formKinds = [
  'text',
  'note',
  'number',
  'email',
  'radio',
  'select',
  'multi',
  'date',
  'confirm',
] as const;
export type FieldKind = (typeof formKinds)[number];
export const hasChoices = (kind: FieldKind) => kind === 'select' || kind === 'multi' || kind === 'radio';
const caption = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine(
    (value) =>
      ![...value].some((c) => c.charCodeAt(0) < 32) &&
      !/[<>]|密码|密碼|验证码|驗證碼|助记词|助記詞|私钥|私鑰|password|passcode|secret key|recovery phrase|\botp\b|パスワード|認証コード|비밀번호|인증번호/i.test(
        value
      )
  );
export const field = z
  .strictObject({
    label: caption,
    kind: z.enum(formKinds),
    required: z.boolean(),
    limit: z.int().min(1).max(500),
    options: z.array(caption).max(16),
  })
  .refine((f) =>
    hasChoices(f.kind)
      ? f.options.length >= 2 && new Set(f.options).size === f.options.length
      : f.options.length === 0
  );
export const formDefinition = z.strictObject({
  revision: z.int().min(0).max(2147483646),
  days: z.int().min(1).max(30),
  fields: z
    .array(field)
    .max(10)
    .refine((items) => new Set(items.map((i) => i.label)).size === items.length),
});
export const formAnswers = z.strictObject({
  revision: z.int().positive(),
  values: z.array(z.union([z.string().max(500), z.array(z.string().max(80)).max(16)])).max(10),
});
export type FormDefinition = z.infer<typeof formDefinition>;
export type FormAnswers = z.infer<typeof formAnswers>;
export type Field = z.infer<typeof field>;
export function validValue(f: Field, value: string | string[]) {
  if (f.kind === 'multi')
    return (
      Array.isArray(value) &&
      (!f.required || value.length > 0) &&
      new Set(value).size === value.length &&
      value.every((v) => f.options.includes(v))
    );
  if (typeof value !== 'string' || value.includes('\0')) return false;
  if (!value.trim()) return !f.required;
  switch (f.kind) {
    case 'radio':
    case 'select':
      return f.options.includes(value);
    case 'confirm':
      return value === 'yes';
    case 'number':
      return /^-?(?:0|[1-9]\d{0,16})(?:\.\d{1,6})?$/.test(value);
    case 'email':
      return value.length <= 254 && z.email().safeParse(value).success;
    case 'date':
      return z.iso.date().safeParse(value).success;
    case 'text':
      return !/[\r\n]/.test(value) && value.length <= f.limit;
    case 'note':
      return value.length <= f.limit;
  }
}
