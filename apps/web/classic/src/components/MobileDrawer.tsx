import { type ReactNode, useLayoutEffect, useRef } from 'react';

export function MobileDrawer({
  open,
  title,
  onDismiss,
  position,
  children,
}: {
  open: boolean;
  title: string;
  onDismiss: () => void;
  position: 'bottom' | 'left';
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef(false);
  useLayoutEffect(() => {
    const drawer = ref.current;
    if (!open || !drawer) return;
    drawer.showModal();
    drawer.querySelector('button')?.focus({ preventScroll: true });
    return () => drawer.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      className={
        position === 'left'
          ? 'acct-mobile-drawer bg-black/40 backdrop-blur-[2px]'
          : 'acct-mobile-drawer flex-col justify-end bg-black/45'
      }
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      onPointerDown={(event) => {
        backdropPress.current = event.target === event.currentTarget && event.button === 0;
      }}
      onPointerUp={(event) => {
        if (backdropPress.current && event.target === event.currentTarget) onDismiss();
        backdropPress.current = false;
      }}
    >
      {children}
    </dialog>
  );
}
