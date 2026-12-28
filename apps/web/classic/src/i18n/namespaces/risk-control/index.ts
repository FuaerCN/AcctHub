import { preloadNamespace, type SupportedLocale, useNamespace } from '../..';
import { type RiskControlDict, riskControlZhCN } from './zh-CN';

export type { RiskControlDict };

const RISK_CONTROL_LOADERS: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<RiskControlDict>> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.riskControlZhTW),
  en: () => import('./en').then((m) => m.riskControlEn),
  ja: () => import('./ja').then((m) => m.riskControlJa),
  ko: () => import('./ko').then((m) => m.riskControlKo),
};

/** 预热当前语种风控与结账附加费字典 */
export function preloadRiskControlI18n(locale: SupportedLocale): Promise<RiskControlDict> {
  return preloadNamespace(riskControlZhCN, RISK_CONTROL_LOADERS, locale);
}

/** 5 维反盗刷风控、熔断告警与结账手续费按域懒加载 5 语种 Hook */
export function useRiskControlI18n(): RiskControlDict {
  return useNamespace(riskControlZhCN, RISK_CONTROL_LOADERS);
}
