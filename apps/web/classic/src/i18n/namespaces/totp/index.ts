import { preloadNamespace, type SupportedLocale, useNamespace } from '../../index';
import { type TotpDict, totpZhCN } from './zh-CN';

const TOTP_LOADERS: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<TotpDict>> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.totpZhTW),
  en: () => import('./en').then((m) => m.totpEn),
  ja: () => import('./ja').then((m) => m.totpJa),
  ko: () => import('./ko').then((m) => m.totpKo),
};

/** 预热 2FA 工具页面当前语种字典 */
export function preloadTotpI18n(locale: SupportedLocale): Promise<TotpDict> {
  return preloadNamespace(totpZhCN, TOTP_LOADERS, locale);
}

/** 2FA 工具模块 5 语种按需加载字典 Hook */
export function useTotpI18n(): TotpDict {
  return useNamespace(totpZhCN, TOTP_LOADERS);
}

export type { TotpDict };
