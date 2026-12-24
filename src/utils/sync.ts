/** Chữ ký của từng dòng ở lần tải gần nhất từ server, theo khoá 'bảng:mã dòng'. */
export type SyncSeen = Record<string, string>;

function signature(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${hash.toString(36)}`;
}

function rowKey(row: Record<string, unknown>): string {
  return String(row.id ?? [row.employeeId, row.date ?? row.period ?? row.year].filter(Boolean).join('__'));
}

/**
 * Lọc dữ liệu tải về, chỉ giữ những dòng đã đổi trên server kể từ lần tải trước, rồi ghi nhớ vào `seen`.
 * Dòng server không đổi thì bỏ qua, nhờ vậy lần tải định kỳ không đè mất thay đổi chưa đồng bộ trên máy.
 */
export function takeServerChanges(
  remote: Record<string, unknown>,
  seen: SyncSeen
): Record<string, unknown> {
  const isNew = (key: string, value: unknown) => {
    const sig = signature(value);
    if (seen[key] === sig) return false;
    seen[key] = sig;
    return true;
  };
  const changes: Record<string, unknown> = {};
  for (const [table, value] of Object.entries(remote)) {
    if (Array.isArray(value)) {
      changes[table] = value.filter(
        (row) => row && typeof row === 'object' && isNew(`${table}:${rowKey(row)}`, row)
      );
    } else if (value && typeof value === 'object' && isNew(table, value)) {
      changes[table] = value;
    }
  }
  return changes;
}
