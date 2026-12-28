/**
 * 键值配置草稿与后台查询刷新增量调和工具
 * 后台概览或通知查询自动刷新时，保留用户正在编辑的未保存字段，仅同步未修改的清洁字段，并在无实质变更时复用原对象引用。
 */
export function reconcileKeyValueDraft(
  prevDraft: Record<string, string>,
  lastServerSnapshot: Record<string, string>,
  nextServerRecord: Record<string, string>
): Record<string, string> {
  let changed = false;
  const nextDraft: Record<string, string> = { ...prevDraft };

  for (const [key, serverVal] of Object.entries(nextServerRecord)) {
    const hasPrev = Object.hasOwn(prevDraft, key);
    const hasServerPrev = Object.hasOwn(lastServerSnapshot, key);
    const isDirty = hasPrev && hasServerPrev && prevDraft[key] !== lastServerSnapshot[key];
    if (!hasPrev || !isDirty) {
      if (nextDraft[key] !== serverVal) {
        nextDraft[key] = serverVal;
        changed = true;
      }
    }
    lastServerSnapshot[key] = serverVal;
  }

  for (const oldKey of Object.keys(lastServerSnapshot)) {
    if (!Object.hasOwn(nextServerRecord, oldKey)) {
      const isDirty = Object.hasOwn(prevDraft, oldKey) && prevDraft[oldKey] !== lastServerSnapshot[oldKey];
      delete lastServerSnapshot[oldKey];
      if (!isDirty && Object.hasOwn(nextDraft, oldKey)) {
        delete nextDraft[oldKey];
        changed = true;
      }
    }
  }

  return changed ? nextDraft : prevDraft;
}
