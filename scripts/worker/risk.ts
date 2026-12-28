import {
  ipBlacklistCreateSchema,
  riskControlConfigSchema,
} from '../../apps/web/classic/shared/contracts/risk.contract';
import { type AdminRiskOverviewResponse, adminRiskApi } from '../../apps/web/classic/src/api/admin-risk.api';

const data: AdminRiskOverviewResponse = {
  config: riskControlConfigSchema.parse({}),
  ip_blacklist: [],
  events: [],
  live_metrics: { cards_5m: 2, cards_1h: 9, upstream_spend_today: 28, risk_review_orders: 0 },
};
let sequence = 0;
function record(event_type: string, summary: string) {
  data.events.unshift({
    id: ++sequence,
    event_type,
    summary,
    severity: 'info',
    order_no: '',
    buyer_ip: '',
    contact_email: '',
    detail_json: '{}',
    mail_alert_count: 0,
    created_at: new Date().toISOString(),
  });
  data.events.length = Math.min(data.events.length, 50);
}
const actions: Partial<typeof adminRiskApi> = {
  async getRiskOverview() {
    return structuredClone(data);
  },
  async updateRiskConfig(input) {
    data.config = riskControlConfigSchema.parse(input);
    record('config', '风控配置已更新');
    return { ok: true, config: data.config };
  },
  async switchEmergencyMode(emergency_mode, reason) {
    data.config = { ...data.config, emergency_mode };
    record(emergency_mode, reason || emergency_mode);
    return { ok: true, emergency_mode };
  },
  async addIpBlacklist(ip_pattern, reason = '') {
    const input = ipBlacklistCreateSchema.parse({ ip_pattern, reason });
    if (data.ip_blacklist.some((row) => row.ip_pattern === input.ip_pattern)) throw new Error('CONFLICT');
    const item = { ...input, id: ++sequence, created_by: 'admin', created_at: new Date().toISOString() };
    data.ip_blacklist.unshift(item);
    record('block', input.ip_pattern);
    return { ok: true, item };
  },
  async deleteIpBlacklist(id) {
    const item = data.ip_blacklist.find((row) => row.id === id);
    if (!item) throw new Error('STALE');
    data.ip_blacklist = data.ip_blacklist.filter((row) => row.id !== id);
    record('unblock', item.ip_pattern);
    return { ok: true };
  },
};
Object.assign(adminRiskApi, actions);
