import { createHash, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
const base = () => { const s = process.env.SUPABASE_URL || ''; return s.endsWith('/') ? s.slice(0, -1) : s; };
const secret = () => process.env.SUPABASE_SECRET_KEY;
const encKey = () => createHash('sha256').update(String(process.env.MUSTER_TOKEN_ENCRYPTION_SECRET || '')).digest();
function encrypt(value) { const iv = randomBytes(12); const c = createCipheriv('aes-256-gcm', encKey(), iv); const ciphertext = Buffer.concat([c.update(value, 'utf8'), c.final()]); return { token_ciphertext: ciphertext.toString('base64'), token_iv: iv.toString('base64'), token_tag: c.getAuthTag().toString('base64') }; }
function decrypt(row) { if (!row.token_ciphertext || !row.token_iv || !row.token_tag) return null; const d = createDecipheriv('aes-256-gcm', encKey(), Buffer.from(row.token_iv, 'base64')); d.setAuthTag(Buffer.from(row.token_tag, 'base64')); return Buffer.concat([d.update(Buffer.from(row.token_ciphertext, 'base64')), d.final()]).toString('utf8'); }
async function rest(path, options = {}) { const r = await fetch(base() + '/rest/v1/' + path, { ...options, headers: { apikey: secret(), Authorization: 'Bearer ' + secret(), 'Content-Type': 'application/json', ...(options.headers || {}) } }); const t = await r.text(); let d = null; try { d = t ? JSON.parse(t) : null; } catch {} if (!r.ok) throw new Error(d?.message || 'Database request failed (' + r.status + ')'); return d; }
async function authorised(req) { const auth = String(req.headers.authorization || ''); const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''; if (!token) return false; const r = await fetch(base() + '/auth/v1/user', { headers: { apikey: process.env.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + token } }); if (!r.ok) return false; const user = await r.json(); const p = await rest('user_profiles?select=is_admin,is_active&user_id=eq.' + user.id + '&limit=1'); if (p?.[0]?.is_admin && p[0].is_active !== false) return true; const h = await rest('regular_employee_hr_users?select=user_id&user_id=eq.' + user.id + '&is_active=eq.true&limit=1'); return !!h?.length; }
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0'); res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!['GET','POST'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed.' });
  if (!base() || !secret() || !process.env.SUPABASE_ANON_KEY || !process.env.MUSTER_TOKEN_ENCRYPTION_SECRET) return res.status(500).json({ error: 'Muster service is not configured.' });
  try {
    if (!(await authorised(req))) return res.status(403).json({ error: 'HR or administrator access required.' });
    const origin = (process.env.APP_BASE_URL || '').replace(/\/$/, ''); if (!origin) return res.status(500).json({ error: 'APP_BASE_URL is not configured.' });
    if (req.method === 'GET') {
      const [employees, access] = await Promise.all([rest('regular_employees?select=id,employee_code,employee_name,mobile_number,nature_of_work,muster_category,is_active&order=employee_name.asc'), rest('regular_employee_digital_muster_access?select=employee_id,token_ciphertext,token_iv,token_tag,created_at,last_accessed_at,revoked_at&revoked_at=is.null')]);
      const accessMap = {}; for (const a of access || []) { try { const raw = decrypt(a); accessMap[a.employee_id] = { created_at: a.created_at, last_accessed_at: a.last_accessed_at, url: raw ? origin + '/digital-muster.html?token=' + raw : null }; } catch {} }
      return res.status(200).json({ employees: (employees || []).map(e => ({ ...e, digital_muster: accessMap[e.id] || null })) });
    }
    if (req.body?.action === 'update_mobile') {
      const employeeId = String(req.body?.employee_id || '');
      const mobile = String(req.body?.mobile_number || '').trim();
      if (mobile && (!/^[0-9+() -]{10,20}$/.test(mobile) || mobile.replace(/[^0-9]/g, '').length < 10)) return res.status(400).json({ error: 'Enter a valid WhatsApp mobile number.' });
      const updated = await rest('regular_employees?id=eq.' + employeeId, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ mobile_number: mobile || null }) });
      return res.status(200).json({ employee: updated?.[0] || null });
    }
    const employeeId = String(req.body?.employee_id || ''); if (!/^[0-9a-f-]{36}$/i.test(employeeId)) return res.status(400).json({ error: 'Select a valid employee.' });
    const employee = await rest('regular_employees?select=id,employee_name,mobile_number&id=eq.' + employeeId + '&limit=1'); if (!employee?.length) return res.status(404).json({ error: 'Employee not found.' });
    const raw = randomBytes(32).toString('base64url'); const hash = createHash('sha256').update(raw).digest('hex'); const encrypted = encrypt(raw);
    await rest('regular_employee_digital_muster_access?employee_id=eq.' + employeeId + '&revoked_at=is.null', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ revoked_at: new Date().toISOString() }) });
    await rest('regular_employee_digital_muster_access', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ employee_id: employeeId, token_hash: hash, ...encrypted }) });
    return res.status(200).json({ employee: employee[0], url: origin + '/digital-muster.html?token=' + raw });
  } catch (error) { console.error('Digital muster admin failed:', error?.message || error); return res.status(500).json({ error: 'Unable to complete the muster action.' }); }
}