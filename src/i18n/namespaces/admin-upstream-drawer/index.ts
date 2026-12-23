import { type SupportedLocale, useNamespace } from '../../index';
import { type AdminUpstreamDrawerDict, adminUpstreamDrawerZhCN } from './zh-CN';

const ADMIN_UPSTREAM_DRAWER_LOADERS: Record<
  Exclude<SupportedLocale, 'zh-CN'>,
  () => Promise<AdminUpstreamDrawerDict>
> = {
  'zh-TW': () => import('./zh-TW').then((m) => m.adminUpstreamDrawerZhTW),
  en: () => import('./en').then((m) => m.adminUpstreamDrawerEn),
  ja: () => import('./ja').then((m) => m.adminUpstreamDrawerJa),
  ko: () => import('./ko').then((m) => m.adminUpstreamDrawerKo),
};

/** 上游连接器配置抽屉 5 语种按需加载字典 Hook */
export function useAdminUpstreamDrawerI18n(): AdminUpstreamDrawerDict {
  return useNamespace(adminUpstreamDrawerZhCN, ADMIN_UPSTREAM_DRAWER_LOADERS);
}

export type { AdminUpstreamDrawerDict };
