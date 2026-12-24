import { test } from 'node:test';
import assert from 'node:assert/strict';
import type {
  AttendanceRecord,
  BonusDeductionItem,
  Employee,
  LeaveOrOtRequest,
  MonthlyTimesheetRow,
  ShiftAssignment,
  ShiftTemplate,
  SystemSettings,
} from '../types.ts';
import {
  belongsToPeriod,
  calculateProgressivePIT,
  computeLatePenalty,
  computePayrollRow,
  computeTimesheetRow,
  leaveDaysInPeriod,
  payrollWarnings,
  resolveMaxInsuranceSalary,
} from './payroll.ts';

const settings = {
  autoProcessLate: true,
  graceLateCountPerMonth: 1,
  lateTiers: [
    { id: '1', fromMinutes: 1, toMinutes: 15, action: 'Nhắc nhở', value: 0 },
    { id: '2', fromMinutes: 16, toMinutes: 30, action: 'Trừ tiền', value: 50_000 },
    { id: '3', fromMinutes: 31, toMinutes: 60, action: 'Trừ tiền', value: 100_000 },
    { id: '4', fromMinutes: 61, toMinutes: null, action: 'Trừ công', value: 0.5 },
  ],
  otMultiplierWeekday: 1.5,
  otMultiplierWeekend: 2,
  standardWorkDays: 22,
  insuranceRateEmployee: 10.5,
  maxInsuranceSalary: 46_800_000,
  personalTaxDeduction: 15_500_000,
  dependentTaxDeduction: 6_200_000,
  autoSendPayslipEmail: true,
} as SystemSettings;

const shiftTemplates = [
  { code: 'hanh_chinh', startTime: '08:00', endTime: '17:30', workDays: 1 },
  { code: 'dem', startTime: '22:00', endTime: '06:00', workDays: 1 },
  { code: 'ca_gay', startTime: '08:00', endTime: '21:00', workDays: 1.5 },
] as ShiftTemplate[];

const emp = (over: Partial<Employee> = {}) =>
  ({ id: 'A', name: 'An', status: 'Chính thức', baseSalary: 22_000_000, allowance: 0, dependents: 0, bankAccount: '1', ...over }) as Employee;

const att = (date: string, over: Partial<AttendanceRecord> = {}) =>
  ({ id: date, employeeId: 'A', date, shiftCode: 'hanh_chinh', checkIn: '08:00', checkOut: '17:30', status: 'Đúng giờ', lateMinutes: 0, otHours: 0, ...over }) as AttendanceRecord;

const leave = (startDate: string, endDate: string, over: Partial<LeaveOrOtRequest> = {}) =>
  ({ id: startDate, employeeId: 'A', type: 'Nghỉ phép năm', status: 'Đã duyệt', startDate, endDate, ...over }) as LeaveOrOtRequest;

const shift = (date: string, shiftCode = 'hanh_chinh') => ({ employeeId: 'A', date, shiftCode }) as ShiftAssignment;

const timesheet = (over: Partial<Parameters<typeof computeTimesheetRow>[0]> = {}) =>
  computeTimesheetRow({
    employeeId: 'A',
    period: '2026-11',
    attendanceRecords: [],
    requests: [],
    shiftAssignments: [],
    shiftTemplates,
    standardWorkDays: 22,
    todayIso: '2026-12-24',
    nowMins: 600,
    ...over,
  });

const ts = (over: Partial<MonthlyTimesheetRow> = {}): MonthlyTimesheetRow => ({
  employeeId: 'A', period: '2026-11', standardDays: 22, actualDays: 22, paidLeaveDays: 0, absentDays: 0,
  lateCount: 0, lateMinutes: 0, lateMinutesList: [], otHours: 0, weekendOtHours: 0, confirmed: true, ...over,
});

const pay = (t: MonthlyTimesheetRow, e = emp(), bonusDeductions: BonusDeductionItem[] = [], s = settings) =>
  computePayrollRow({ emp: e, ts: t, settings: s, bonusDeductions, published: false });

test('Thuế TNCN 5 bậc: đúng ở từng mốc và không nhảy bậc', () => {
  assert.deepEqual(
    [-1, 0, 10e6, 30e6, 60e6, 100e6, 120e6].map(calculateProgressivePIT),
    [0, 0, 500_000, 2_500_000, 8_500_000, 20_500_000, 27_500_000]
  );
  for (const edge of [10e6, 30e6, 60e6, 100e6]) {
    assert.ok(calculateProgressivePIT(edge + 10) - calculateProgressivePIT(edge) <= 4, String(edge));
  }
});

test('Trần BHXH: mặc định cũ được nâng, mức người dùng tự đặt thì giữ', () => {
  assert.equal(resolveMaxInsuranceSalary(undefined), 50_600_000);
  assert.equal(resolveMaxInsuranceSalary(46_800_000), 50_600_000);
  assert.equal(resolveMaxInsuranceSalary(40_000_000), 40_000_000);
  assert.equal(pay(ts(), emp({ baseSalary: 80_000_000 })).insuranceAmount, 5_313_000);
});

test('Đơn nghỉ vắt qua hai tháng: mỗi tháng nhận đúng phần của mình', () => {
  const req = leave('30/10/2026', '03/11/2026', { days: 5 });
  assert.equal(leaveDaysInPeriod(req, '2026-10'), 2);
  assert.equal(leaveDaysInPeriod(req, '2026-11'), 3);
  assert.equal(leaveDaysInPeriod(req, '2026-12'), 0);
  assert.equal(leaveDaysInPeriod(leave('30/11/2026', '02/01/2027'), '2026-12'), 31);
  assert.equal(leaveDaysInPeriod(leave('05/11/2026', '05/11/2026', { days: 0.5 }), '2026-11'), 0.5);
  assert.equal(leaveDaysInPeriod(leave('', ''), '2026-11'), 0);

  const row = timesheet({ requests: [req], shiftAssignments: [shift('2026-11-02'), shift('2026-11-03'), shift('2026-11-04')] });
  assert.equal(row.paidLeaveDays, 3);
  assert.equal(row.absentDays, 1);
});

test('Bảng công: công theo ca, đi muộn từng lần theo thứ tự ngày, OT cuối tuần', () => {
  const row = timesheet({
    attendanceRecords: [
      att('2026-11-10', { lateMinutes: 90 }),
      att('2026-11-03', { lateMinutes: 5, otHours: 2 }),
      att('2026-11-07', { shiftCode: 'ca_gay', otHours: 3 }),
      att('2026-10-30', { lateMinutes: 99 }),
      att('2026-11-05', { employeeId: 'B' }),
      att('2026-11-12', { checkIn: undefined, status: 'Vắng' }),
    ],
  });
  assert.equal(row.actualDays, 3.5);
  assert.deepEqual(row.lateMinutesList, [5, 90]);
  assert.deepEqual([row.lateCount, row.lateMinutes, row.otHours, row.weekendOtHours, row.absentDays], [2, 95, 5, 3, 1]);
});

test('Ca hôm nay chỉ tính vắng khi đã hết giờ; ca đêm chờ tới hôm sau', () => {
  const at = (nowMins: number, code?: string) =>
    timesheet({ todayIso: '2026-11-20', nowMins, shiftAssignments: [shift('2026-11-20', code)] }).absentDays;
  assert.equal(at(1050), 0);
  assert.equal(at(1051), 1);
  assert.equal(at(1439, 'dem'), 0);
});

test('Phạt đi muộn xét từng lần, không theo số phút trung bình', () => {
  const daily = 1_000_000;
  const penalty = (list: number[]) =>
    computeLatePenalty({ lateCount: list.length, lateMinutes: 0, lateMinutesList: list }, settings, daily).amount;
  assert.equal(penalty([5]), 0);
  assert.equal(penalty([2, 2, 2, 2, 90]), 500_000);
  assert.equal(penalty([90, 2, 2, 2, 2]), 0);
  assert.equal(penalty([3, 20, 45]), 150_000);
  // Muộn ít hơn bậc thấp nhất thì không phạt
  const onlyHeavy = { ...settings, graceLateCountPerMonth: 0, lateTiers: settings.lateTiers.slice(1) };
  assert.equal(computeLatePenalty({ lateCount: 1, lateMinutes: 6, lateMinutesList: [6] }, onlyHeavy, daily).amount, 0);
  // Kỳ cũ chỉ có tổng: 3 lần, 60 phút, trung bình 20 phút
  assert.equal(computeLatePenalty({ lateCount: 3, lateMinutes: 60 }, settings, daily).amount, 100_000);
});

test('Bảng lương: cộng trừ khớp thực lĩnh', () => {
  const items = [
    { id: '1', employeeId: 'A', period: '2026-11', type: 'Thưởng', title: '', amount: 3_000_000 },
    { id: '2', employeeId: 'A', period: '11/2026', type: 'Khấu trừ', title: '', amount: 1_000_000 },
    { id: '3', employeeId: 'B', period: '2026-11', type: 'Thưởng', title: '', amount: 9_000_000 },
  ] as BonusDeductionItem[];
  const r = pay(ts({ actualDays: 20, paidLeaveDays: 1 }), emp({ allowance: 1_000_000 }), items);
  assert.equal(r.proRatedSalary, 21_000_000);
  assert.equal(r.insuranceAmount, 2_310_000);
  // 25.000.000 - 2.310.000 - 15.500.000 = 7.190.000 chịu thuế bậc 5%
  assert.equal(r.taxAmount, 359_500);
  assert.equal(r.netSalary, 25_000_000 - 2_310_000 - 359_500 - 1_000_000);
});

test('Tiền làm thêm được miễn thuế trong 40 giờ, phần vượt vẫn chịu thuế', () => {
  const rich = emp({ baseSalary: 44_000_000 });
  const base = pay(ts(), rich).taxAmount;
  assert.equal(pay(ts({ otHours: 40 }), rich).taxAmount, base);
  const over = pay(ts({ otHours: 50, weekendOtHours: 10 }), rich);
  assert.equal(over.otAmount, 20_000_000);
  // 44.000.000 - 4.620.000 - 15.500.000 = 23.880.000; cộng 4.000.000 của 10 giờ vượt
  assert.equal(over.taxAmount - base, 400_000);
});

test('Chưa khai lương thì mọi khoản bằng 0', () => {
  const r = pay(ts({ lateCount: 3, lateMinutes: 200, lateMinutesList: [90, 90, 20], otHours: 5 }), emp({ baseSalary: 0, allowance: 5 }));
  assert.deepEqual([r.netSalary, r.taxAmount, r.insuranceAmount, r.latePenaltyAmount, r.otAmount, r.allowance], [0, 0, 0, 0, 0, 0]);
});

test('Kỳ công đã chốt và bảng lương đã khoá không đổi theo dữ liệu về sau', () => {
  const lockedTs = { ...timesheet({ attendanceRecords: [att('2026-11-02')] }), lockedAt: '2026-12-01T00:00:00Z' };
  const later = { attendanceRecords: [att('2026-11-02'), att('2026-11-03')] };
  assert.equal(timesheet({ ...later, existingRow: lockedTs }).actualDays, 1);
  assert.equal(timesheet({ ...later, existingRow: { ...lockedTs, lockedAt: null } }).actualDays, 2);

  // Khoá lương khi chưa chốt công: đi trọn đường tính công rồi tính lương vẫn ra số lúc khoá
  const open = timesheet({ attendanceRecords: [att('2026-11-02')] });
  const frozen = { ...open, payroll: pay(open) };
  const recomputed = timesheet({ ...later, existingRow: frozen });
  assert.deepEqual(pay(recomputed, emp({ baseSalary: 44_000_000 })), frozen.payroll);

  const before = pay(ts());
  const locked = ts({ payroll: before });
  const raised = emp({ baseSalary: 44_000_000 });
  assert.equal(pay(locked, raised).netSalary, before.netSalary);
  assert.notEqual(pay({ ...locked, payroll: null }, raised).netSalary, before.netSalary);
  const published = computePayrollRow({ emp: raised, ts: locked, settings, bonusDeductions: [], published: true });
  assert.deepEqual([published.payslipPublished, published.emailSent], [true, true]);
});

test('Người đã nghỉ việc vẫn được trả công của tháng cuối', () => {
  const gone = emp({ status: 'Đã nghỉ' });
  assert.equal(belongsToPeriod(gone, ts({ actualDays: 5 })), true);
  assert.equal(belongsToPeriod(gone, ts({ actualDays: 0 })), false);
  assert.equal(belongsToPeriod(emp(), ts({ actualDays: 0 })), true);
});

test('Nhắc trước khi khoá: chỉ nêu mục có vấn đề', () => {
  const run = (over: Partial<Employee>, t: MonthlyTimesheetRow, records: AttendanceRecord[]) =>
    payrollWarnings({
      rows: [pay(t, emp(over))], timesheets: [t], employees: [emp(over)], attendanceRecords: records,
      period: '2026-11', todayIso: '2026-11-20',
    });
  assert.deepEqual(run({}, ts(), [att('2026-11-02')]), []);
  const open = { checkOut: undefined };
  const list = run({ bankAccount: ' ' }, ts({ confirmed: false, otHours: 41, actualDays: 0 }), [
    att('2026-11-02', open), att('2026-11-03', open), att('2026-11-20', open), att('2026-10-02', open),
  ]);
  assert.deepEqual(list.map((w) => w.key), ['unconfirmed', 'missingCheckOut', 'overtime', 'noBank']);
  assert.deepEqual(list[1].names, ['An (2 ngày)']);
});
