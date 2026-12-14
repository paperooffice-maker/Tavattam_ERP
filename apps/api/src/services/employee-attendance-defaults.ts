export function defaultShiftStatement(db: D1Database) {
  return db.prepare(
    `INSERT INTO shifts (id, name, code, start_time, end_time, working_days, break_duration_minutes, min_hours_full_day, min_hours_half_day, grace_late_minutes, early_checkout_minutes, is_overnight, overtime_enabled, min_overtime_minutes, is_active)
     VALUES ('shift_gen', 'General Shift', 'GEN', '09:00', '18:00', '["MON","TUE","WED","THU","FRI","SAT"]', 60, 8.0, 4.0, 15, 15, 0, 1, 30, 1)`
  );
}

export function defaultLeaveTypeStatements(db: D1Database) {
  return [
    db.prepare("INSERT INTO leave_types (id, name, code, description, annual_allowance, is_paid, allows_half_day, allow_carry_forward, max_carry_forward_days, is_active) VALUES ('lt_cl', 'Casual Leave', 'CL', 'Casual leave for personal matters', 12, 1, 1, 0, 0, 1)"),
    db.prepare("INSERT INTO leave_types (id, name, code, description, annual_allowance, is_paid, allows_half_day, allow_carry_forward, max_carry_forward_days, is_active) VALUES ('lt_sl', 'Sick Leave', 'SL', 'Leave for medical/health reasons', 12, 1, 1, 1, 10, 1)"),
    db.prepare("INSERT INTO leave_types (id, name, code, description, annual_allowance, is_paid, allows_half_day, allow_carry_forward, max_carry_forward_days, is_active) VALUES ('lt_el', 'Earned Leave', 'EL', 'Annual earned privilege leave', 15, 1, 1, 1, 30, 1)"),
    db.prepare("INSERT INTO leave_types (id, name, code, description, annual_allowance, is_paid, allows_half_day, allow_carry_forward, max_carry_forward_days, is_active) VALUES ('lt_lop', 'Unpaid Leave (LOP)', 'LOP', 'Leave without pay', 0, 0, 1, 0, 0, 1)"),
  ];
}
