// Daily E-Timeoffice import: staging only. This endpoint never writes to attendance or payroll.
const SUPABASE_URL = "https://iqltunrvlosxdxucibef.supabase.co";
const EXCLUDED_EMPLOYEE_CODES = new Set(["0001"]); // Administrator account; never import attendance.

function istDate(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const today = new Date(Date.UTC(Number(p.year), Number(p.month)-1, Number(p.day)));
  today.setUTCDate(today.getUTCDate()+offsetDays);
  return today.toISOString().slice(0,10);
}
function requestedDate(req) {
  const supplied = req.query?.date;
  if (supplied === undefined) return istDate(-1);
  if (typeof supplied !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(supplied)) {
    throw new Error("Invalid date. Use YYYY-MM-DD.");
  }
  const parsed = new Date(supplied + "T00:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0,10) !== supplied) {
    throw new Error("Invalid calendar date.");
  }
  if (supplied > istDate(0)) throw new Error("Future dates cannot be synchronised.");
  return supplied;
}
function apiDate(iso) {
  const [y,m,d] = iso.split("-");
  return d + "/" + m + "/" + y;
}
function safeText(value) {
  return value === null || value === undefined ? null : String(value);
}
async function supabaseGet(path, secret) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    headers: { apikey: secret, Authorization: "Bearer " + secret, Accept: "application/json" }
  });
  if (!r.ok) throw new Error("Supabase lookup failed (" + r.status + ")");
  return r.json();
}
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed." });
  }
  const cronSecret = process.env.CRON_SECRET;
  const dbSecret = process.env.SUPABASE_SECRET_KEY;
  const corporateId = process.env.ETIME_CORPORATE_ID;
  const apiUsername = process.env.ETIME_API_USERNAME;
  const apiPassword = process.env.ETIME_API_PASSWORD;
  if (!cronSecret || !dbSecret || !corporateId || !apiUsername || !apiPassword) {
    return res.status(500).json({ error: "Cron or integration environment variables are missing." });
  }
  const auth = req.headers.authorization || "";
  if (auth !== "Bearer " + cronSecret) return res.status(401).json({ error: "Unauthorized." });

  let date;
  try {
    date = requestedDate(req);
    const authValue = Buffer.from(corporateId + ":" + apiUsername + ":" + apiPassword + ":True", "utf8").toString("base64");
    const url = new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
    url.searchParams.set("Empcode", "ALL");
    url.searchParams.set("FromDate", apiDate(date));
    url.searchParams.set("ToDate", apiDate(date));
    const providerResponse = await fetch(url, {
      headers: { Authorization: "Basic " + authValue, "Content-Type": "application/json", Accept: "application/json" }
    });
    const providerText = await providerResponse.text();
    let provider;
    try { provider = JSON.parse(providerText); } catch { provider = null; }
    if (!providerResponse.ok || !provider) {
      console.error("E-Timeoffice daily download failed:", providerResponse.status);
      return res.status(502).json({ error: "E-Timeoffice daily download failed.", providerStatus: providerResponse.status });
    }
    const providerRows = Array.isArray(provider.InOutPunchData) ? provider.InOutPunchData : [];
    const providerError = provider.Error || provider.error || provider.Message || provider.message;
    if (providerError && !providerRows.length) {
      return res.status(502).json({ error: "E-Timeoffice returned an error message.", providerMessage: String(providerError) });
    }

    const [employeeRows, assignmentRows] = await Promise.all([
      supabaseGet("regular_employees?select=id,employee_code,employee_name,is_active&is_active=eq.true", dbSecret),
      supabaseGet("regular_employee_project_assignments?select=employee_id,project_id,effective_from,effective_to,is_active&is_active=eq.true&and=(or(effective_from.is.null,effective_from.lte." + date + "),or(effective_to.is.null,effective_to.gte." + date + "))", dbSecret)
    ]);
    const employeesByCode = new Map();
    for (const employee of employeeRows) {
      const key = String(employee.employee_code || "").trim().toUpperCase();
      if (!employeesByCode.has(key)) employeesByCode.set(key, []);
      employeesByCode.get(key).push(employee);
    }
    const assignmentsByEmployee = new Map();
    for (const assignment of assignmentRows) {
      if (!assignmentsByEmployee.has(assignment.employee_id)) assignmentsByEmployee.set(assignment.employee_id, []);
      assignmentsByEmployee.get(assignment.employee_id).push(assignment);
    }

    const staged = [];
    let excludedAdministrators = 0;
    for (const row of providerRows) {
      const code = String(row.Empcode || "").trim();
      if (!code) continue;
      if (EXCLUDED_EMPLOYEE_CODES.has(code.toUpperCase())) {
        excludedAdministrators++;
        continue;
      }
      const matches = employeesByCode.get(code.toUpperCase()) || [];
      const employee = matches.length === 1 ? matches[0] : null;
      const assignments = employee ? (assignmentsByEmployee.get(employee.id) || []) : [];
      const assignment = assignments.length === 1 ? assignments[0] : null;
      let status = "pending_review";
      if (matches.length !== 1) status = "unmatched_employee";
      else if (assignments.length === 0) status = "missing_project";
      else if (assignments.length > 1) status = "duplicate_conflict";
      staged.push({
        attendance_date: date,
        employee_code: code,
        employee_name: safeText(row.Name),
        employee_id: employee?.id || null,
        project_id: assignment?.project_id || null,
        in_time: safeText(row.INTime),
        out_time: safeText(row.OUTTime),
        work_time: safeText(row.WorkTime),
        overtime: safeText(row.OverTime),
        provider_status: safeText(row.Status),
        provider_remark: safeText(row.Remark),
        raw_payload: row,
        import_status: status,
        import_source: "etimeoffice"
      });
    }

    let inserted = 0;
    for (let i=0; i<staged.length; i+=100) {
      const batch = staged.slice(i,i+100);
      const write = await fetch(SUPABASE_URL + "/rest/v1/etimeoffice_attendance_imports?on_conflict=attendance_date,employee_code", {
        method: "POST",
        headers: {
          apikey: dbSecret,
          Authorization: "Bearer " + dbSecret,
          "Content-Type": "application/json",
          Prefer: "resolution=ignore-duplicates,return=representation"
        },
        body: JSON.stringify(batch)
      });
      if (!write.ok) {
        const errorText = await write.text();
        console.error("E-Timeoffice staging insert failed:", write.status, errorText.slice(0,500));
        throw new Error("Unable to save the attendance import staging batch.");
      }
      const saved = await write.json();
      inserted += Array.isArray(saved) ? saved.length : 0;
    }
    return res.status(200).json({
      ok: true,
      date,
      providerRecords: providerRows.length,
      excludedAdministrators,
      eligibleForReview: staged.filter(x => x.import_status === "pending_review").length,
      unmatchedEmployees: staged.filter(x => x.import_status === "unmatched_employee").length,
      missingProject: staged.filter(x => x.import_status === "missing_project").length,
      assignmentConflicts: staged.filter(x => x.import_status === "duplicate_conflict").length,
      newlyStaged: inserted,
      duplicateRowsSkipped: Math.max(0, staged.length-inserted),
      attendanceWritten: false,
      payrollChanged: false
    });
  } catch (error) {
    if (error?.message === "Invalid date. Use YYYY-MM-DD." || error?.message === "Invalid calendar date." || error?.message === "Future dates cannot be synchronised.") {
      return res.status(400).json({ error: error.message });
    }
    console.error("E-Timeoffice daily staging sync error:", error?.message || "unknown error");
    return res.status(500).json({ error: "Daily attendance staging sync failed. Check server logs." });
  }
}
