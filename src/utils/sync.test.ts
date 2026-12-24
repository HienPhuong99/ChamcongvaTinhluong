import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeServerChanges, type SyncSeen } from './sync.ts';

const server = (salary: number) => ({
  employees: [{ id: 'A', baseSalary: salary }, { id: 'B', baseSalary: 5 }],
  timesheets: [{ employeeId: 'A', period: '2026-10' }, { employeeId: 'A', period: '2026-11' }],
  shiftAssignments: [{ employeeId: 'A', date: '2026-11-02', shiftCode: 'sang' }],
  leaveBalances: [{ employeeId: 'A', year: 2026, used: 1 }],
  payrollPeriods: [{ period: '2026-10', locked: false }],
  settings: { standardWorkDays: 22 },
});

test('Lần tải đầu nhận đủ, lần sau chỉ nhận dòng server đã đổi', () => {
  const seen: SyncSeen = {};
  assert.deepEqual(takeServerChanges(server(10), seen), server(10));

  const again = takeServerChanges(server(10), seen);
  assert.deepEqual(again, { employees: [], timesheets: [], shiftAssignments: [], leaveBalances: [], payrollPeriods: [] });

  assert.deepEqual(takeServerChanges(server(20), seen).employees, [{ id: 'A', baseSalary: 20 }]);
  assert.deepEqual(takeServerChanges({ ...server(20), settings: { standardWorkDays: 26 } }, seen).settings, { standardWorkDays: 26 });
});

test('Bỏ qua dòng hỏng, không ném lỗi', () => {
  assert.deepEqual(takeServerChanges({ employees: [null, 1, { id: 'A' }], syncedAt: 'x', note: null }, {}), { employees: [{ id: 'A' }] });
});
