import { type MutableRefObject, type SetStateAction, useEffect, useMemo, useRef, useState } from 'react';
import { fmt } from '../../i18n';
import type { useStorefrontI18n } from '../../i18n/namespaces/storefront';
import { toast } from '../../lib/toast';
import { useRestockSubscribeMutation } from '../../queries/storefront.queries';

/**
 * 缺货到货邮件订阅子状态机（含同步防连击锁与跨商品/跨规格/跨会话世代隔离）
 */
export function useCheckoutRestock(params: {
  initialEmail: string;
  checkoutKey: string;
  latestScopeRef: MutableRefObject<string>;
  sf: ReturnType<typeof useStorefrontI18n>;
  onSubmitError: (msg: string) => void;
}) {
  const { initialEmail, checkoutKey, latestScopeRef, sf, onSubmitError } = params;
  const restockSubscribeMutation = useRestockSubscribeMutation();

  const [restockEmail, setRestockEmailRaw] = useState(initialEmail);
  const setRestockEmailRef = useRef(setRestockEmailRaw);
  setRestockEmailRef.current = setRestockEmailRaw;
  const setRestockEmail = useMemo(
    () => (next: SetStateAction<string>) => {
      setRestockEmailRef.current(next);
    },
    []
  );
  const [restockDoneMsg, setRestockDoneMsg] = useState('');
  const [restockLoading, setRestockLoading] = useState(false);
  const restockBusyRef = useRef(false);
  const restockSeqRef = useRef(0);
  const latestActiveSpecIdRef = useRef('');

  useEffect(() => {
    return () => {
      restockSeqRef.current += 1;
      restockBusyRef.current = false;
    };
  }, []);

  const invalidateRestockState = useMemo(
    () =>
      (clearDoneMsg = true) => {
        restockSeqRef.current += 1;
        restockBusyRef.current = false;
        setRestockLoading(false);
        if (clearDoneMsg) {
          setRestockDoneMsg('');
        }
      },
    []
  );

  const subscribeRestockWithContext = async (ctx: { productId: number; specId?: string }) => {
    if (restockBusyRef.current) return;
    const trimmedEmail = restockEmail.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      onSubmitError(sf.restockEmailInvalid);
      return;
    }
    const reqScope = checkoutKey;
    const reqSpecId = ctx.specId ?? '';
    const reqSeq = ++restockSeqRef.current;
    restockBusyRef.current = true;
    setRestockLoading(true);
    onSubmitError('');
    try {
      const res = await restockSubscribeMutation.mutateAsync({
        product_id: ctx.productId,
        spec_id: ctx.specId,
        email: trimmedEmail,
      });
      if (
        restockSeqRef.current !== reqSeq ||
        latestScopeRef.current !== reqScope ||
        latestActiveSpecIdRef.current !== reqSpecId
      ) {
        return;
      }
      setRestockDoneMsg(res.message);
      toast.success(res.message || fmt(sf.restockDoneToast, { email: trimmedEmail }));
    } catch (err) {
      if (
        restockSeqRef.current !== reqSeq ||
        latestScopeRef.current !== reqScope ||
        latestActiveSpecIdRef.current !== reqSpecId
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : sf.errSubscribeFailed;
      onSubmitError(msg);
      toast.error(msg, { alertRole: false });
    } finally {
      if (restockSeqRef.current === reqSeq) {
        restockBusyRef.current = false;
        setRestockLoading(false);
      }
    }
  };

  return {
    restockEmail,
    setRestockEmail,
    restockDoneMsg,
    restockLoading,
    latestActiveSpecIdRef,
    invalidateRestockState,
    subscribeRestockWithContext,
  };
}
