/**
 * 用户身份、代理等级、分站与提现类型定义（单源收敛至 ../../shared/contracts）
 */

import type {
  AgentInfoDto,
  AgentTierDto,
  AgentWithdrawalRecordDto,
  AuthUserDto,
  GlobalSaasPolicyDto,
  TenantDomainDto,
} from '../../shared/index';

export type TenantDomainItem = TenantDomainDto;
export type GlobalSaasPolicy = GlobalSaasPolicyDto;
export type AgentTierInfo = AgentTierDto;
export type AgentInfo = AgentInfoDto;
export type AgentWithdrawalRecord = AgentWithdrawalRecordDto;

export interface UserProfile extends Omit<AuthUserDto, 'site_agent_id' | 'total_recharged'> {
  buyer?: string;
  hold?: { id: string; title: string; wallet: number; promo: number };
  site_agent_id?: number;
  total_recharged?: number;
  agent?: AgentInfo | null;
  agent_tier?: AgentTierInfo | null;
}
