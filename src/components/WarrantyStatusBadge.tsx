import { ShieldAlert, ShieldCheck, ShieldOff } from 'lucide-react';
import type { OrderWarrantyStatus } from '../types';

export function WarrantyStatusBadge({
  warranty,
  compact = false,
}: {
  warranty?: OrderWarrantyStatus | null;
  compact?: boolean;
}) {
  if (!warranty) return null;

  const palette =
    warranty.status === 'in_warranty'
      ? { bg: 'var(--success-soft)', color: 'var(--success)', Icon: ShieldCheck }
      : warranty.status === 'first_login'
        ? { bg: 'var(--accent-soft)', color: 'var(--accent)', Icon: ShieldCheck }
        : warranty.status === 'expired'
          ? { bg: 'var(--danger-soft)', color: 'var(--danger)', Icon: ShieldAlert }
          : { bg: 'var(--bg-subtle)', color: 'var(--ink-muted)', Icon: ShieldOff };

  const Icon = palette.Icon;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full font-medium whitespace-nowrap ${
        compact ? 'px-2 py-0.5 text-[10.5px]' : 'px-2.5 py-0.5 text-[11px]'
      }`}
      style={{ backgroundColor: palette.bg, color: palette.color }}
      title={warranty.warranty_summary}
    >
      <Icon className="w-3 h-3 shrink-0" />
      {warranty.badge_label}
    </span>
  );
}
