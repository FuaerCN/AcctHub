import { preloadNamespace, type SupportedLocale, useNamespace } from '../..';
import { type CommerceDict, commerceZhCN } from './zh-CN';

export type { CommerceDict };

const COMMERCE_LOADERS: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<CommerceDict>> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.commerceZhTW),
  en: () => import('./en').then((m) => m.commerceEn),
  ja: () => import('./ja').then((m) => m.commerceJa),
  ko: () => import('./ko').then((m) => m.commerceKo),
};

/** 预热当前语种营销扩展字典 */
export function preloadCommerceI18n(locale: SupportedLocale): Promise<CommerceDict> {
  return preloadNamespace(commerceZhCN, COMMERCE_LOADERS, locale);
}

/** 拼团、秒杀、盲盒、循环卡与捆绑套餐 5 语种懒加载 Hook */
export function useCommerceI18n(): CommerceDict {
  return useNamespace(commerceZhCN, COMMERCE_LOADERS);
}
