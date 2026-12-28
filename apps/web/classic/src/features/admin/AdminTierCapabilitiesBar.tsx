/**
 * 代理等级单行内联 SaaS 分站权限配置条（与全局 SaaS 开关联动：全局关闭时保持占位并禁用置灰，避免 UI 跳动）
 */

import { useSaasI18n } from '../../i18n/namespaces/saas';

export interface TierCapabilityDraft {
  allow_custom_domain: boolean;
  max_custom_domains: number;
  allow_private_products: boolean;
  allow_own_payment: boolean;
}

interface AdminTierCapabilitiesInlineProps {
  value: TierCapabilityDraft;
  disabled?: boolean;
  globalOwnPayEnabled?: boolean;
  globalPrivateEnabled?: boolean;
  onChange: (patch: Partial<TierCapabilityDraft>) => void;
}

export function AdminTierCapabilitiesInline({
  value,
  disabled,
  globalOwnPayEnabled = true,
  globalPrivateEnabled = true,
  onChange,
}: AdminTierCapabilitiesInlineProps) {
  const ss = useSaasI18n();
  const ownPayDisabled = Boolean(disabled) || !globalOwnPayEnabled;
  const privateDisabled = Boolean(disabled) || !globalPrivateEnabled;

  return (
    <div
      className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-2.5 mt-2.5 border-t text-[11px]"
      style={{ borderColor: 'var(--border-color)', color: 'var(--ink-secondary)' }}
    >
      <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
        <input
          type="checkbox"
          disabled={disabled}
          checked={value.allow_custom_domain}
          onChange={(e) => onChange({ allow_custom_domain: e.target.checked })}
        />
        <span>{ss.tierAllowDomainLabel}</span>
      </label>

      <label
        className={`inline-flex items-center gap-1.5 select-none ${
          value.allow_custom_domain ? '' : 'opacity-45'
        }`}
      >
        <span>{ss.tierMaxDomainsLabel}</span>
        <input
          type="number"
          min={0}
          max={20}
          disabled={disabled || !value.allow_custom_domain}
          value={value.max_custom_domains}
          onChange={(e) => {
            const next = Math.max(0, Math.min(20, Math.floor(Number(e.target.value) || 0)));
            onChange({ max_custom_domains: next });
          }}
          className="acct-input py-0.5 px-2 w-14 text-[11px] font-mono-num"
        />
      </label>

      <label
        className={`inline-flex items-center gap-1.5 select-none ${
          ownPayDisabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
        }`}
        title={!globalOwnPayEnabled ? ss.globalDisabledTag : undefined}
      >
        <input
          type="checkbox"
          disabled={ownPayDisabled}
          checked={globalOwnPayEnabled && value.allow_own_payment}
          onChange={(e) => {
            const next = e.target.checked;
            onChange({ allow_own_payment: next });
          }}
        />
        <span>{ss.tierAllowOwnPayLabel}</span>
        {!globalOwnPayEnabled && (
          <span className="text-[10px]" style={{ color: 'var(--ink-muted)' }}>
            ({ss.globalDisabledTag})
          </span>
        )}
      </label>

      <label
        className={`inline-flex items-center gap-1.5 select-none ${
          privateDisabled ? 'opacity-45 cursor-not-allowed' : 'cursor-pointer'
        }`}
        title={!globalPrivateEnabled ? ss.globalDisabledTag : undefined}
      >
        <input
          type="checkbox"
          disabled={privateDisabled}
          checked={globalPrivateEnabled && value.allow_private_products}
          onChange={(e) => {
            const next = e.target.checked;
            onChange({ allow_private_products: next });
          }}
        />
        <span>{ss.tierAllowPrivateLabel}</span>
        {!globalPrivateEnabled && (
          <span className="text-[10px]" style={{ color: 'var(--ink-muted)' }}>
            ({ss.globalDisabledTag})
          </span>
        )}
      </label>
    </div>
  );
}
