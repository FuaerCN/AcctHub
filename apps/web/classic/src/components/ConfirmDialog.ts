export interface ConfirmOptions {
  title: string;
  description: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'accent';
}

export interface PendingConfirm extends ConfirmOptions {
  resolve: (accepted: boolean) => void;
}

type ConfirmListener = (req: PendingConfirm | null) => void;

let currentPending: PendingConfirm | null = null;
const listeners = new Set<ConfirmListener>();

export function subscribeConfirm(listener: ConfirmListener): () => void {
  listeners.add(listener);
  listener(currentPending);
  return () => {
    listeners.delete(listener);
  };
}

export function clearPendingConfirm(): void {
  currentPending = null;
  for (const fn of listeners) fn(null);
}

/**
 * 在站内任意位置打开统一风格的确认对话框。
 * 以带主题样式的原生 <dialog> 替代浏览器 window.confirm()。
 */
export function openConfirm(options: ConfirmOptions): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    if (currentPending || listeners.size === 0) {
      resolve(false);
      return;
    }
    currentPending = { ...options, resolve };
    for (const fn of listeners) fn(currentPending);
  });
}
