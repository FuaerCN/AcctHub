import { useState } from 'react';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import type { PaymentIntentInfo } from '../types';
import { AsyncCashierModal } from './AsyncCashierModal';

export function GuestCashier({
  token,
  initial,
  onRefresh,
}: {
  token: string;
  initial: PaymentIntentInfo;
  onRefresh: () => void;
}) {
  const m = useCommonModalsI18n();
  const [open, setOpen] = useState<string | null>(null);
  const refresh = () => {
    setOpen(null);
    onRefresh();
  };
  return (
    <>
      <button
        type="button"
        data-guest-pay=""
        className="inline-flex items-center justify-center rounded-xl px-4 py-2 text-sm font-semibold cursor-pointer"
        style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
        onClick={() => setOpen(initial.intent_no)}
      >
        {m.cshGoPayBtn}
      </button>
      {open === initial.intent_no && (
        <AsyncCashierModal
          intent={initial}
          guestToken={token}
          onClose={() => setOpen(null)}
          onTerminalClose={refresh}
          onPaid={refresh}
        />
      )}
    </>
  );
}
