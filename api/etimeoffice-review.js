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
  const [hr, reviewers, profile] = await Promise.all([
    jsonFetch(SUPABASE_URL + "/rest/v1/regular_employee_hr_users?select=user_id&user_id=eq." + encodeURIComponent(user.id) + "&is_active=eq.true", { headers }),
    jsonFetch(SUPABASE_URL + "/rest/v1/regular_employee_etimeoffice_review_users?select=user_id&user_id=eq." + encodeURIComponent(user.id) + "&is_active=eq.true", { headers }),
    jsonFetch(SUPABASE_URL + "/rest/v1/user_profiles?select=is_admin,is_active&user_id=eq." + encodeURIComponent(user.id), { headers })
  ]);
  const allowed = (hr || []).length > 0 || (reviewers || []).length > 0 || (profile || []).some(p => p.is_admin === true && p.is_active === true);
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
      const date = typeof req.query?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
      const status = typeof req.query?.status === "string" ? req.query.status : "all";
      const allowedStatuses = new Set(["all","pending_review","unmatched_employee","missing_project","duplicate_conflict","reviewed","ignored"]);
      if (!allowedStatuses.has(status)) return res.status(400).json({ error: "Invalid status filter." });
      const params = new URLSearchParams({ select: "id,attendance_date,employee_code,employee_name,employee_id,project_id,in_time,out_time,work_time,overtime,provider_status,provider_remark,import_status,imported_at,reviewed_at,review_note", order: "attendance_date.desc,employee_name.asc", limit: "500" });
      if (date) params.set("attendance_date", "eq." + date);
      if (status !== "all") params.set("import_status", "eq." + status);
      const rows = await jsonFetch(base + "?" + params.toString(), { headers: access.headers });
      const employeeIds = [...new Set(rows.map(r => r.employee_id).filter(Boolean))];
      const attendanceRows = employeeIds.length ? await jsonFetch(SUPABASE_URL + "/rest/v1/regular_employee_attendance?select=employee_id,attendance_date&employee_id=in.(" + employeeIds.join(",") + ")", { headers: access.headers }) : [];
      const attendanceKeys = new Set((attendanceRows || []).map(a => a.employee_id + "|" + a.attendance_date));
      rows.forEach(r => { r.attendance_exists = !!r.employee_id && attendanceKeys.has(r.employee_id + "|" + r.attendance_date); });
      const projectIds = [...new Set(rows.map(r => r.project_id).filter(Boolean))];
      const [employeeRows, activityRows] = await Promise.all([
        employeeIds.length ? jsonFetch(SUPABASE_URL + "/rest/v1/regular_employees?select=id,nature_of_work,muster_category&id=in.(" + employeeIds.join(",") + ")", { headers: access.headers }) : [],
        projectIds.length ? jsonFetch(SUPABASE_URL + "/rest/v1/regular_activity_codes?select=id,project_id,activity_code,activity_name,is_active&is_active=eq.true&project_id=in.(" + projectIds.join(",") + ")&order=activity_code.asc", { headers: access.headers }) : []
      ]);
      const employees = new Map((employeeRows || []).map(e => [e.id, e]));
      const rowsWithOptions = rows.map(r => {
        const employee = employees.get(r.employee_id) || {};
        const activities = (activityRows || []).filter(a => a.project_id === r.project_id);
        const norm = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
        const work = norm(employee.nature_of_work);
        const match = activities.find(a => norm(a.activity_name) === work || norm(a.activity_code) === work);
        return { ...r, nature_of_work: employee.nature_of_work || "", suggested_activity_code_id: match?.id || null, activity_options: activities };
      });
      return res.status(200).json({ ok: true, rows: rowsWithOptions });
    }
    const body = req.body || {};
    const id = String(body.id || "");
    const decision = String(body.decision || "");
    const note = body.note == null ? null : String(body.note).trim().slice(0, 500);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !["reviewed","ignored","recover"].includes(decision)) {
      return res.status(400).json({ error: "Invalid review request." });
    }
    if (decision === "recover") {
      const corporateId = process.env.ETIME_CORPORATE_ID;
      const apiUsername = process.env.ETIME_API_USERNAME;
      const apiPassword = process.env.ETIME_API_PASSWORD;
      if (!corporateId || !apiUsername || !apiPassword) throw new Error("E-Timeoffice credentials are not configured.");
      const existing = await jsonFetch(base + "?select=id,attendance_date,employee_code,import_status,employee_id,project_id&id=eq." + encodeURIComponent(id), { headers: access.headers });
      if (!Array.isArray(existing) || existing.length !== 1 || existing[0].import_status !== "reviewed" || !existing[0].employee_id || !existing[0].project_id) {
        return res.status(409).json({ error: "Only matched, previously reviewed records can be recovered." });
      }
      const item = existing[0];
      const [year, month, day] = item.attendance_date.split("-");
      const authValue = Buffer.from(corporateId + ":" + apiUsername + ":" + apiPassword + ":True", "utf8").toString("base64");
      const providerUrl = new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
      providerUrl.searchParams.set("Empcode", item.employee_code);
      providerUrl.searchParams.set("FromDate", day + "/" + month + "/" + year);
      providerUrl.searchParams.set("ToDate", day + "/" + month + "/" + year);
      const providerResponse = await fetch(providerUrl, { headers: { Authorization: "Basic " + authValue, "Content-Type": "application/json", Accept: "application/json" } });
      const providerText = await providerResponse.text();
      let provider;
      try { provider = providerText ? JSON.parse(providerText) : null; } catch { provider = null; }
      if (!providerResponse.ok || !provider) return res.status(502).json({ error: "Could not refresh punches from E-Timeoffice." });
      const providerRows = Array.isArray(provider.InOutPunchData) ? provider.InOutPunchData : [];
      const matches = providerRows.filter(row => String(row.Empcode || "").trim().toUpperCase() === String(item.employee_code).trim().toUpperCase());
      if (matches.length !== 1) return res.status(409).json({ error: matches.length ? "E-Timeoffice returned multiple records for this employee and date; recovery was not performed." : "E-Timeoffice returned no daily record for this employee and date." });
      const punch = matches[0];
      const recovered = await jsonFetch(SUPABASE_URL + "/rest/v1/rpc/recover_etimeoffice_attendance_import", {
        method: "POST",
        headers: { ...access.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          p_import_id: id, p_in_time: punch.INTime == null ? null : String(punch.INTime),
          p_out_time: punch.OUTTime == null ? null : String(punch.OUTTime),
          p_work_time: punch.WorkTime == null ? null : String(punch.WorkTime),
          p_overtime: punch.OverTime == null ? null : String(punch.OverTime),
          p_provider_status: punch.Status == null ? null : String(punch.Status),
          p_provider_remark: punch.Remark == null ? null : String(punch.Remark),
          p_raw_payload: punch, p_reviewed_by: access.user.id
        })
      });
      return res.status(200).json({ ok: true, result: recovered, attendanceWritten: false, payrollChanged: false });
    }
    if (decision === "reviewed") {
      const activityCodeId = String(body.activity_code_id || "");
      if (!/^[0-9a-f-]{36}$/i.test(activityCodeId)) {
        return res.status(400).json({ error: "Select a valid project activity code." });
      }
      const result = await jsonFetch(SUPABASE_URL + "/rest/v1/rpc/approve_etimeoffice_attendance", {
        method: "POST",
        headers: { ...access.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ p_import_id: id, p_attendance_type: null, p_activity_code_id: activityCodeId, p_review_note: note, p_reviewed_by: access.user.id })
      });
      return res.status(200).json({ ok: true, result, attendanceWritten: true, payrollChanged: false });
    }
    const params = new URLSearchParams({ id: "eq." + id, import_status: "in.(pending_review,unmatched_employee,missing_project,duplicate_conflict)" });
    const update = await jsonFetch(base + "?" + params.toString(), {
      method: "PATCH",
      headers: { ...access.headers, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({ import_status: "ignored", reviewed_by: access.user.id, reviewed_at: new Date().toISOString(), review_note: note || "Ignored in HR review." })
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
