import { useMutation } from '@tanstack/react-query';
import { z } from 'zod';
import { type Props, post } from './fields';
import { api, issue } from './shop';

export function Export({
  session,
  t,
  area,
  count,
  disabled,
  label,
  save,
}: Props & { area: 'audit' | 'finance'; count: number; disabled: boolean; label: string; save: () => void }) {
  const audit = useMutation({
    mutationFn: async () => {
      await api(z.object({ ok: z.literal(true) }), session, '/audit/export', post({ area, count }));
      save();
    },
  });
  return (
    <>
      <button type="button" disabled={disabled || audit.isPending} onClick={() => audit.mutate()}>
        {audit.isPending ? t.busy : label}
      </button>
      {audit.error && <p role="alert">{t[issue(audit.error)]}</p>}
    </>
  );
}
