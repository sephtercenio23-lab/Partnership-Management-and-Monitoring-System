/* Shared fixtures for the database tests: fixed account ids, a Manila "today"
   helper and small assertion/reporting helpers. */
export const IDS = {
  superAdmin: '00000000-0000-4000-8000-000000000001',
  admin: '00000000-0000-4000-8000-000000000002',
  staff: '00000000-0000-4000-8000-000000000003',
  deanRpsea: '00000000-0000-4000-8000-000000000004',
  deanSbe: '00000000-0000-4000-8000-000000000005',
  inactiveStaff: '00000000-0000-4000-8000-000000000006'
};

export const PROFILES = [
  {key: 'superAdmin', name: 'Super Admin', email: 'superadmin@panpacificu.edu.ph', role: 'super_admin', dept: null, active: true},
  {key: 'admin', name: 'Admin User', email: 'admin@panpacificu.edu.ph', role: 'admin', dept: null, active: true},
  {key: 'staff', name: 'Staff Director', email: 'staff@panpacificu.edu.ph', role: 'staff', dept: null, active: true},
  {key: 'deanRpsea', name: 'Dean Rpsea', email: 'dean.rpsea@panpacificu.edu.ph', role: 'dean', dept: 'RPSEA', active: true},
  {key: 'deanSbe', name: 'Dean Sbe', email: 'dean.sbe@panpacificu.edu.ph', role: 'dean', dept: 'SBE', active: true},
  {key: 'inactiveStaff', name: 'Old Staff', email: 'old.staff@panpacificu.edu.ph', role: 'staff', dept: null, active: false}
];

/* Calendar date in Asia/Manila as yyyy-mm-dd, shifted by `days`. */
export function manila(days = 0) {
  const today = new Date().toLocaleDateString('en-CA', {timeZone: 'Asia/Manila'});
  const [y, m, d] = today.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function reporter(suite) {
  const results = [];
  return {
    async test(name, fn) {
      try {
        await fn();
        results.push({name, ok: true});
        console.log(`  PASS  ${name}`);
      } catch (e) {
        results.push({name, ok: false, error: e});
        console.log(`  FAIL  ${name}\n        ${String(e?.message || e).split('\n').join('\n        ')}`);
      }
    },
    done() {
      const failed = results.filter(r => !r.ok);
      console.log(`\n${suite}: ${results.length - failed.length}/${results.length} passed`);
      if (failed.length) process.exitCode = 1;
      return failed.length;
    }
  };
}

export function expectError(result, pattern, label = 'expected an error') {
  if (!result.error) throw Error(`${label}: got no error (data=${JSON.stringify(result.data)})`);
  if (pattern && !pattern.test(`${result.error.code || ''} ${result.error.message || ''}`)) {
    throw Error(`${label}: unexpected error ${result.error.code} ${result.error.message}`);
  }
}
