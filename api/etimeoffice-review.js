// HR-only review API for E-Timeoffice staging. This endpoint never writes attendance or payroll.
const SUPABASE_URL = "https://iqltunrvlosxdxucibef.supabase.co";
const SUPABASE_PUBLIC_KEY = "sb_publishable_F6gwvkXDVWv7baPVOcOMmQ_iuB1iNwT";

async function jsonFetch(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) throw new Error("Supabase request failed (" + response.status + ").");
  return data;
}
async function authorize(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7);
  const user = await jsonFetch(SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: SUPABASE_PUBLIC_KEY, Authorization: "Bearer " + token }
  });
  if (!user?.id) return null;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("Server database key is not configured.");
  const headers = { apikey: key, Authorization: "Bearer " + key, Accept: "application/json" };
  const [hr, profile] = await Promise.all([
    jsonFetch(SUPABASE_URL + "/rest/v1/regular_employee_hr_users?select=user_id&user_id=eq." + encodeURIComponent(user.id) + "&is_active=eq.true", { headers }),
    jsonFetch(SUPABASE_URL + "/rest/v1/user_profiles?select=is_admin,is_active&user_id=eq." + encodeURIComponent(user.id), { headers })
  ]);
  const allowed = (hr || []).length > 0 || (profile || []).some(p => p.is_admin === true && p.is_active === true);
  return allowed ? { user, key, headers } : null;
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Vary", "Authorization");
  if (!["GET", "POST"].includes(req.method)) {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed." });
  }
  try {
    const access = await authorize(req);
    if (!access) return res.status(403).json({ error: "HR/Admin access required." });
    const base = SUPABASE_URL + "/rest/v1/etimeoffice_attendance_imports";
    if (req.method === "GET") {
      const date = typeof req.query?.date === "string" && /^\\d{4}-\\d{2}-\\d{2}$/.test(req.query.date) ? req.query.date : null;
      const status = typeof req.query?.status === "string" ? req.query.status : "all";
      const allowedStatuses = new Set(["all","pending_review","unmatched_employee","missing_project","duplicate_conflict","reviewed","ignored"]);
      if (!allowedStatuses.has(status)) return res.status(400).json({ error: "Invalid status filter." });
      const params = new URLSearchParams({ select: "id,attendance_date,employee_code,employee_name,employee_id,project_id,in_time,out_time,work_time,overtime,provider_status,provider_remark,import_status,imported_at,reviewed_at,review_note", order: "attendance_date.desc,employee_name.asc", limit: "500" });
      if (date) params.set("attendance_date", "eq." + date);
      if (status !== "all") params.set("import_status", "eq." + status);
      const rows = await jsonFetch(base + "?" + params.toString(), { headers: access.headers });
      return res.status(200).json({ ok: true, rows });
    }
    const body = req.body || {};
    const id = String(body.id || "");
    const decision = String(body.decision || "");
    const note = body.note == null ? null : String(body.note).trim().slice(0, 500);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !["reviewed","ignored"].includes(decision)) {
      return res.status(400).json({ error: "Invalid review request." });
    }
    const params = new URLSearchParams({ id: "eq." + id, import_status: "in.(pending_review,unmatched_employee,missing_project,duplicate_conflict)" });
    const update = await jsonFetch(base + "?" + params.toString(), {
      method: "PATCH",
      headers: { ...access.headers, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ import_status: decision, reviewed_by: access.user.id, reviewed_at: new Date().toISOString(), review_note: note || (decision === "reviewed" ? "Approved in HR review; attendance entry not yet created." : "Ignored in HR review.") })
    });
    if (!Array.isArray(update) || update.length !== 1) {
      return res.status(409).json({ error: "This record was already reviewed or is no longer available. Refresh the list." });
    }
    return res.status(200).json({ ok: true, record: update[0], attendanceWritten: false, payrollChanged: false });
  } catch (error) {
    console.error("E-Timeoffice review API error:", error?.message || "unknown error");
    return res.status(500).json({ error: "Unable to process the HR review request." });
  }
}
