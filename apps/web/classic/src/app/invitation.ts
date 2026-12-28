import { z } from 'zod';

const params = new URLSearchParams(location.search);
const key = `accthub.invite.${params.get('shop') ?? 'main'}`;
const invite = z.uuid().toLowerCase();

export function rememberInvitation() {
  const result = invite.safeParse(params.get('ref') ?? params.get('invite'));
  if (result.success) localStorage.setItem(key, result.data);
}

export function invitation() {
  const result = invite.safeParse(params.get('ref') ?? params.get('invite') ?? localStorage.getItem(key));
  return result.success ? result.data : '';
}
