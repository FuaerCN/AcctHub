import { type SupportedLocale, useNamespace } from '../../index';
import { type AdminUpstreamDict, adminUpstreamZhCN } from './zh-CN';

const ADMIN_UPSTREAM_LOADERS: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<AdminUpstreamDict>> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.adminUpstreamZhTW),
  en: () => import('./en').then((m) => m.adminUpstreamEn),
  ja: () => import('./ja').then((m) => m.adminUpstreamJa),
  ko: () => import('./ko').then((m) => m.adminUpstreamKo),
};

/** 上游直采与路由主面板 5 语种按需加载字典 Hook */
export function useAdminUpstreamI18n(): AdminUpstreamDict {
  return useNamespace(adminUpstreamZhCN, ADMIN_UPSTREAM_LOADERS);
}

export type { AdminUpstreamDict };
