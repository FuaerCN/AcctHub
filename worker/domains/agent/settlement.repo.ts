import { eq, inArray, sql } from 'drizzle-orm';
import { agents, agentTiers, siteSettings } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export interface AgentLineageNode {
  id: number;
  user_id: number;
  slug: string;
  brand_name: string;
  parent_agent_id: number | null;
  ancestor_path: string;
  discount_rate: number;
  status: string;
}

function mapJoinedLineageRow(row: {
  id: number;
  userId: number;
  slug: string;
  brandName: string;
  parentAgentId: number | null;
  ancestorPath: string;
  status: string;
  selfDiscountRate: number | null;
  parentDiscountRate: number | null;
}): AgentLineageNode {
  const selfRate = row.selfDiscountRate !== null ? Number(row.selfDiscountRate) : 0.9;
  const parentRate = row.parentDiscountRate !== null ? Number(row.parentDiscountRate) : 0;
  return {
    id: row.id,
    user_id: row.userId,
    slug: row.slug,
    brand_name: row.brandName,
    parent_agent_id: row.parentAgentId,
    ancestor_path: row.ancestorPath,
    status: row.status,
    discount_rate: Math.max(selfRate, parentRate),
  };
}

function lineageSelect(db: AppDatabase) {
  return db
    .select({
      id: agents.id,
      userId: agents.userId,
      slug: agents.slug,
      brandName: agents.brandName,
      parentAgentId: agents.parentAgentId,
      ancestorPath: agents.ancestorPath,
      status: agents.status,
      selfDiscountRate: agentTiers.discountRate,
      parentDiscountRate: sql<number | null>`(
        SELECT pt.discount_rate FROM agents pa
        LEFT JOIN agent_tiers pt ON pt.id = pa.tier_id
        WHERE pa.id = ${agents.parentAgentId}
        LIMIT 1
      )`,
    })
    .from(agents)
    .leftJoin(agentTiers, eq(agentTiers.id, agents.tierId));
}

export function parseAncestorIds(ancestorPath: string, excludeAgentId: number): number[] {
  const seen = new Set<number>();
  return String(ancestorPath || '/')
    .split('/')
    .filter(Boolean)
    .map((s) => Number(s))
    .filter((n) => {
      if (!Number.isFinite(n) || n <= 0 || n === excludeAgentId || seen.has(n)) return false;
      seen.add(n);
      return true;
    })
    .reverse();
}

/**
 * 自根祖先（ancestors 末尾）向直属父级（ancestors[0]）再到卖方节点逐层单调下推折率底线：
 * 严格保障任意 1..16 级代理树满足 root.discount_rate <= ... <= parent.discount_rate <= seller.discount_rate，
 * 避免中间某级折率配置失误时下级越过更高祖先底线造成多级折率倒挂。
 */
function propagateMonotonicLineageFloor(seller: AgentLineageNode, ancestors: AgentLineageNode[]): void {
  let runningFloor = 0;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const anc = ancestors[i];
    if (anc.discount_rate < runningFloor) {
      anc.discount_rate = runningFloor;
    } else {
      runningFloor = anc.discount_rate;
    }
  }
  if (seller.discount_rate < runningFloor) {
    seller.discount_rate = runningFloor;
  }
}

/**
 * 单次主键查询加载代理节点及其相对全祖先链钳位后的有效拿货折率：
 * - 1~2 级节点：单条 SQL 内联直属父级折率即可完成精确钳位；
 * - 3 级及以上节点：批量补查更高层祖先折率并自顶向下传播底线，消除隔代倒挂。
 */
export async function getAgentLineageNodeRepo(
  db: AppDatabase,
  agentId: number
): Promise<AgentLineageNode | null> {
  const [row] = await lineageSelect(db).where(eq(agents.id, agentId)).limit(1);
  if (!row) return null;
  const node = mapJoinedLineageRow(row);
  const ancestorIds = parseAncestorIds(node.ancestor_path, node.id).slice(0, 16);
  if (ancestorIds.length <= 1) {
    return node;
  }
  const ancRows = await db
    .select({ id: agents.id, discountRate: agentTiers.discountRate })
    .from(agents)
    .leftJoin(agentTiers, eq(agentTiers.id, agents.tierId))
    .where(inArray(agents.id, ancestorIds));
  for (const anc of ancRows) {
    const rate = anc.discountRate !== null ? Number(anc.discountRate) : 0.9;
    if (rate > node.discount_rate) {
      node.discount_rate = rate;
    }
  }
  return node;
}

/**
 * 批量加载代理祖先链（含环路保护、maxDepth 截断与自顶向下单调折率钳位）：
 * - 一级直属分站：1 次查询直接返回；
 * - 多级分站：2 次查询（1 次卖方节点 + 1 次 inArray 批量拉回全部祖先）代替 4*(N+1) 次串行往返。
 */
export async function loadAgentLineageChainRepo(
  db: AppDatabase,
  sellingAgentId: number,
  maxDepth = 16
): Promise<{ seller: AgentLineageNode; ancestors: AgentLineageNode[] } | null> {
  const [sellerRow] = await lineageSelect(db).where(eq(agents.id, sellingAgentId)).limit(1);
  if (!sellerRow) return null;
  const seller = mapJoinedLineageRow(sellerRow);

  if (!seller.parent_agent_id && seller.ancestor_path === '/') {
    return { seller, ancestors: [] };
  }

  const ancestorIds = parseAncestorIds(seller.ancestor_path, seller.id).slice(0, maxDepth);
  if (ancestorIds.length > 0) {
    const rows = await lineageSelect(db).where(inArray(agents.id, ancestorIds));
    const nodeMap = new Map<number, AgentLineageNode>(rows.map((r) => [r.id, mapJoinedLineageRow(r)]));
    const ancestors: AgentLineageNode[] = [];
    for (const ancId of ancestorIds) {
      const node = nodeMap.get(ancId);
      if (node) ancestors.push(node);
    }
    propagateMonotonicLineageFloor(seller, ancestors);
    return { seller, ancestors };
  }

  // 兜底回溯：仅当历史数据缺少 ancestor_path 但存在 parent_agent_id 时逐跳向上查询（带防环 visited）
  const ancestors: AgentLineageNode[] = [];
  const visited = new Set<number>([seller.id]);
  let curParentId: number | null = seller.parent_agent_id;
  while (curParentId && !visited.has(curParentId) && ancestors.length < maxDepth) {
    visited.add(curParentId);
    const [pRow] = await lineageSelect(db).where(eq(agents.id, curParentId)).limit(1);
    if (!pRow) break;
    const pNode = mapJoinedLineageRow(pRow);
    ancestors.push(pNode);
    curParentId = pNode.parent_agent_id;
  }
  propagateMonotonicLineageFloor(seller, ancestors);
  return { seller, ancestors };
}

/** 读取平台对下级代理开户/晋级费用的抽成比例（0 - 80%）。 */
export async function readSignupPlatformFeePctRepo(db: AppDatabase): Promise<number> {
  const row = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, 'agent_signup_platform_fee_pct'))
    .get();
  return Math.min(80, Math.max(0, Number(row?.value ?? 0) || 0));
}
