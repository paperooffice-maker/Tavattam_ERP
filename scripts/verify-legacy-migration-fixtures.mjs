import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

const snapshot = resolve(process.argv[2] ?? "prod-backup-before-phase7.sql");
const migrationDir = resolve("packages", "database", "migrations");
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=OFF");
db.exec(readFileSync(snapshot, "utf8")
  .replace(/CREATE TABLE IF NOT EXISTS\s+sqlite_sequence\(name,seq\);\s*/g, "")
  .replace(/DELETE FROM sqlite_sequence;\s*/g, "")
  .replace(/INSERT INTO sqlite_sequence\s+VALUES\([^;]+\);\s*/g, ""));

const applied = new Set(db.prepare("SELECT name FROM d1_migrations").all().map((row) => row.name));
const migrations = readdirSync(migrationDir)
  .filter((file) => /^\d+_.*\.sql$/.test(file) && !applied.has(file))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
const results = [];
let fixtureSeeded = false;
function seedRepresentativeFixture() {
  if (fixtureSeeded) return;
  const user = db.prepare("SELECT id FROM users ORDER BY id LIMIT 1").get();
  const employee = db.prepare("SELECT id FROM employees ORDER BY id LIMIT 1").get();
  const project = db.prepare("SELECT id FROM projects ORDER BY id LIMIT 1").get();
  const labour = db.prepare("SELECT id FROM labours ORDER BY id LIMIT 1").get();
  const account = db.prepare("SELECT id FROM financial_accounts ORDER BY id LIMIT 1").get();
  if (!user || !employee || !project || !labour || !account) throw new Error("Legacy snapshot lacks base user, employee, project, labour or account fixture");
  const existingAdmin = db.prepare("SELECT id FROM users WHERE role='ADMIN' ORDER BY id LIMIT 1").get();
  if (!existingAdmin) {
    db.prepare("INSERT INTO users (id,email,password_hash,role,display_name,must_change_password,is_active) VALUES (?,?,?,?,?,?,?)")
      .run("fixture-admin", "fixture-admin@example.invalid", "fixture-hash", "ADMIN", "Fixture Admin", 0, 1);
    db.prepare("INSERT INTO security_audit_logs (id,actor_id,action,target_type,target_id,outcome,context_json) VALUES (?,?,?,?,?,?,?)")
      .run("fixture-admin-audit", user.id, "USER_CREATED", "USER", "fixture-admin", "SUCCESS", JSON.stringify({ role: "ADMIN" }));
  }
  const fixtureEmployee = db.prepare("SELECT id FROM employees WHERE id='fixture-employee'").get();
  if (!fixtureEmployee) {
    db.prepare("INSERT INTO users (id,email,password_hash,role,display_name,must_change_password,is_active) VALUES (?,?,?,?,?,?,?)")
      .run("fixture-employee-user", "fixture-employee@example.invalid", "fixture-hash", "EMPLOYEE", "Fixture Employee", 0, 1);
    db.prepare("INSERT INTO employees (id,employee_code,user_id,full_name,email,contact_number,designation,joining_date,employment_status) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("fixture-employee", "FIX-P2-001", "fixture-employee-user", "Fixture Employee", "fixture-employee@example.invalid", "0000000000", "Fixture", "2026-01-01", "ACTIVE");
  }
  db.prepare("INSERT OR IGNORE INTO Plan (plan_token) VALUES (?)").run("TVT-BUSINESS@FIXTURE#P2");
  db.prepare("INSERT OR IGNORE INTO employee_attendance_records (id,employee_id,attendance_date,status,overtime_minutes,remarks,marked_by) VALUES (?,?,?,?,?,?,?)")
    .run("fixture-attendance", employee.id, "2026-11-15", "FULL_DAY", 60, "P2 fixture", user.id);
  db.prepare("INSERT OR IGNORE INTO project_labour_attendance (id,labour_id,project_id,attendance_date,attendance_session,overtime_hours,overtime_percentage_snapshot,daily_wage_paise_snapshot,base_wage_paise,overtime_wage_paise,total_wage_paise,recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("fixture-labour-attendance", labour.id, project.id, "2026-11-15", "FULL_DAY", 1, 150, 100000, 100000, 15000, 115000, user.id);
  db.prepare("INSERT OR IGNORE INTO employee_payments (id,employee_id,project_id,source_account_id,amount_paise,payment_date,payment_mode,recorded_by,idempotency_key) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("fixture-employee-payment", employee.id, project.id, account.id, 100000, "2026-11-15", "BANK_TRANSFER", user.id, "fixture-employee-payment");
  db.prepare("INSERT OR IGNORE INTO labour_payments (id,labour_id,project_id,source_account_id,amount_paise,wage_settlement_paise,payment_date,payment_mode,recorded_by,idempotency_key) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run("fixture-labour-payment", labour.id, project.id, account.id, 115000, 115000, "2026-11-15", "CASH", user.id, "fixture-labour-payment");
  db.prepare("INSERT OR IGNORE INTO payroll_runs (id,year,month,created_by) VALUES (?,?,?,?)")
    .run("fixture-payroll-run", 2026, 11, user.id);
  db.prepare("INSERT OR IGNORE INTO payroll_entries (id,payroll_run_id,employee_id,year,month,calendar_days,payable_days,present_days,paid_leave_days,unpaid_leave_days,monthly_gross_paise,basic_paise,daily_salary_paise,unpaid_deduction_paise,earned_gross_paise,pf_mode,total_deductions_paise,net_payable_paise,balance_paise) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("fixture-payroll-entry", "fixture-payroll-run", employee.id, 2026, 11, 30, 1, 1, 0, 0, 6000000, 3000000, 200000, 0, 200000, "NONE", 0, 200000, 200000);
  const legacyAccount = db.prepare("SELECT id FROM financial_accounts WHERE id='fixture-legacy-employee-account'").get();
  if (!legacyAccount) {
    db.prepare("INSERT INTO financial_accounts (id,project_id,holder_type,holder_employee_id,name,available_paise,reserved_paise) VALUES (?,?,?,?,?,?,?)")
      .run("fixture-legacy-employee-account", project.id, "EMPLOYEE", "fixture-employee", "Fixture legacy account", 100000, 0);
    db.prepare("INSERT INTO ledger_entries (id,project_id,account_id,transaction_type,direction,amount_paise,reference_type,reference_id,description,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("fixture-legacy-credit", project.id, "fixture-legacy-employee-account", "TEST_CREDIT", "CREDIT", 100000, "FIXTURE", "fixture-legacy-credit", "P2 fixture", user.id);
  }
  fixtureSeeded = true;
}
for (const file of migrations) {
  try {
    db.exec("BEGIN");
    for (const statement of readFileSync(resolve(migrationDir, file), "utf8").split(/--> statement-breakpoint/g)) {
      const sql = statement.trim();
      if (sql) db.exec(sql);
    }
    db.exec("COMMIT");
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(file);
    results.push({ file, status: "PASS" });
    if (file === "0069_remove_internal_project_approval.sql") seedRepresentativeFixture();
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {}
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS count FROM "${table.replaceAll('"', '""')}"`).get().count);
const summary = {
  snapshot,
  migrationsApplied: results.length,
  users: count("users"),
  owners: Number(db.prepare("SELECT COUNT(*) AS count FROM users WHERE role='OWNER'").get().count),
  employees: count("employees"),
  employeeAttendance: count("employee_attendance_records"),
  employeePayments: count("employee_payments"),
  labourAttendance: count("project_labour_attendance"),
  labourPayments: count("labour_payments"),
  financialAccounts: count("financial_accounts"),
  ledgerEntries: count("ledger_entries"),
  payrollEntries: count("payroll_entries"),
  planRows: count("Plan"),
  foreignKeyViolations: db.prepare("PRAGMA foreign_key_check").all().length,
  requiredObjects: ["employee_wallet_consolidation", "employee_salary_frozen_days", "employee_salary_daily_allocations", "erp_restore_jobs", "erp_reset_jobs", "erp_plan_change_jobs"].filter((name) => db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name)),
};
console.log(JSON.stringify(summary, null, 2));
db.close();

const required = ["employees", "employeeAttendance", "financialAccounts", "planRows"];
const missing = required.filter((field) => summary[field] === 0);
if (summary.foreignKeyViolations || missing.length) {
  console.error(`Fixture coverage is incomplete: ${missing.join(", ") || "foreign-key violations"}`);
  process.exitCode = 1;
}
