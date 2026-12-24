/** Chữ ký của từng dòng ở lần tải gần nhất từ server, theo khoá 'bảng:mã dòng'. */
export type SyncSeen = Record<string, string>;

function signature(value: unknown): string {
  const text = JSON.stringify(value);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${hash.toString(36)}`;
}

function rowKey(row: Record<string, unknown>): string | null {
  if (row.id != null && String(row.id).trim() !== '') return String(row.id);
  const composite = [row.employeeId, row.date ?? row.period ?? row.year]
    .filter((v) => v != null && String(v).trim() !== '')
    .join('__');
  if (composite) return composite;
  if (typeof row.period === 'string' && row.period.trim() !== '') return row.period.trim();
  return null;
}

/**
 * Lọc dữ liệu tải về, chỉ giữ những dòng đã đổi trên server kể từ lần tải trước, rồi ghi nhớ vào `seen`.
 * Dòng server không đổi thì bỏ qua, nhờ vậy lần tải định kỳ không đè mất thay đổi chưa đồng bộ trên máy.
 * Dòng không có khoá định danh được coi là dòng mới/đổi để không va chạm chung khoá `"bảng:"`.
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
      changes[table] = value.filter((row) => {
        if (!row || typeof row !== 'object') return false;
        const rk = rowKey(row as Record<string, unknown>);
        if (rk === null) return true;
        return isNew(`${table}:${rk}`, row);
      });
    } else if (value && typeof value === 'object' && isNew(table, value)) {
      changes[table] = value;
    }
  }
  return changes;
}

export interface SerialRunOptions {
  /** Nếu true (vd: timer tự động 15s) thì bỏ qua khi đang có lệnh khác chạy. */
  skipIfBusy?: boolean;
}

/**
 * Xếp hàng các lần tải state để không chồng chéo:
 * - Lệnh timer (skipIfBusy: true) bỏ qua khi đang bận.
 * - Lệnh sau POST và lệnh người dùng bấm sẽ đợi lệnh đang chạy xong rồi mới tải tiếp.
 */
export function createSerialRunner() {
  let activeCount = 0;
  let tail: Promise<unknown> = Promise.resolve();
  return {
    isBusy: () => activeCount > 0,
    run<T>(fn: () => Promise<T>, options?: SerialRunOptions): Promise<T | undefined> {
      if (options?.skipIfBusy && activeCount > 0) {
        return Promise.resolve(undefined);
      }
      activeCount += 1;
      const next = tail.then(
        () => fn(),
        () => fn()
      );
      tail = next.then(
        () => undefined,
        () => undefined
      );
      return next.finally(() => {
        activeCount -= 1;
      });
    },
  };
}
