import { BellRing } from 'lucide-react';
import { memo, useRef, useState } from 'react';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';

interface ProductRestockBoxProps {
  restockEmail: string;
  restockDoneMsg: string;
  restockLoading: boolean;
  onRestockEmailChange: (val: string) => void;
  onRestockSubscribe: () => void;
}

export const ProductRestockBox = memo(function ProductRestockBox({
  restockEmail,
  restockDoneMsg,
  restockLoading,
  onRestockEmailChange,
  onRestockSubscribe,
}: ProductRestockBoxProps) {
  const sf = useStorefrontI18n();
  const restockInputRef = useRef<HTMLInputElement>(null);
  const [restockEmailErr, setRestockEmailErr] = useState('');

  return (
    <div
      className="p-4 rounded-xl border space-y-2.5 text-xs"
      style={{ borderColor: 'var(--warning)', backgroundColor: 'var(--warning-soft)' }}
    >
      <div className="font-semibold flex items-center gap-1.5" style={{ color: 'var(--warning)' }}>
        <BellRing className="w-4 h-4 shrink-0" aria-hidden="true" />
        {sf.restockTitle}
      </div>
      {restockDoneMsg ? (
        <div role="status" aria-live="polite" style={{ color: 'var(--success)' }}>
          {restockDoneMsg}
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex gap-2">
            <input
              ref={restockInputRef}
              type="email"
              value={restockEmail}
              onChange={(e) => {
                onRestockEmailChange(e.target.value);
                if (restockEmailErr) setRestockEmailErr('');
              }}
              placeholder={sf.restockPlaceholder}
              aria-label={sf.restockTitle}
              aria-invalid={Boolean(restockEmailErr)}
              aria-describedby={restockEmailErr ? 'restock-email-error' : undefined}
              className="acct-input h-9 text-xs flex-1"
            />
            <button
              type="button"
              disabled={restockLoading || !restockEmail.trim()}
              onClick={() => {
                const trimmed = restockEmail.trim();
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
                  setRestockEmailErr(sf.restockEmailInvalid);
                  restockInputRef.current?.focus();
                  return;
                }
                setRestockEmailErr('');
                onRestockSubscribe();
              }}
              className="h-9 px-3.5 rounded-xl text-xs font-semibold cursor-pointer whitespace-nowrap disabled:opacity-50 touch-manipulation"
              style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
            >
              {restockLoading ? sf.restockLoading : sf.restockBtn}
            </button>
          </div>
          {restockEmailErr && (
            <div
              id="restock-email-error"
              role="alert"
              className="text-[11px] font-medium"
              style={{ color: 'var(--danger)' }}
            >
              {restockEmailErr}
            </div>
          )}
        </div>
      )}
    </div>
  );
});
