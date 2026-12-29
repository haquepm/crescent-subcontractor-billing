import { createHash } from 'node:crypto';
const base = () => { const s = process.env.SUPABASE_URL || ''; return s.endsWith('/') ? s.slice(0, -1) : s; };
const key = () => process.env.SUPABASE_SECRET_KEY;
async function rest(path, options = {}) {
  const response = await fetch(base() + '/rest/v1/' + path, { ...options, headers: { apikey: key(), Authorization: 'Bearer ' + key(), 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const text = await response.text(); let data = null; try { data = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) throw new Error(data?.message || 'Database request failed (' + response.status + ')');
  return data;
}
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0'); res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  if (!base() || !key()) return res.status(500).json({ error: 'Muster service is not configured.' });
  const token = String(req.query?.token || '');
  if (token.length < 40 || token.length > 80 || !/^[A-Za-z0-9_-]+$/.test(token)) return res.status(404).json({ error: 'Muster card link is invalid or expired.' });
  try {
    const hash = createHash('sha256').update(token).digest('hex');
    const access = await rest('regular_employee_digital_muster_access?select=id,employee_id&token_hash=eq.' + hash + '&revoked_at=is.null&limit=1');
    if (!access?.length) return res.status(404).json({ error: 'Muster card link is invalid or expired.' });
    const employeeId = access[0].employee_id;
    const month = String(req.query?.month || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7));
    if (month.length !== 7 || month[4] !== '-' || Number(month.slice(0,4)) < 2000 || Number(month.slice(0,4)) > 2100 || Number(month.slice(5,7)) < 1 || Number(month.slice(5,7)) > 12) return res.status(400).json({ error: 'Invalid month.' });
    const from = month + '-01'; const toDate = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5,7)), 0)).toISOString().slice(0,10);
    const results = await Promise.all([
      rest('regular_employees?select=id,employee_code,employee_name,nature_of_work,muster_category,mobile_number&id=eq.' + employeeId),
      rest('regular_employee_attendance?select=id,attendance_date,project_id,attendance_type,overtime_hours,sunday_extra,other_amount,remarks,activity_code_id&employee_id=eq.' + employeeId + '&attendance_date=gte.' + from + '&attendance_date=lte.' + toDate + '&order=attendance_date.asc')
    ]);
    const employee = results[0]?.[0]; const rows = results[1] || [];
    if (!employee) return res.status(404).json({ error: 'Employee record is unavailable.' });
    const projectIds = [...new Set(rows.map(x => x.project_id).filter(Boolean))]; const codeIds = [...new Set(rows.map(x => x.activity_code_id).filter(Boolean))];
    const [projects, codes] = await Promise.all([
      projectIds.length ? rest('projects?select=id,name&id=in.(' + projectIds.join(',') + ')') : [],
      codeIds.length ? rest('regular_activity_codes?select=id,activity_code,activity_name&id=in.(' + codeIds.join(',') + ')') : []
    ]);
    const projectMap = Object.fromEntries((projects || []).map(x => [x.id, x.name]));
    const codeMap = Object.fromEntries((codes || []).map(x => [x.id, { code: x.activity_code, name: x.activity_name }]));
    await rest('regular_employee_digital_muster_access?id=eq.' + access[0].id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_accessed_at: new Date().toISOString() }) });
    return res.status(200).json({ employee, month, attendance: rows.map(x => ({ ...x, project_name: projectMap[x.project_id] || '', activity: codeMap[x.activity_code_id] || null })) });
  } catch (error) { console.error('Digital muster lookup failed:', error?.message || error); return res.status(500).json({ error: 'Unable to load the digital muster card right now.' }); }
}