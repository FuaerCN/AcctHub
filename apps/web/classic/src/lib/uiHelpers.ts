// 弹窗顶层（top-layer）辅助工具与延迟表单校验的 ARIA 同步

export { isSafeNavigateUrl, sanitizeSafeRedirectPath } from './navigation';

let supportsDisplayTransitionCache: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransitionCache = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransitionCache;
}

function supportsTopLayerExit(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay())
  );
}

const dialogReturnFocusMap = new WeakMap<HTMLDialogElement, HTMLElement | null>();
let lastFocusedOutsideDialog: HTMLElement | null = null;
let dialogFocusTrackerInstalled = false;

const FOCUSABLE_TRIGGER_SELECTOR =
  'button, a[href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

function recordOutsideTrigger(node: EventTarget | null): void {
  if (!(node instanceof Element)) return;
  if (node.closest('dialog')) return;
  const focusable = node.closest(FOCUSABLE_TRIGGER_SELECTOR);
  if (focusable instanceof HTMLElement) {
    lastFocusedOutsideDialog = focusable;
  } else if (node instanceof HTMLElement && node.tabIndex >= 0) {
    lastFocusedOutsideDialog = node;
  }
}

function ensureDialogFocusTracker(): void {
  if (
    dialogFocusTrackerInstalled ||
    typeof document === 'undefined' ||
    typeof document.addEventListener !== 'function'
  ) {
    return;
  }
  dialogFocusTrackerInstalled = true;
  document.addEventListener(
    'focusin',
    (e) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const enclosingDialog = target.closest('dialog');
      if (!enclosingDialog) {
        lastFocusedOutsideDialog = target;
      } else if (!dialogReturnFocusMap.has(enclosingDialog)) {
        dialogReturnFocusMap.set(enclosingDialog, lastFocusedOutsideDialog);
      }
    },
    true
  );
  // 兼容 Safari/macOS 点击按钮不先触发 focusin 的场景，确保首个弹窗关闭后仍可还原焦点
  document.addEventListener(
    'pointerdown',
    (e) => {
      recordOutsideTrigger(e.target);
    },
    true
  );
}

if (typeof document !== 'undefined') {
  ensureDialogFocusTracker();
}

/** 显式记录弹窗打开前的触发焦点元素，供关闭时确定性还原焦点 */
export function rememberDialogTrigger(dialog: HTMLDialogElement | null, trigger?: HTMLElement | null): void {
  if (!dialog) return;
  ensureDialogFocusTracker();
  const active =
    !trigger &&
    typeof document !== 'undefined' &&
    typeof HTMLElement !== 'undefined' &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body &&
    document.activeElement !== document.documentElement
      ? document.activeElement
      : null;
  const fallback = trigger ?? active ?? lastFocusedOutsideDialog;
  if (fallback && !dialog.contains(fallback)) {
    dialogReturnFocusMap.set(dialog, fallback);
  }
}

/** 以原生 Top-Layer 模式打开弹窗并在打开前锁定触发焦点元素（安全兼容无 showModal 的轻量测试/SSR 桩） */
export function openDialogModal(dialog: HTMLDialogElement | null, trigger?: HTMLElement | null): void {
  if (!dialog) return;
  rememberDialogTrigger(dialog, trigger);
  if (!dialog.open && typeof dialog.showModal === 'function') {
    dialog.showModal();
  }
}

function restoreDialogTriggerFocus(dialog: HTMLDialogElement): void {
  const opener = dialogReturnFocusMap.get(dialog);
  dialogReturnFocusMap.delete(dialog);
  if (!opener?.isConnected || typeof opener.focus !== 'function') return;
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (!active || active === document.body || active === document.documentElement || dialog.contains(active)) {
    opener.focus();
  }
}

export async function closeDialogSmoothly(dialog: HTMLDialogElement | null): Promise<void> {
  if (!dialog?.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 320)),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
  restoreDialogTriggerFocus(dialog);
}

export function attachDialogLightDismissFallback(
  dialog: HTMLDialogElement,
  onClose: () => void,
  canDismiss?: () => boolean
): () => void {
  ensureDialogFocusTracker();
  if (dialog.open && !dialogReturnFocusMap.has(dialog) && lastFocusedOutsideDialog) {
    dialogReturnFocusMap.set(dialog, lastFocusedOutsideDialog);
  }

  let closing = false;
  const triggerDismiss = () => {
    if (closing) return;
    if (canDismiss && !canDismiss()) return;
    closing = true;
    void closeDialogSmoothly(dialog)
      .then(onClose)
      .finally(() => {
        closing = false;
      });
  };

  const handleCancel = (e: Event) => {
    e.preventDefault();
    triggerDismiss();
  };
  const handleCloseEvent = () => {
    restoreDialogTriggerFocus(dialog);
  };
  dialog.addEventListener('cancel', handleCancel);
  dialog.addEventListener('close', handleCloseEvent);

  let cleanupPointer: (() => void) | null = null;
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        triggerDismiss();
      }
      pressedOutside = false;
    };
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointerup', onUp);
    cleanupPointer = () => {
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointerup', onUp);
    };
  }

  return () => {
    dialog.removeEventListener('cancel', handleCancel);
    dialog.removeEventListener('close', handleCloseEvent);
    cleanupPointer?.();
  };
}

/** WAI-ARIA 1.2 标签栏（role="tablist"）循环游标焦点与键盘方向键（ArrowLeft/Right/Home/End）切换处理器 */
export function handleRovingTabKeyDown<T extends string>(
  event: {
    key: string;
    currentTarget: HTMLElement;
    preventDefault: () => void;
  },
  tabIds: readonly T[],
  currentIndex: number,
  onSelect: (id: T) => void
): void {
  if (tabIds.length === 0) return;
  let nextIdx = -1;
  if (event.key === 'ArrowRight') nextIdx = (currentIndex + 1) % tabIds.length;
  else if (event.key === 'ArrowLeft') nextIdx = (currentIndex - 1 + tabIds.length) % tabIds.length;
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = tabIds.length - 1;
  else return;

  event.preventDefault();
  onSelect(tabIds[nextIdx]);
  const tablist = event.currentTarget.closest('[role="tablist"]') ?? event.currentTarget.parentElement;
  const tabButtons = tablist?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  const nextBtn = tabButtons?.[nextIdx];
  nextBtn?.focus();
  nextBtn?.scrollIntoView?.({ behavior: scrollBehavior(), inline: 'nearest', block: 'nearest' });
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true'
  );
}

/** 在自定义保活抽屉容器内约束 Tab / Shift+Tab 循环焦点，避免键盘焦点穿透至遮罩下方页面 */
export function trapContainerTabFocus(container: HTMLElement | null, event: KeyboardEvent): void {
  if (event.key !== 'Tab' || !container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * 按 modern-web-guidance 指引，使用单一 polite 实时区域将 aria-invalid 与 aria-describedby
 * 和 CSS :user-invalid 状态保持同步。
 */
export function initDeferredValidationSync(): () => void {
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.className = 'visually-hidden';
  document.body.appendChild(announcer);

  let announceTimer: ReturnType<typeof setTimeout> | undefined;
  let announcedField: Element | null = null;
  const flagged = new WeakSet<Element>();
  const announced = new WeakSet<Element>();

  const linkError = (el: HTMLElement, shown: boolean) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const announceError = (el: HTMLElement) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const errorEl = document.getElementById(errorId);
    if (!errorEl) return;
    clearTimeout(announceTimer);
    announcer.textContent = '';
    announcedField = el;
    announceTimer = setTimeout(() => {
      announcer.textContent = (errorEl.textContent || '').replace(/\s+/g, ' ').trim();
    }, 450);
  };

  const syncAria = (target: EventTarget | null, shouldAnnounce = false) => {
    if (!(target instanceof HTMLElement)) return;
    if (!target.matches('input, select, textarea')) return;

    let isInvalid = false;
    try {
      isInvalid = target.matches(':user-invalid');
    } catch {
      isInvalid = target.classList.contains('user-invalid-fallback');
    }

    if (isInvalid) {
      if (shouldAnnounce && !announced.has(target)) {
        announceError(target);
        announced.add(target);
      }
      target.setAttribute('aria-invalid', 'true');
      linkError(target, true);
      flagged.add(target);
    } else if (flagged.has(target) || target.getAttribute('aria-invalid') !== 'true') {
      target.setAttribute('aria-invalid', 'false');
      linkError(target, false);
      flagged.delete(target);
      announced.delete(target);
      if (announcedField === target) {
        clearTimeout(announceTimer);
        announcer.textContent = '';
      }
    }
  };

  const onBlur = (e: Event) => syncAria(e.target, true);
  const onInput = (e: Event) => {
    if (e.target instanceof HTMLElement && e.target.hasAttribute('aria-invalid')) {
      syncAria(e.target, false);
    }
  };
  const onInvalid = (e: Event) => {
    if (e.target instanceof HTMLElement) {
      announced.add(e.target);
      syncAria(e.target, false);
    }
  };

  document.addEventListener('blur', onBlur, true);
  document.addEventListener('input', onInput);
  document.addEventListener('invalid', onInvalid, true);

  return () => {
    document.removeEventListener('blur', onBlur, true);
    document.removeEventListener('input', onInput);
    document.removeEventListener('invalid', onInvalid, true);
    clearTimeout(announceTimer);
    announcer.remove();
  };
}

export function scrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
}
