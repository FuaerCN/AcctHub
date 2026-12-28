import { z } from 'zod';
import { api } from '../../../shop';
import { ok, post } from './branch';
import { session } from './orders.api';

const shop = z.object({ branch: z.uuid(), enabled: z.boolean(), revision: z.int(), slug: z.string() });
const row = z.object({ id: z.uuid(), source: z.string(), cents: z.string(), title: z.string() });
export const permissionList = () => api(z.array(shop), session(), '/upstream/permissions');
export const switchList = () => api(z.array(row), session(), '/upstream/alternatives');
export const toggleAccess = (s: z.infer<typeof shop>) =>
  api(
    ok,
    session(),
    '/upstream/permissions',
    post({ branch: s.branch, enabled: !s.enabled, revision: s.revision })
  );
export const switchSource = (id: string) =>
  api(
    z.object({ requestId: z.uuid(), state: z.enum(['imported', 'rejected', 'unknown', 'review']) }),
    session(),
    `/upstream/${z.uuid().parse(id)}/fallback`,
    post({})
  );
