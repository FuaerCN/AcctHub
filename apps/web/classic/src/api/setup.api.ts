import type { SetupInitializeInput } from '../../shared/index';
import { apiRequest } from './http';

export interface SetupStatusResponse {
  initialized: boolean;
  requires_setup: boolean;
  is_production: boolean;
  has_admin_secret: boolean;
}

export const setupApi = {
  status: () => apiRequest<SetupStatusResponse>('/api/setup/status'),

  initialize: (payload: SetupInitializeInput) =>
    apiRequest<{ ok: boolean; initialized: boolean; token: string }>('/api/setup/initialize', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
