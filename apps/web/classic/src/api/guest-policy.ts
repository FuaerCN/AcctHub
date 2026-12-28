import { z } from 'zod';
import { api } from '../../../shop';

const schema = z.object({
  enabled: z.boolean(),
  allowBranches: z.boolean(),
  version: z.int(),
  restricted: z.boolean(),
  overrides: z.record(z.string(), z.boolean()),
});
type GuestPolicy = z.infer<typeof schema>;
const path = '/manage/guest-policy';
export function getGuestPolicy(token: string, signal?: AbortSignal) {
  return api(schema, token, path, { signal });
}
export function updateGuestPolicy(
  token: string,
  input: Pick<GuestPolicy, 'version' | 'allowBranches' | 'enabled'>
) {
  return api(z.object({ ok: z.literal(true) }), token, path, { method: 'POST', body: JSON.stringify(input) });
}
export function productPolicy(policy: GuestPolicy, sku: string) {
  const value = policy.overrides[sku];
  return value === undefined ? 'inherit' : value ? 'allow' : 'members';
}
