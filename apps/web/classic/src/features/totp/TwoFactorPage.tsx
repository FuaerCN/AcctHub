/**
 * 离线 2FA 动态验证码生成器与加密密钥箱主页面（基于 TanStack Query v5）
 */

import { Cloud, HardDrive } from 'lucide-react';
import type React from 'react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmt } from '../../i18n';
import { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { useTotpI18n } from '../../i18n/namespaces/totp';
import { toast } from '../../lib/toast';
import {
  buildOtpAuthUri,
  cleanSecret,
  generateRandomBase32Secret,
  generateTOTP,
  parseOtpAuthUri,
} from '../../lib/totp';
import { takeTotpHandoff } from '../../lib/totp-handoff';
import {
  useTotpVaultAddMutation,
  useTotpVaultBatchMutation,
  useTotpVaultDeleteMutation,
  useTotpVaultQuery,
} from '../../queries/account.queries';
import type { TotpVaultItem, UserProfile } from '../../types';
import { TotpGeneratorCard } from './TotpGeneratorCard';

const LazyTotpModals = lazy(() => import('./TotpModals').then((m) => ({ default: m.TotpModals })));
const LazyTotpVaultPanel = lazy(() =>
  import('./TotpVaultPanel').then((m) => ({ default: m.TotpVaultPanel }))
);

import {
  classifyTotpVaultError,
  loadLocalTotpVault,
  parseBatchTotpLines,
  saveLocalTotpVault,
  TOTP_VAULT_LIMIT,
} from './totp-vault.storage';

export function TwoFactorPage({ user }: { user?: UserProfile | null }) {
  const sf = useStorefrontI18n();
  const tp = useTotpI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const [secretInput, setSecretInput] = useState('');
  const [issuer, setIssuer] = useState('');
  const [accountName, setAccountName] = useState('');
  const [digits, setDigits] = useState<6 | 8>(6);
  const [period, setPeriod] = useState<30 | 60>(30);

  const [code, setCode] = useState('------');
  const [nextCode, setNextCode] = useState('------');
  const [remaining, setRemaining] = useState(30);
  const [progress, setProgress] = useState(1);
  const [error, setError] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrZoomOpen, setQrZoomOpen] = useState(false);
  const secretInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const userGenRef = useRef(0);
  const savingRef = useRef(false);
  const batchImportingRef = useRef(false);
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const prevUserIdRef = useRef<number | null>(user?.id ?? null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      userGenRef.current += 1;
      savingRef.current = false;
      batchImportingRef.current = false;
      deletingIdsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const currentUserId = user?.id ?? null;
    if (prevUserIdRef.current !== null && prevUserIdRef.current !== currentUserId) {
      userGenRef.current += 1;
      savingRef.current = false;
      batchImportingRef.current = false;
      deletingIdsRef.current.clear();
      setSavingVault(false);
      setBatchImporting(false);
      setSecretInput('');
      setIssuer('');
      setAccountName('');
      setError('');
      setQrDataUrl('');
      setQrZoomOpen(false);
      setBatchText('');
      setBatchError('');
      setBatchOpen(false);
    }
    prevUserIdRef.current = currentUserId;
  }, [user?.id]);

  const [localItems, setLocalItems] = useState<TotpVaultItem[]>(() => loadLocalTotpVault());
  const cloudVaultQuery = useTotpVaultQuery(Boolean(user));
  const vaultAddMutation = useTotpVaultAddMutation();
  const vaultBatchMutation = useTotpVaultBatchMutation();
  const vaultDeleteMutation = useTotpVaultDeleteMutation();
  const vaultItems = useMemo(
    () => (user ? (cloudVaultQuery.data?.items ?? []) : localItems),
    [user, cloudVaultQuery.data, localItems]
  );
  const vaultLoading = Boolean(user && cloudVaultQuery.isLoading);

  const [vaultCodes, setVaultCodes] = useState<Record<string, { code: string; remaining: number }>>({});
  const [savingVault, setSavingVault] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [batchImporting, setBatchImporting] = useState(false);
  const [batchError, setBatchError] = useState('');
  const mainTotpCacheRef = useRef<{
    sig: string;
    counter: number;
    code: string;
    nextCode: string;
    error: string;
  } | null>(null);
  const vaultTotpCacheRef = useRef<Map<string, { sig: string; counter: number; code: string }>>(new Map());

  const showToast = (msg: string) => {
    toast.auto(msg);
  };

  useEffect(() => {
    const handoff = takeTotpHandoff();
    if (handoff) {
      setSecretInput(handoff.secret);
      setIssuer(handoff.issuer || '');
      setAccountName(handoff.account || '');
    }
    if (['secret', 'issuer', 'account'].some((key) => searchParams.has(key))) {
      const next = new URLSearchParams(searchParams);
      for (const key of ['secret', 'issuer', 'account']) next.delete(key);
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const handleSecretChange = (val: string) => {
    const nonEmptyLines = val
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (nonEmptyLines.length > 1) {
      setBatchText(nonEmptyLines.join('\n'));
      setBatchOpen(true);
      showToast(fmt(tp.detectedLinesToast, { count: nonEmptyLines.length }));
      return;
    }
    const single = val.trim();
    if (single.toLowerCase().startsWith('otpauth://')) {
      const parsed = parseOtpAuthUri(single);
      if (parsed.secret) setSecretInput(parsed.secret);
      if (parsed.issuer) setIssuer(parsed.issuer);
      if (parsed.account) setAccountName(parsed.account);
      setDigits(parsed.digits === 8 ? 8 : 6);
      setPeriod(parsed.period === 60 ? 60 : 30);
    } else {
      setSecretInput(val);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        showToast(tp.clipboardEmptyToast);
        return;
      }
      handleSecretChange(text);
    } catch {
      secretInputRef.current?.focus();
      showToast(tp.pasteHotkeyToast);
    }
  };

  const cleanedSecret = useMemo(() => cleanSecret(secretInput), [secretInput]);
  const otpAuthUri = useMemo(() => {
    if (cleanedSecret.length < 8) return '';
    return buildOtpAuthUri({ secret: cleanedSecret, issuer, account: accountName, digits, period });
  }, [cleanedSecret, issuer, accountName, digits, period]);

  useEffect(() => {
    if (!otpAuthUri) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    void import('qrcode')
      .then((m) =>
        m.default.toDataURL(otpAuthUri, {
          width: 280,
          margin: 2,
          color: { dark: '#141413', light: '#FFFFFF' },
        })
      )
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [otpAuthUri]);

  // 1000ms 倒计时刷新，仅在跨越周期边界（counter 变化）或密钥配置变更时重算 WebCrypto
  useEffect(() => {
    let active = true;
    const tick = async () => {
      const nowSec = Math.floor(Date.now() / 1000);
      if (cleanedSecret.length >= 8) {
        const mainCounter = Math.floor(nowSec / period);
        const mainRemaining = period - (nowSec % period);
        const mainProgress = mainRemaining / period;
        const sig = `${cleanedSecret}|${period}|${digits}`;
        const cached = mainTotpCacheRef.current;

        if (cached && cached.sig === sig && cached.counter === mainCounter) {
          if (active) {
            setCode(cached.code);
            setNextCode(cached.nextCode);
            setRemaining(mainRemaining);
            setProgress(mainProgress);
            setError(cached.error);
          }
        } else {
          try {
            const res = await generateTOTP(cleanedSecret, period, digits);
            const nextCache = {
              sig,
              counter: mainCounter,
              code: res.code,
              nextCode: res.nextCode,
              error: '',
            };
            mainTotpCacheRef.current = nextCache;
            if (active) {
              setCode(res.code);
              setNextCode(res.nextCode);
              setRemaining(res.remaining);
              setProgress(res.progress);
              setError('');
            }
          } catch (err) {
            const rawMsg = err instanceof Error ? err.message : '';
            const errMsg =
              rawMsg === 'INVALID_BASE32_SECRET' ? tp.minLengthSecretErr : rawMsg || tp.invalidSecretErr;
            mainTotpCacheRef.current = {
              sig,
              counter: mainCounter,
              code: '------',
              nextCode: '------',
              error: errMsg,
            };
            if (active) {
              setCode('------');
              setNextCode('------');
              setRemaining(mainRemaining);
              setProgress(mainProgress);
              setError(errMsg);
            }
          }
        }
      } else {
        mainTotpCacheRef.current = null;
        setCode('------');
        setNextCode('------');
        setError(secretInput.trim() ? tp.minLengthSecretErr : '');
      }

      if (vaultItems.length > 0) {
        const activeIds = new Set(vaultItems.map((i) => i.id));
        for (const cachedId of vaultTotpCacheRef.current.keys()) {
          if (!activeIds.has(cachedId)) vaultTotpCacheRef.current.delete(cachedId);
        }
        const nextMap: Record<string, { code: string; remaining: number }> = {};
        await Promise.all(
          vaultItems.map(async (item) => {
            const rawPeriod = item.period || 30;
            const safePeriod =
              Number.isFinite(rawPeriod) && rawPeriod > 0 ? Math.min(300, Math.floor(rawPeriod)) : 30;
            const safeDigits = item.digits === 8 ? 8 : 6;
            const itemCounter = Math.floor(nowSec / safePeriod);
            const itemRemaining = safePeriod - (nowSec % safePeriod);
            const itemSig = `${item.secret}|${safePeriod}|${safeDigits}`;
            const cached = vaultTotpCacheRef.current.get(item.id);
            if (cached && cached.sig === itemSig && cached.counter === itemCounter) {
              nextMap[item.id] = { code: cached.code, remaining: itemRemaining };
              return;
            }
            try {
              const r = await generateTOTP(item.secret, safePeriod, safeDigits);
              vaultTotpCacheRef.current.set(item.id, { sig: itemSig, counter: itemCounter, code: r.code });
              nextMap[item.id] = { code: r.code, remaining: r.remaining };
            } catch {
              vaultTotpCacheRef.current.set(item.id, {
                sig: itemSig,
                counter: itemCounter,
                code: '------',
              });
              nextMap[item.id] = { code: '------', remaining: safePeriod };
            }
          })
        );
        if (active) setVaultCodes(nextMap);
      } else {
        vaultTotpCacheRef.current.clear();
        setVaultCodes((prev) => (Object.keys(prev).length > 0 ? {} : prev));
      }
    };
    let timer: number | null = null;
    const stopTicker = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const startTicker = () => {
      if (timer !== null || document.visibilityState === 'hidden') return;
      timer = window.setInterval(() => {
        void tick();
      }, 1000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopTicker();
      } else {
        void tick();
        startTicker();
      }
    };
    if (document.visibilityState !== 'hidden') {
      void tick();
      startTicker();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      stopTicker();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [cleanedSecret, secretInput, period, digits, vaultItems, tp.invalidSecretErr, tp.minLengthSecretErr]);

  const formatVaultError = (err: unknown) => {
    const kind = classifyTotpVaultError(err);
    if (kind === 'limit') return fmt(tp.localVaultFullErr, { limit: TOTP_VAULT_LIMIT });
    if (kind === 'message') return (err as Error).message;
    return tp.saveFailedErr;
  };

  const handleSaveCurrent = async () => {
    if (cleanedSecret.length < 8 || savingRef.current) return;
    const reqGen = userGenRef.current;
    savingRef.current = true;
    toast.clearErrors();
    setSavingVault(true);
    try {
      const labelIssuer = issuer.trim() || tp.defaultAccountIssuer;
      const labelAccount = accountName.trim() || `${cleanedSecret.slice(0, 6)}...`;
      if (user) {
        await vaultAddMutation.mutateAsync({
          issuer: labelIssuer,
          account_name: labelAccount,
          secret: cleanedSecret,
          digits,
          period,
        });
        if (!mountedRef.current || userGenRef.current !== reqGen) return;
        showToast(tp.savedCloudToast);
      } else {
        const next: TotpVaultItem[] = [
          {
            id: crypto.randomUUID(),
            issuer: labelIssuer,
            account_name: labelAccount,
            secret: cleanedSecret,
            digits,
            period,
          },
          ...localItems.filter((x) => x.secret !== cleanedSecret),
        ];
        saveLocalTotpVault(next);
        setLocalItems(next);
        showToast(tp.savedLocalToast);
      }
    } catch (err) {
      if (!mountedRef.current || userGenRef.current !== reqGen) return;
      toast.error(formatVaultError(err));
    } finally {
      if (userGenRef.current === reqGen) {
        savingRef.current = false;
        if (mountedRef.current) setSavingVault(false);
      }
    }
  };

  const handleDeleteVault = async (id: string) => {
    if (deletingIdsRef.current.has(id)) return;
    const reqGen = userGenRef.current;
    deletingIdsRef.current.add(id);
    try {
      if (user) await vaultDeleteMutation.mutateAsync(id);
      else {
        const next = localItems.filter((x) => x.id !== id);
        saveLocalTotpVault(next);
        setLocalItems(next);
      }
    } catch {
      if (mountedRef.current && userGenRef.current === reqGen) toast.error(tp.saveFailedErr);
    } finally {
      if (userGenRef.current === reqGen) deletingIdsRef.current.delete(id);
    }
  };

  const handleBatchImport = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (batchImportingRef.current) return;
    setBatchError('');
    const parsedItems = parseBatchTotpLines(batchText, tp.importFallbackSingle, tp.importFallbackBatch);
    if (parsedItems.length === 0) return setBatchError(tp.batchEmptyErr);
    if (user && parsedItems.length > TOTP_VAULT_LIMIT)
      return setBatchError(fmt(tp.batchLimitErr, { limit: TOTP_VAULT_LIMIT }));
    const reqGen = userGenRef.current;
    batchImportingRef.current = true;
    setBatchImporting(true);
    try {
      if (user) {
        const res = await vaultBatchMutation.mutateAsync(parsedItems);
        if (!mountedRef.current || userGenRef.current !== reqGen) return;
        showToast(fmt(tp.batchCloudSuccessToast, { count: res.imported }));
      } else {
        const existingSet = new Set(localItems.map((v) => v.secret));
        const additions = parsedItems
          .filter((item) => !existingSet.has(item.secret) && existingSet.add(item.secret))
          .map((item) => ({ ...item, id: crypto.randomUUID() }));
        const next = [...additions, ...localItems];
        saveLocalTotpVault(next);
        setLocalItems(next);
        showToast(fmt(tp.batchLocalSuccessToast, { count: additions.length }));
      }
      setBatchText('');
      setBatchOpen(false);
    } catch (err) {
      if (!mountedRef.current || userGenRef.current !== reqGen) return;
      setBatchError(formatVaultError(err));
    } finally {
      if (userGenRef.current === reqGen) {
        batchImportingRef.current = false;
        if (mountedRef.current) setBatchImporting(false);
      }
    }
  };

  const handleDownloadQr = () => {
    if (!qrDataUrl) return;
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = `2fa-${(issuer || 'accthub').replace(/[^a-z0-9_-]/gi, '')}.png`;
    a.click();
  };

  const hasValidCode = cleanedSecret.length >= 8 && code !== '------' && !error;

  return (
    <main className="max-w-[1160px] mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div>
          <h1 className="font-editorial text-3xl font-semibold tracking-tight">{sf.totpTitle}</h1>
          <p className="text-xs sm:text-sm mt-1.5" style={{ color: 'var(--ink-secondary)' }}>
            {sf.totpSubtitle}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-xs font-medium"
            style={{
              borderColor: 'var(--border-color)',
              backgroundColor: 'var(--bg-surface)',
              color: user ? 'var(--success)' : 'var(--ink-secondary)',
            }}
          >
            {user ? <Cloud className="w-3.5 h-3.5" /> : <HardDrive className="w-3.5 h-3.5" />}
            {user ? sf.totpCloudSync : sf.totpGuestLocal}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <TotpGeneratorCard
          secretInputRef={secretInputRef}
          secretInput={secretInput}
          cleanedSecret={cleanedSecret}
          issuer={issuer}
          accountName={accountName}
          digits={digits}
          period={period}
          code={code}
          nextCode={nextCode}
          remaining={remaining}
          progress={progress}
          error={error}
          qrDataUrl={qrDataUrl}
          otpAuthUri={otpAuthUri}
          savingVault={savingVault}
          onSecretChange={handleSecretChange}
          onMultiLinePaste={(lines) => {
            setBatchText(lines.join('\n'));
            setBatchOpen(true);
            showToast(fmt(tp.detectedLinesToast, { count: lines.length }));
          }}
          onPasteClipboard={() => void handlePasteClipboard()}
          onGenerateRandom={() => {
            setSecretInput(generateRandomBase32Secret(32));
            if (!issuer.trim()) setIssuer('Google');
          }}
          onDigitsChange={setDigits}
          onPeriodChange={setPeriod}
          onIssuerChange={setIssuer}
          onAccountNameChange={setAccountName}
          onClearSecret={() => {
            setSecretInput('');
            setError('');
            secretInputRef.current?.focus();
          }}
          onSaveCurrent={() => void handleSaveCurrent()}
          onOpenQrZoom={() => setQrZoomOpen(true)}
          onDownloadQr={handleDownloadQr}
        />

        <Suspense
          fallback={
            <div className="lg:col-span-5 paper-card rounded-2xl p-6 h-64 animate-pulse bg-[var(--bg-subtle)]" />
          }
        >
          <LazyTotpVaultPanel
            user={user}
            vaultItems={vaultItems}
            vaultLoading={vaultLoading}
            vaultCodes={vaultCodes}
            hasValidCode={hasValidCode}
            savingVault={savingVault}
            onSelectVaultItem={(item) => {
              setSecretInput(item.secret);
              setIssuer(item.issuer);
              setAccountName(item.account_name);
              setDigits(item.digits === 8 ? 8 : 6);
              setPeriod(item.period === 60 ? 60 : 30);
            }}
            onSaveCurrent={() => void handleSaveCurrent()}
            onFocusSecretPrompt={() => {
              secretInputRef.current?.focus();
              showToast(tp.focusPromptToast);
            }}
            onOpenBatchImport={() => {
              setBatchError('');
              setBatchOpen(true);
            }}
            onDeleteItem={(id) => void handleDeleteVault(id)}
          />
        </Suspense>
      </div>

      {(qrZoomOpen || batchOpen) && (
        <Suspense fallback={null}>
          <LazyTotpModals
            qrZoomOpen={qrZoomOpen}
            qrDataUrl={qrDataUrl}
            issuer={issuer}
            accountName={accountName}
            onCloseQrZoom={() => setQrZoomOpen(false)}
            batchOpen={batchOpen}
            batchText={batchText}
            batchImporting={batchImporting}
            batchError={batchError}
            onBatchTextChange={setBatchText}
            onBatchSubmit={(e) => void handleBatchImport(e)}
            onCloseBatch={() => setBatchOpen(false)}
          />
        </Suspense>
      )}
    </main>
  );
}
