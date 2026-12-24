/** Tính công và tính lương. Hàm thuần: không đọc state hay đồng hồ, nên chạy test được bằng `npm test`. */
import type {
  AttendanceRecord,
  BonusDeductionItem,
  Employee,
  LeaveOrOtRequest,
  MonthlyTimesheetRow,
  PayrollRow,
  ShiftAssignment,
  ShiftCode,
  ShiftTemplate,
  SystemSettings,
} from '../types.ts';
import {
  calculateInclusiveDays,
  derivePeriodFromDate,
  normalizePeriodKey,
  normalizeToIsoDate,
  parseIsoDateLocal,
  parseTimeToMinutes,
} from './helpers.ts';

/** Trần lương đóng BHXH: 20 x lương cơ sở 2.530.000đ, áp dụng từ 01/07/2026 (Nghị định 161/2026/NĐ-CP). */
export const DEFAULT_MAX_INSURANCE_SALARY = 50_600_000;
/** Mặc định cũ của app (20 x 2.340.000đ), còn nằm trong cài đặt đã lưu trên máy và trên server. */
const OLD_MAX_INSURANCE_SALARY = 46_800_000;
/** Bộ luật Lao động 2019, Điều 107: làm thêm tối đa 40 giờ mỗi tháng. */
export const MAX_MONTHLY_OT_HOURS = 40;

/** Người dùng tự đặt mức khác thì giữ nguyên; còn mặc định cũ thì nâng lên mức đang áp dụng. */
export function resolveMaxInsuranceSalary(saved?: number): number {
  return !saved || saved === OLD_MAX_INSURANCE_SALARY ? DEFAULT_MAX_INSURANCE_SALARY : saved;
}

/** Thuế TNCN luỹ tiến 5 bậc (Luật 109/2025/QH15), áp dụng cho tiền lương từ kỳ tính thuế 2026. */
export function calculateProgressivePIT(taxableIncome: number): number {
  if (!(taxableIncome > 0)) return 0;
  if (taxableIncome <= 10_000_000) return Math.round(taxableIncome * 0.05);
  if (taxableIncome <= 30_000_000) return Math.round(taxableIncome * 0.1 - 500_000);
  if (taxableIncome <= 60_000_000) return Math.round(taxableIncome * 0.2 - 3_500_000);
  if (taxableIncome <= 100_000_000) return Math.round(taxableIncome * 0.3 - 9_500_000);
  return Math.round(taxableIncome * 0.35 - 14_500_000);
}

export function isDateInLeaveRange(isoDate: string, startStr: string, endStr: string): boolean {
  const startIso = normalizeToIsoDate(startStr);
  const endIso = normalizeToIsoDate(endStr || startStr);
  if (!startIso) return false;
  return isoDate >= startIso && isoDate <= (endIso || startIso);
}

/** Số ngày nghỉ rơi vào `period`. Đơn vắt qua hai tháng thì mỗi tháng nhận đúng phần của mình. */
export function leaveDaysInPeriod(
  req: Pick<LeaveOrOtRequest, 'startDate' | 'endDate' | 'days'>,
  period: string
): number {
  const start = normalizeToIsoDate(req.startDate);
  const end = normalizeToIsoDate(req.endDate || req.startDate) || start;
  if (!start || start.slice(0, 7) > period || end.slice(0, 7) < period) return 0;
  if (start.slice(0, 7) === end.slice(0, 7)) return req.days || Math.max(0, calculateInclusiveDays(start, end));
  const [y, m] = period.split('-').map(Number);
  const first = `${period}-01`;
  const last = `${period}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  return calculateInclusiveDays(start > first ? start : first, end < last ? end : last);
}

const isWeekend = (iso: string) => [0, 6].includes(parseIsoDateLocal(iso).getDay());
const sum = (values: number[]) => values.reduce((s, v) => s + v, 0);

export function computeTimesheetRow(params: {
  employeeId: string;
  period: string;
  attendanceRecords: AttendanceRecord[];
  requests: LeaveOrOtRequest[];
  shiftAssignments: ShiftAssignment[];
  shiftTemplates: ShiftTemplate[];
  standardWorkDays: number;
  existingRow?: MonthlyTimesheetRow;
  confirmedOverride?: boolean;
  /** Ngày 'YYYY-MM-DD' và số phút từ 0 giờ, để biết ca nào đã kết thúc. */
  todayIso: string;
  nowMins: number;
}): MonthlyTimesheetRow {
  const { employeeId, period, shiftTemplates, existingRow, confirmedOverride, todayIso, nowMins } = params;
  // Kỳ công đã chốt hoặc bảng lương đã khoá: trả đúng số lúc đó, dù chấm công hay đơn từ có đổi về sau
  if (existingRow?.lockedAt || existingRow?.payroll) return existingRow;

  const standardDays = params.standardWorkDays || 22;
  const periodAtt = params.attendanceRecords.filter(
    (r) => r.employeeId === employeeId && r.date.startsWith(period)
  );
  const checkedIn = periodAtt
    .filter((r) => Boolean(r.checkIn))
    .sort((a, b) => a.date.localeCompare(b.date));
  const lateMinutesList = checkedIn.filter((r) => r.lateMinutes > 0).map((r) => r.lateMinutes);
  const approved = params.requests.filter((r) => r.employeeId === employeeId && r.status === 'Đã duyệt');
  const leaves = approved.filter(
    (r) => (r.type === 'Nghỉ phép năm' || r.type === 'Nghỉ ốm') && leaveDaysInPeriod(r, period) > 0
  );
  const paidLeaveDays = sum(leaves.map((r) => leaveDaysInPeriod(r, period)));

  const otRequests = approved.filter(
    (r) => r.type === 'Đăng ký tăng ca' && derivePeriodFromDate(r.startDate, period) === period
  );
  const requestedOt = sum(otRequests.map((r) => r.otHours || 0));
  const weekendOt = Math.max(
    sum(periodAtt.filter((r) => isWeekend(r.date)).map((r) => r.otHours || 0)),
    sum(
      otRequests
        .filter((r) => normalizeToIsoDate(r.startDate) && isWeekend(r.startDate))
        .map((r) => r.otHours || 0)
    )
  );

  const isShiftEnded = (dateIso: string, shiftCode?: ShiftCode | null): boolean => {
    if (dateIso !== todayIso) return dateIso < todayIso;
    // Ca đêm 22:00 → 06:00 tới sáng mai mới xong
    if (!shiftCode || shiftCode === 'dem') return false;
    const end = parseTimeToMinutes(shiftTemplates.find((s) => s.code === shiftCode)?.endTime);
    return end !== null && nowMins > end;
  };

  const shifts = params.shiftAssignments.filter(
    (a) => a.employeeId === employeeId && a.date.startsWith(period) && Boolean(a.shiftCode)
  );
  const checkedInDates = new Set(checkedIn.map((r) => r.date));
  const missedShifts = shifts.filter(
    (a) =>
      isShiftEnded(a.date, a.shiftCode) &&
      !checkedInDates.has(a.date) &&
      !leaves.some((r) => isDateInLeaveRange(a.date, r.startDate, r.endDate)) &&
      !periodAtt.some((r) => r.date === a.date && r.status === 'Nghỉ phép')
  ).length;
  const markedAbsent = periodAtt.filter(
    (r) => !r.checkIn && r.status === 'Vắng' && isShiftEnded(r.date, r.shiftCode)
  ).length;

  if (periodAtt.length > 0 || shifts.length > 0 || !existingRow) {
    const otHours = Math.max(sum(checkedIn.map((r) => r.otHours || 0)), requestedOt);
    return {
      employeeId,
      period,
      standardDays,
      actualDays: sum(
        checkedIn.map((r) => shiftTemplates.find((s) => s.code === r.shiftCode)?.workDays ?? 1)
      ),
      paidLeaveDays,
      absentDays: Math.max(markedAbsent, missedShifts),
      lateCount: lateMinutesList.length,
      lateMinutes: sum(lateMinutesList),
      lateMinutesList,
      otHours,
      weekendOtHours: Math.min(otHours, weekendOt),
      confirmed: confirmedOverride ?? existingRow?.confirmed ?? false,
    };
  }

  // Kỳ cũ chỉ còn dòng tổng hợp tháng, không còn chấm công từng ngày
  const otHours = Math.max(existingRow.otHours, requestedOt);
  return {
    ...existingRow,
    standardDays,
    paidLeaveDays: Math.max(existingRow.paidLeaveDays, paidLeaveDays),
    otHours,
    weekendOtHours: Math.min(otHours, weekendOt),
    confirmed: confirmedOverride ?? existingRow.confirmed,
  };
}

/** Người đã nghỉ việc vẫn phải có trong bảng công, bảng lương của kỳ mà họ còn đi làm. */
export function belongsToPeriod(emp: Pick<Employee, 'status'>, ts: MonthlyTimesheetRow): boolean {
  return emp.status !== 'Đã nghỉ' || Boolean(ts.payroll) || ts.actualDays + ts.paidLeaveDays > 0;
}

/** Phạt đi muộn: xét bậc cho TỪNG lần muộn, bỏ qua `graceLateCountPerMonth` lần đầu trong tháng. */
export function computeLatePenalty(
  ts: Pick<MonthlyTimesheetRow, 'lateCount' | 'lateMinutes' | 'lateMinutesList'>,
  settings: Pick<SystemSettings, 'autoProcessLate' | 'graceLateCountPerMonth' | 'lateTiers'>,
  dailySalary: number
): { amount: number; deductedDays: number } {
  if (!settings.autoProcessLate || ts.lateCount <= 0) return { amount: 0, deductedDays: 0 };
  // Kỳ cũ không lưu từng lần muộn nên đành dùng số phút trung bình
  const list =
    ts.lateMinutesList ??
    Array.from({ length: ts.lateCount }, () => Math.round(ts.lateMinutes / ts.lateCount));
  let money = 0;
  let deductedDays = 0;
  for (const mins of list.slice(Math.max(0, settings.graceLateCountPerMonth))) {
    const tier = settings.lateTiers
      .filter((t) => mins >= t.fromMinutes)
      .sort((a, b) => b.fromMinutes - a.fromMinutes)[0];
    if (tier?.action === 'Trừ tiền') money += tier.value;
    if (tier?.action === 'Trừ công') deductedDays += tier.value;
  }
  return { amount: money + Math.round(dailySalary * deductedDays), deductedDays };
}

export function computePayrollRow(params: {
  emp: Employee;
  ts: MonthlyTimesheetRow;
  settings: SystemSettings;
  bonusDeductions: BonusDeductionItem[];
  published: boolean;
}): PayrollRow {
  const { emp, ts, settings, published } = params;
  const payslip = {
    payslipPublished: published,
    emailSent: published && Boolean(settings.autoSendPayslipEmail),
  };
  // Bảng lương đã khoá: trả đúng số lúc khoá, dù lương cơ bản hay cài đặt có đổi về sau
  if (ts.payroll) return { ...ts.payroll, ...payslip };

  const declared = emp.baseSalary > 0;
  const baseSalary = declared ? emp.baseSalary : 0;
  const allowance = declared ? Math.max(0, emp.allowance || 0) : 0;
  const standardDays = Math.max(1, ts.standardDays || settings.standardWorkDays || 22);
  const dailySalary = baseSalary / standardDays;

  const late = declared ? computeLatePenalty(ts, settings, dailySalary) : { amount: 0, deductedDays: 0 };

  const weekendOt = Math.min(ts.otHours, ts.weekendOtHours || 0);
  const otAmount = Math.round(
    (dailySalary / 8) *
      ((ts.otHours - weekendOt) * settings.otMultiplierWeekday + weekendOt * settings.otMultiplierWeekend)
  );
  const payableDays = Math.min(standardDays, Math.max(0, ts.actualDays + ts.paidLeaveDays));
  const proRatedSalary = Math.round(dailySalary * payableDays);

  const items = params.bonusDeductions.filter(
    (b) => b.employeeId === emp.id && normalizePeriodKey(b.period) === normalizePeriodKey(ts.period)
  );
  const bonus = sum(items.filter((b) => b.type === 'Thưởng').map((b) => b.amount));
  const otherDeduction = sum(items.filter((b) => b.type === 'Khấu trừ').map((b) => b.amount));

  const grossIncome = proRatedSalary + allowance + otAmount + bonus;
  const insuranceAmount = Math.round(
    (Math.min(baseSalary, resolveMaxInsuranceSalary(settings.maxInsuranceSalary)) *
      settings.insuranceRateEmployee) /
      100
  );
  // Tiền làm thêm giờ được miễn thuế toàn bộ trong giới hạn giờ của Bộ luật Lao động.
  // ponytail: chỉ xét trần 40 giờ/tháng; trần 200 hoặc 300 giờ/năm cần cộng dồn các kỳ trước.
  const taxFreeOt =
    ts.otHours > 0 ? Math.round((otAmount * Math.min(ts.otHours, MAX_MONTHLY_OT_HOURS)) / ts.otHours) : 0;
  const familyDeduction =
    settings.personalTaxDeduction + (emp.dependents || 0) * settings.dependentTaxDeduction;
  const taxAmount = declared
    ? calculateProgressivePIT(grossIncome - taxFreeOt - insuranceAmount - familyDeduction)
    : 0;

  return {
    employeeId: emp.id,
    period: ts.period,
    baseSalary: emp.baseSalary,
    allowance,
    standardDays,
    actualDays: ts.actualDays,
    paidLeaveDays: ts.paidLeaveDays,
    otHours: ts.otHours,
    otAmount,
    proRatedSalary,
    bonus,
    lateCount: ts.lateCount,
    lateMinutes: ts.lateMinutes,
    latePenaltyAmount: late.amount,
    lateDeductedDays: late.deductedDays,
    otherDeduction,
    insuranceAmount,
    taxAmount,
    netSalary: declared
      ? Math.max(0, grossIncome - insuranceAmount - taxAmount - late.amount - otherDeduction)
      : 0,
    ...payslip,
  };
}

export interface PayrollWarning {
  key: 'unconfirmed' | 'missingCheckOut' | 'overtime' | 'zeroNet' | 'noBank';
  label: string;
  names: string[];
}

/** Những điểm nên xem lại trước khi khoá bảng lương. Chỉ nhắc, không chặn. */
export function payrollWarnings(params: {
  rows: PayrollRow[];
  timesheets: MonthlyTimesheetRow[];
  employees: Employee[];
  attendanceRecords: AttendanceRecord[];
  period: string;
  todayIso: string;
}): PayrollWarning[] {
  const { rows, timesheets, employees, attendanceRecords, period, todayIso } = params;
  const emps = new Map(employees.map((e) => [e.id, e]));
  const confirmed = new Set(
    timesheets.filter((t) => t.period === period && t.confirmed).map((t) => t.employeeId)
  );
  const openDays = new Map<string, number>();
  for (const r of attendanceRecords) {
    if (r.checkIn && !r.checkOut && r.date.startsWith(period) && r.date < todayIso) {
      openDays.set(r.employeeId, (openDays.get(r.employeeId) || 0) + 1);
    }
  }
  const pick = (test: (row: PayrollRow) => boolean, extra?: (row: PayrollRow) => string) =>
    rows.filter(test).map((r) => `${emps.get(r.employeeId)?.name || r.employeeId}${extra ? ` (${extra(r)})` : ''}`);

  const list: PayrollWarning[] = [
    { key: 'unconfirmed', label: 'Chưa xác nhận bảng công', names: pick((r) => !confirmed.has(r.employeeId)) },
    {
      key: 'missingCheckOut',
      label: 'Có ngày quên chấm ra, vẫn đang tính đủ công',
      names: pick((r) => openDays.has(r.employeeId), (r) => `${openDays.get(r.employeeId)} ngày`),
    },
    {
      key: 'overtime',
      label: `Làm thêm quá ${MAX_MONTHLY_OT_HOURS} giờ/tháng, phần vượt phải chịu thuế`,
      names: pick((r) => r.otHours > MAX_MONTHLY_OT_HOURS, (r) => `${r.otHours} giờ`),
    },
    { key: 'zeroNet', label: 'Thực lĩnh bằng 0', names: pick((r) => r.baseSalary > 0 && r.netSalary === 0) },
    { key: 'noBank', label: 'Chưa có số tài khoản', names: pick((r) => !emps.get(r.employeeId)?.bankAccount?.trim()) },
  ];
  return list.filter((w) => w.names.length > 0);
}
