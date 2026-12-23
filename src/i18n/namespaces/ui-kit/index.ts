import { type SupportedLocale, useNamespace } from '../../index';
import { type UiKitDict, uiKitZhCN } from './zh-CN';

const UI_KIT_LOADERS: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<UiKitDict>> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.uiKitZhTW),
  en: () => import('./en').then((m) => m.uiKitEn),
  ja: () => import('./ja').then((m) => m.uiKitJa),
  ko: () => import('./ko').then((m) => m.uiKitKo),
};

/** 通用 UI 原语、编辑器、品牌与商品预览 5 语种按需加载字典 Hook */
export function useUiKitI18n(): UiKitDict {
  return useNamespace(uiKitZhCN, UI_KIT_LOADERS);
}

export type { UiKitDict };
