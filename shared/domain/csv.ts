/**
 * 同构 CSV 单元格安全转义原语：
 * 统一拦截前导控制字符/空白（空格、Tab、CR、LF、VT、FF）及 = + - @ | 电子表格公式/DDE 注入前缀。
 */
function hasFormulaOrControlPrefix(str: string): boolean {
  if (!str) return false;
  const code = str.charCodeAt(0);
  if (code <= 0x20 || code === 0x7f) return true;
  const first = str[0];
  return (
    first === '=' ||
    first === '+' ||
    first === '-' ||
    first === '@' ||
    first === '|' ||
    first === '＝' ||
    first === '＋' ||
    first === '－' ||
    first === '＠' ||
    first === '｜'
  );
}

/** 转义单个 CSV 单元格并始终包裹双引号 */
export function escapeCsvCell(raw: unknown): string {
  const str = String(raw ?? '');
  const safe = hasFormulaOrControlPrefix(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** 将单行字段数组序列化为标准 RFC 4180 安全 CSV 行 */
export function formatCsvRow(cells: readonly unknown[]): string {
  return cells.map(escapeCsvCell).join(',');
}
