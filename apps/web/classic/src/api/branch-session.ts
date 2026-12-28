import { getAuthScope } from './http';

// 同一主站会话可以管理多家分店，缓存只使用本次进入的编号，不保存令牌。
type Desk = { scope: string; slug: string; branch: string; token: string };
let revision = 0;
let active: (Desk & { id: number }) | undefined;
export function currentBranch() {
  return active?.scope === getAuthScope() ? active : undefined;
}
export function replaceBranch(next?: Desk) {
  const previous = active;
  active = next && { ...next, id: ++revision };
  return previous;
}
