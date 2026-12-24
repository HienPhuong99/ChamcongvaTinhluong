import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Employee, PayrollRow } from '../types.ts';
import {
  comparePayrollPeriods,
  isIncompletePayrollPeriod,
  summarizePayrollTotals,
} from './payroll.ts';
import { takeServerChanges, type SyncSeen } from './sync.ts';
import { sanitizeSpreadsheetValue } from './helpers.ts';

const mkRow = (employeeId: string, period: string, over: Partial<PayrollRow> = {}): PayrollRow => ({
  employeeId,
  period,
  baseSalary: 20_000_000,
  allowance: 2_000_000,
  standardDays: 22,
  actualDays: 22,
  paidLeaveDays: 0,
  otHours: 0,
  otAmount: 0,
  proRatedSalary: 20_000_000,
  bonus: 0,
  lateCount: 0,
  lateMinutes: 0,
  latePenaltyAmount: 0,
  lateDeductedDays: 0,
  otherDeduction: 0,
  insuranceAmount: 2_100_000,
  taxAmount: 500_000,
  netSalary: 19_400_000,
  payslipPublished: false,
  emailSent: false,
  ...over,
});

const emps = [
  { id: 'E1', name: 'An' },
  { id: 'E2', name: 'Bình' },
  { id: 'E3', name: 'Chi' },
  { id: 'E4', name: 'Dũng' },
] as Employee[];

test('isIncompletePayrollPeriod: chặn cả kỳ hiện tại và kỳ tương lai', () => {
  assert.equal(isIncompletePayrollPeriod('2026-10', '2026-12-24'), false);
  assert.equal(isIncompletePayrollPeriod('2026-11', '2026-12-24'), false);
  assert.equal(isIncompletePayrollPeriod('2026-12', '2026-12-24'), true);
  assert.equal(isIncompletePayrollPeriod('2027-01', '2026-12-24'), true);
  assert.equal(isIncompletePayrollPeriod('12/2026', '2026-12-24'), true);
});

test('summarizePayrollTotals: cộng đúng các cột kể cả mảng rỗng', () => {
  assert.equal(summarizePayrollTotals([]).headcount, 0);
  assert.equal(summarizePayrollTotals([]).netSalary, 0);
  const sum = summarizePayrollTotals([
    mkRow('E1', '2026-11', { otAmount: 1_000_000, bonus: 500_000, netSalary: 20_000_000 }),
    mkRow('E2', '2026-11', { otAmount: 2_000_000, taxAmount: 1_000_000, netSalary: 18_000_000 }),
  ]);
  assert.equal(sum.headcount, 2);
  assert.equal(sum.otAmount, 3_000_000);
  assert.equal(sum.bonus, 500_000);
  assert.equal(sum.taxAmount, 1_500_000);
  assert.equal(sum.netSalary, 38_000_000);
  assert.equal(sum.grossIncome, 47_500_000);
});

test('comparePayrollPeriods: phát hiện thêm/rời/biến động >=15% hoặc >=3tr ở kỳ đã xong', () => {
  const prev = [
    mkRow('E1', '2026-10', { netSalary: 20_000_000, otAmount: 1_000_000 }),
    mkRow('E2', '2026-10', { netSalary: 10_000_000 }),
    mkRow('E3', '2026-10', { netSalary: 15_000_000 }),
  ];
  const curr = [
    mkRow('E1', '2026-11', { netSalary: 20_500_000, otAmount: 1_500_000 }), // +2.5% < 15% & < 3tr -> bình thường
    mkRow('E2', '2026-11', { netSalary: 14_000_000 }), // +4tr (+40%) -> swing
    mkRow('E4', '2026-11', { netSalary: 18_000_000 }), // mới -> added
  ];
  const res = comparePayrollPeriods({
    currentRows: curr,
    prevRows: prev,
    employees: emps,
    period: '2026-11',
    prevPeriod: '2026-10',
    todayIso: '2026-12-24',
  });
  assert.equal(res.incomplete, false);
  assert.equal(res.hasPrevData, true);
  assert.equal(res.deltas.netSalary.diff, 7_500_000);
  assert.equal(res.deltas.netSalary.pct, 16.7);
  assert.equal(res.deltas.otAmount.diff, 500_000);
  assert.deepEqual(
    res.anomalies.map((a) => `${a.employeeId}:${a.kind}`),
    ['E4:added', 'E3:removed', 'E2:swing']
  );
  assert.equal(res.anomalies[0].name, 'Dũng');
  assert.equal(res.anomalies[1].pct, -100);
  assert.equal(res.anomalies[2].pct, 40);
});

test('comparePayrollPeriods: ẩn % và anomalies khi kỳ chưa kết thúc hoặc kỳ trước trống', () => {
  const rows = [mkRow('E1', '2026-12', { netSalary: 5_000_000 })];
  const prev = [mkRow('E1', '2026-11', { netSalary: 20_000_000 })];
  const inc = comparePayrollPeriods({
    currentRows: rows, prevRows: prev, employees: emps,
    period: '2026-12', prevPeriod: '2026-11', todayIso: '2026-12-24',
  });
  assert.equal(inc.incomplete, true);
  assert.equal(inc.deltas.netSalary.pct, null);
  assert.equal(inc.anomalies.length, 0);

  const fut = comparePayrollPeriods({
    currentRows: [], prevRows: rows, employees: emps,
    period: '2027-01', prevPeriod: '2026-12', todayIso: '2026-12-24',
  });
  assert.equal(fut.incomplete, true);
  assert.equal(fut.deltas.netSalary.pct, null);

  const noPrev = comparePayrollPeriods({
    currentRows: prev, prevRows: [], employees: emps,
    period: '2026-08', prevPeriod: '2026-07', todayIso: '2026-12-24',
  });
  assert.equal(noPrev.hasPrevData, false);
  assert.equal(noPrev.deltas.netSalary.pct, null);
  assert.equal(noPrev.anomalies.length, 0);
});

test('takeServerChanges: dòng thiếu khoá không va chạm chung khoá "bảng:"', () => {
  const seen: SyncSeen = {};
  const snap = {
    auditLogs: [{ action: 'A' }, { action: 'B' }],
    employees: [{ id: 'E1', name: 'An' }],
  };
  const d1 = takeServerChanges(snap, seen);
  assert.equal((d1.auditLogs as unknown[]).length, 2);
  assert.equal('auditLogs:' in seen, false);
  const d2 = takeServerChanges(snap, seen);
  assert.equal((d2.auditLogs as unknown[]).length, 2);
  assert.equal((d2.employees as unknown[]).length, 0);
});

test('sanitizeSpreadsheetValue: chặn formula injection kể cả tab/xuống dòng/khoảng trắng đầu nhưng giữ số âm', () => {
  assert.equal(sanitizeSpreadsheetValue('=SUM(1,1)'), "'=SUM(1,1)");
  assert.equal(sanitizeSpreadsheetValue(' =1+1'), "' =1+1");
  assert.equal(sanitizeSpreadsheetValue('\t+malicious'), "'\t+malicious");
  assert.equal(sanitizeSpreadsheetValue('\n@cmd'), "'\n@cmd");
  assert.equal(sanitizeSpreadsheetValue('-abc'), "'-abc");
  assert.equal(sanitizeSpreadsheetValue('-1500000'), '-1500000');
  assert.equal(sanitizeSpreadsheetValue(-500), -500);
  assert.equal(sanitizeSpreadsheetValue('Bình thường'), 'Bình thường');
});
