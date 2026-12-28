const labels: Record<string, string[]> = {
  'zh-CN': ['取消', '确认'],
  'zh-TW': ['取消', '確認'],
  en: ['Cancel', 'Confirm'],
  ja: ['キャンセル', '確認'],
  ko: ['취소', '확인'],
};
export function askDecision(message: string): Promise<boolean> {
  if (document.querySelector('dialog[data-decision]')) return Promise.resolve(false);
  const dialog = document.createElement('dialog');
  dialog.dataset.decision = '';
  const description = document.createElement('p');
  description.textContent = message;
  description.id = 'decision-message';
  dialog.setAttribute('aria-labelledby', description.id);
  dialog.append(description);
  const [cancel, confirm] = labels[document.documentElement.lang] ?? labels.en;
  for (const [action, label] of [
    ['cancel', cancel],
    ['confirm', confirm],
  ]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.choice = action;
    if (action === 'cancel') {
      button.className = 'plain';
      button.autofocus = true;
    }
    button.onclick = () => dialog.close(action);
    dialog.append(button);
  }
  document.body.append(dialog);
  return new Promise((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'confirm');
    };
    dialog.showModal();
  });
}
export function formError(form: HTMLFormElement, message: string) {
  const error = form.querySelector('[data-form-error]') ?? document.createElement('p');
  error.setAttribute('role', 'alert');
  error.setAttribute('data-form-error', '');
  error.textContent = message;
  form.append(error);
  form.addEventListener('input', () => error.remove(), { once: true });
}
