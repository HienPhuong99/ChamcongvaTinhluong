import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AttendanceRecord, Employee, PayrollRow, ShiftTemplate, SystemSettings } from '../types.ts';
import {
  comparePayrollPeriods,
  computePayrollRow,
  computeTimesheetRow,
  hasPayrollActivity,
  isIncompletePayrollPeriod,
  summarizePayrollTotals,
} from './payroll.ts';
import { createSerialRunner, takeServerChanges, type SyncSeen } from './sync.ts';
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

test('createSerialRunner + takeServerChanges: timer bỏ qua khi bận, sau POST và người dùng bấm phải đợi rồi chạy', async () => {
  const runner = createSerialRunner();
  const seen: SyncSeen = {};
  let serverVal = 1;
  let localVal = 1;
  const events: string[] = [];

  const applyPull = (snapshotVal: number) => {
    const diff = takeServerChanges({ employees: [{ id: 'E1', val: snapshotVal }] }, seen);
    if ((diff.employees as { val: number }[]).length > 0) {
      localVal = (diff.employees as { val: number }[])[0].val;
    }
  };

  let releaseTimer!: () => void;
  const timerBlocked = new Promise<void>((resolve) => { releaseTimer = resolve; });

  // 1) Timer 15s bắt đầu tải snapshot cũ (val = 1)
  const timer1 = runner.run(async () => {
    events.push('timer1:start');
    await timerBlocked;
    applyPull(1);
    events.push('timer1:end');
    return true;
  }, { skipIfBusy: true });

  // 2) Timer thứ 2 trùng lúc -> phải bị bỏ qua
  const timer2Result = await runner.run(async () => {
    events.push('timer2:should-not-run');
    return true;
  }, { skipIfBusy: true });
  assert.equal(timer2Result, undefined);

  // 3) POST đẩy val = 2 rồi gọi pull sau POST (không skipIfBusy -> phải đợi timer1)
  serverVal = 2;
  localVal = 2;
  const afterPost = runner.run(async () => {
    events.push('post-pull:start');
    applyPull(serverVal);
    events.push('post-pull:end');
    return true;
  });

  // 4) Người dùng bấm "Tải từ Server" (không skipIfBusy -> cũng phải đợi rồi chạy)
  let manualRan = false;
  const manual = runner.run(async () => {
    events.push('manual:start');
    manualRan = true;
    applyPull(serverVal);
    events.push('manual:end');
    return true;
  });

  releaseTimer();
  await Promise.all([timer1, afterPost, manual]);
  assert.equal(manualRan, true);
  assert.deepEqual(events, [
    'timer1:start', 'timer1:end',
    'post-pull:start', 'post-pull:end',
    'manual:start', 'manual:end',
  ]);

  // 5) Sửa tiếp local lên 3; timer kế tiếp thấy server vẫn 2 -> KHÔNG được đè mất 3
  localVal = 3;
  await runner.run(async () => {
    applyPull(serverVal);
    return true;
  }, { skipIfBusy: true });
  assert.equal(localVal, 3);
});

test('comparePayrollPeriods qua computeTimesheetRow + computePayrollRow thật: nhận đúng người mới & kỳ chưa có công', () => {
  const realSettings = {
    autoProcessLate: false,
    graceLateCountPerMonth: 0,
    lateTiers: [],
    otMultiplierWeekday: 1.5,
    otMultiplierWeekend: 2,
    standardWorkDays: 22,
    insuranceRateEmployee: 10.5,
    maxInsuranceSalary: 50_600_000,
    personalTaxDeduction: 15_500_000,
    dependentTaxDeduction: 6_200_000,
    autoSendPayslipEmail: false,
  } as unknown as SystemSettings;
  const shifts = [{ code: 'hanh_chinh', startTime: '08:00', endTime: '17:30', workDays: 1 }] as ShiftTemplate[];
  const staff = [
    { id: 'NEW1', name: 'Nhân viên mới 20tr', status: 'Chính thức', baseSalary: 20_000_000, allowance: 1_000_000, dependents: 0 } as Employee,
    { id: 'NEW2', name: 'Nhân viên mới 10tr', status: 'Chính thức', baseSalary: 10_000_000, allowance: 2_000_000, dependents: 0 } as Employee,
  ];
  const makeAtt = (empId: string, period: string, count: number): AttendanceRecord[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${empId}-${period}-${i + 1}`,
      employeeId: empId,
      date: `${period}-${String(i + 1).padStart(2, '0')}`,
      shiftCode: 'hanh_chinh',
      checkIn: '08:00',
      checkOut: '17:30',
      status: 'Đúng giờ',
      lateMinutes: 0,
      otHours: 0,
    } as AttendanceRecord));

  const calc = (period: string, records: AttendanceRecord[]) =>
    staff.map((emp) => {
      const ts = computeTimesheetRow({
        employeeId: emp.id, period, attendanceRecords: records, requests: [],
        shiftAssignments: [], shiftTemplates: shifts, standardWorkDays: 22,
        todayIso: '2026-12-24', nowMins: 600,
      });
      return computePayrollRow({ emp, ts, settings: realSettings, bonusDeductions: [], published: false });
    });

  // Case A: Kỳ 10 (không ai đi làm) so kỳ 9 (không ai đi làm) -> hasPrevData = false
  const sep = calc('2026-09', []);
  const octOnly = calc('2026-10', []);
  assert.equal(sep.some(hasPayrollActivity), false);
  const octVsSep = comparePayrollPeriods({
    currentRows: octOnly, prevRows: sep, employees: staff,
    period: '2026-10', prevPeriod: '2026-09', todayIso: '2026-12-24',
  });
  assert.equal(octVsSep.hasPrevData, false);
  assert.equal(octVsSep.deltas.netSalary.pct, null);
  assert.equal(octVsSep.anomalies.length, 0);

  // Case B: Kỳ 11 có 2 nhân viên mới đi làm đủ 22 công; kỳ 10 chỉ có 1 người khác đi làm (OLD)
  const oldEmp = { id: 'OLD', name: 'Nhân viên cũ', status: 'Chính thức', baseSalary: 15_000_000, allowance: 0, dependents: 0 } as Employee;
  const allStaff = [...staff, oldEmp];
  const calcAll = (period: string, records: AttendanceRecord[]) =>
    allStaff.map((emp) => {
      const ts = computeTimesheetRow({
        employeeId: emp.id, period, attendanceRecords: records, requests: [],
        shiftAssignments: [], shiftTemplates: shifts, standardWorkDays: 22,
        todayIso: '2026-12-24', nowMins: 600,
      });
      return computePayrollRow({ emp, ts, settings: realSettings, bonusDeductions: [], published: false });
    });
  const oct = calcAll('2026-10', makeAtt('OLD', '2026-10', 22));
  const nov = calcAll('2026-11', [
    ...makeAtt('OLD', '2026-11', 22),
    ...makeAtt('NEW1', '2026-11', 22),
    ...makeAtt('NEW2', '2026-11', 22),
  ]);
  const cmp = comparePayrollPeriods({
    currentRows: nov, prevRows: oct, employees: allStaff,
    period: '2026-11', prevPeriod: '2026-10', todayIso: '2026-12-24',
  });
  assert.equal(cmp.hasPrevData, true);
  assert.deepEqual(
    cmp.anomalies.map((a) => `${a.employeeId}:${a.kind}`),
    ['NEW1:added', 'NEW2:added']
  );
  assert.equal(cmp.anomalies[0].prevNet, 0);
  assert.equal(cmp.anomalies[1].prevNet, 0);
});
