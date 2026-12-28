import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { matchSupportedLocale, normalizeLocale } from '../../shared/domain/i18n';
import { zhCN } from './locales/zh-CN';
import { type I18nMessages, LOCALE_OPTIONS, type SupportedLocale } from './types';

export { type I18nMessages, LOCALE_OPTIONS, type SupportedLocale };

const LANG_STORAGE_KEY = 'accthub_lang';

const localeCache = new Map<SupportedLocale, I18nMessages>([['zh-CN', zhCN]]);
const inflightLocaleCache = new Map<SupportedLocale, Promise<I18nMessages>>();
const namespaceCache = new WeakMap<object, Map<SupportedLocale, Record<string, string>>>();
const inflightNamespaceCache = new WeakMap<object, Map<SupportedLocale, Promise<Record<string, string>>>>();

function readCachedNamespace<T extends Record<string, string>>(
  defaultDict: T,
  locale: SupportedLocale
): T | undefined {
  if (locale === 'zh-CN') return defaultDict;
  return namespaceCache.get(defaultDict)?.get(locale) as T | undefined;
}

function writeCachedNamespace<T extends Record<string, string>>(
  defaultDict: T,
  locale: SupportedLocale,
  loaded: T
): T {
  const merged = { ...defaultDict, ...loaded };
  let byLocale = namespaceCache.get(defaultDict);
  if (!byLocale) {
    byLocale = new Map<SupportedLocale, Record<string, string>>();
    namespaceCache.set(defaultDict, byLocale);
  }
  byLocale.set(locale, merged);
  return merged;
}

/**
 * 动态加载非默认语种根字典，并对并发请求做 Promise 去重
 */
export function loadLocaleMessages(locale: SupportedLocale): Promise<I18nMessages> {
  const cached = localeCache.get(locale);
  if (cached) return Promise.resolve(cached);

  const existingInflight = inflightLocaleCache.get(locale);
  if (existingInflight) return existingInflight;

  const task = (async () => {
    let loaded: I18nMessages = zhCN;
    if (locale === 'zh-TW') {
      loaded = (await import('./locales/zh-TW')).zhTW;
    } else if (locale === 'en') {
      loaded = (await import('./locales/en')).en;
    } else if (locale === 'ja') {
      loaded = (await import('./locales/ja')).ja;
    } else if (locale === 'ko') {
      loaded = (await import('./locales/ko')).ko;
    }
    const merged = { ...zhCN, ...loaded };
    localeCache.set(locale, merged);
    return merged;
  })().finally(() => {
    inflightLocaleCache.delete(locale);
  });

  inflightLocaleCache.set(locale, task);
  return task;
}

/**
 * 按命名空间与目标语种预加载字典：
 * 1) 同一字典与语种的并发调用合并为共享 Promise，避免重复加载与对象拷贝；
 * 2) 悬停预热可提前将目标语种字典写入 WeakMap 缓存，打开时直接同步读取。
 */
export function preloadNamespace<T extends Record<string, string>>(
  defaultDict: T,
  loaders: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<T>>,
  locale: SupportedLocale
): Promise<T> {
  if (locale === 'zh-CN') return Promise.resolve(defaultDict);
  const cached = readCachedNamespace(defaultDict, locale);
  if (cached) return Promise.resolve(cached);

  let inflightByLocale = inflightNamespaceCache.get(defaultDict);
  if (!inflightByLocale) {
    inflightByLocale = new Map<SupportedLocale, Promise<Record<string, string>>>();
    inflightNamespaceCache.set(defaultDict, inflightByLocale);
  }
  const existing = inflightByLocale.get(locale) as Promise<T> | undefined;
  if (existing) return existing;

  const task = loaders[locale]()
    .then((loaded) => writeCachedNamespace(defaultDict, locale, loaded))
    .finally(() => {
      inflightNamespaceCache.get(defaultDict)?.delete(locale);
    });
  inflightByLocale.set(locale, task);
  return task;
}

export function getStoredLocale(): SupportedLocale {
  try {
    if (typeof window !== 'undefined' && window.location?.search) {
      const queryLang = new URLSearchParams(window.location.search).get('lang');
      const matchedQuery = matchSupportedLocale(queryLang);
      if (matchedQuery) return matchedQuery;
    }
    return normalizeLocale(localStorage.getItem(LANG_STORAGE_KEY));
  } catch {
    return 'zh-CN';
  }
}

function persistLocale(locale: SupportedLocale): void {
  try {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = locale;
    }
    localStorage.setItem(LANG_STORAGE_KEY, locale);
  } catch {
    // 忽略无存储权限环境
  }
}

if (typeof window !== 'undefined') {
  const bootLocale = getStoredLocale();
  if (typeof document !== 'undefined') {
    document.documentElement.lang = bootLocale;
  }
  if (bootLocale !== 'zh-CN') {
    void loadLocaleMessages(bootLocale).catch(() => undefined);
  }
}

/** 轻量模板插值工具，支持 {key} 占位替换为真实动态参数 */
export function fmt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => (k in vars ? String(vars[k]) : `{${k}}`));
}

/** 简体中文默认语种的 HTTP 状态码兜底提示（供 src/api/http.ts 同步消费） */
export function resolveZhHttpStatusFallback(status: number): string {
  if (status === 401) return '登录状态已失效，请重新登录';
  if (status === 403) return '权限不足或访问受限';
  if (status === 404) return '请求的资源不存在';
  if (status === 429) return '请求过于频繁，请稍后再试';
  return `请求失败 (HTTP ${status})`;
}

interface I18nContextValue {
  locale: SupportedLocale;
  messages: I18nMessages;
  setLocale: (next: SupportedLocale) => void;
}

const I18nContext = createContext<I18nContextValue>({
  locale: 'zh-CN',
  messages: zhCN,
  setLocale: () => undefined,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<SupportedLocale>(() => getStoredLocale());
  const [messages, setMessages] = useState<I18nMessages>(() => localeCache.get(getStoredLocale()) || zhCN);
  const switchSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      switchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const seq = switchSeqRef.current;
    persistLocale(locale);
    const cached = localeCache.get(locale);
    if (cached) {
      setMessages(cached);
      return () => {
        active = false;
      };
    }
    void loadLocaleMessages(locale)
      .then((loaded) => {
        if (active && mountedRef.current && switchSeqRef.current === seq) setMessages(loaded);
      })
      .catch(() => {
        if (active && mountedRef.current && switchSeqRef.current === seq) setMessages(zhCN);
      });
    return () => {
      active = false;
    };
  }, [locale]);

  const setLocale = useCallback((next: SupportedLocale) => {
    const normalized = normalizeLocale(next);
    const seq = ++switchSeqRef.current;
    const cached = localeCache.get(normalized);
    if (cached) {
      persistLocale(normalized);
      setMessages(cached);
      setLocaleState(normalized);
      return;
    }
    void loadLocaleMessages(normalized)
      .then((loaded) => {
        if (!mountedRef.current || switchSeqRef.current !== seq) return;
        persistLocale(normalized);
        setMessages(loaded);
        setLocaleState(normalized);
      })
      .catch(() => {
        // 语种分片加载失败时保持当前可用语种与字典一致，不污染 localStorage 或 <html lang>
      });
  }, []);

  const contextValue = useMemo(() => ({ locale, messages, setLocale }), [locale, messages, setLocale]);

  return <I18nContext.Provider value={contextValue}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}

/**
 * 按命名空间懒加载 5 语种字典 Hook，使用 WeakMap 内存缓存与并发 Promise 去重
 */
export function useNamespace<T extends Record<string, string>>(
  defaultDict: T,
  loaders: Record<Exclude<SupportedLocale, 'zh-CN'>, () => Promise<T>>
): T {
  const { locale } = useI18n();
  const loadersRef = useRef(loaders);
  loadersRef.current = loaders;

  const [dict, setDict] = useState<T>(() => readCachedNamespace(defaultDict, locale) ?? defaultDict);

  useEffect(() => {
    if (locale === 'zh-CN') {
      setDict(defaultDict);
      return;
    }
    const cached = readCachedNamespace(defaultDict, locale);
    if (cached) {
      setDict(cached);
      return;
    }
    let active = true;
    void preloadNamespace(defaultDict, loadersRef.current, locale)
      .then((merged) => {
        if (active) setDict(merged);
      })
      .catch(() => {
        if (active) setDict(defaultDict);
      });
    return () => {
      active = false;
    };
  }, [locale, defaultDict]);

  return readCachedNamespace(defaultDict, locale) ?? dict;
}
