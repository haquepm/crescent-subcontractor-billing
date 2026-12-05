// Read-only E-Timeoffice punch test for the Regular Employee Muster module.
// Credentials are server-side Vercel environment variables only.
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseSecret = process.env.SUPABASE_SECRET_KEY;
  const supabaseAnon = process.env.SUPABASE_ANON_KEY;
  const corporateId = process.env.ETIME_CORPORATE_ID;
  const apiUsername = process.env.ETIME_API_USERNAME;
  const apiPassword = process.env.ETIME_API_PASSWORD;

  if (!supabaseUrl || !supabaseSecret || !supabaseAnon) {
    return res.status(500).json({ error: "The module authentication service is not configured." });
  }
  if (!corporateId || !apiUsername || !apiPassword) {
    return res.status(500).json({ error: "E-Timeoffice credentials are missing from the server environment." });
  }

  try {
    const authHeader = req.headers.authorization || "";
    const accessToken = authHeader.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!accessToken) return res.status(401).json({ error: "Please sign in again." });

    const base = supabaseUrl.replace(/\/$/, "");
    const userResponse = await fetch(base + "/auth/v1/user", {
      headers: { apikey: supabaseAnon, Authorization: "Bearer " + accessToken }
    });
    if (!userResponse.ok) return res.status(401).json({ error: "Your session is invalid or expired. Please sign in again." });
    const user = await userResponse.json();
    if (!user?.id) return res.status(401).json({ error: "Unable to verify your user session." });

    const profileUrl = new URL("/rest/v1/user_profiles", base);
    profileUrl.searchParams.set("select", "is_admin");
    profileUrl.searchParams.set("user_id", "eq." + user.id);
    profileUrl.searchParams.set("limit", "1");
    const hrUrl = new URL("/rest/v1/regular_employee_hr_users", base);
    hrUrl.searchParams.set("select", "user_id");
    hrUrl.searchParams.set("user_id", "eq." + user.id);
    hrUrl.searchParams.set("is_active", "eq.true");
    hrUrl.searchParams.set("limit", "1");
    const adminHeaders = { apikey: supabaseSecret, Authorization: "Bearer " + supabaseSecret };
    const [profileResponse, hrResponse] = await Promise.all([
      fetch(profileUrl, { headers: adminHeaders }),
      fetch(hrUrl, { headers: adminHeaders })
    ]);
    if (!profileResponse.ok || !hrResponse.ok) throw new Error("Unable to verify HR permissions.");
    const [profiles, hrUsers] = await Promise.all([profileResponse.json(), hrResponse.json()]);
    if (!profiles?.[0]?.is_admin && !hrUsers?.length) {
      return res.status(403).json({ error: "Only HR users or System Admins can run the E-Timeoffice test." });
    }

    const attendanceDate = typeof req.body?.attendanceDate === "string" ? req.body.attendanceDate : "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) {
      return res.status(400).json({ error: "Select a valid attendance date." });
    }
    const [year, month, day] = attendanceDate.split("-");
    const apiDate = day + "/" + month + "/" + year;
    const fromDate = apiDate + "_00:00";
    const toDate = apiDate + "_23:59";
    const authValue = Buffer.from(corporateId + ":" + apiUsername + ":" + apiPassword + ":True", "utf8").toString("base64");
    const apiUrl = new URL("https://api.etimeoffice.com/api/DownloadPunchDataMCID");
    apiUrl.searchParams.set("Empcode", "TEST001");
    apiUrl.searchParams.set("FromDate", fromDate);
    apiUrl.searchParams.set("ToDate", toDate);

    const punchResponse = await fetch(apiUrl, {
      method: "GET",
      headers: {
        Authorization: "Basic " + authValue,
        "Content-Type": "application/json",
        Accept: "application/json"
      }
    });
    const responseText = await punchResponse.text();
    let payload;
    try { payload = JSON.parse(responseText); }
    catch { payload = null; }

    if (!punchResponse.ok) {
      console.error("E-Timeoffice test failed with HTTP status:", punchResponse.status);
      return res.status(502).json({
        error: "E-Timeoffice rejected the API request.",
        providerStatus: punchResponse.status,
        providerMessage: payload?.Message || payload?.message || payload?.Error || null
      });
    }
    if (!payload || typeof payload !== "object") {
      return res.status(502).json({ error: "E-Timeoffice returned an unreadable response." });
    }
    const rows = Array.isArray(payload.PunchData) ? payload.PunchData : [];
    const providerError = payload.Error || payload.error || payload.Message || payload.message;
    if (providerError && !rows.length) {
      return res.status(502).json({ error: "E-Timeoffice returned an API message.", providerMessage: String(providerError) });
    }

    // Fetch the provider's daily IN/OUT summary as well as the raw machine punches.
    // This avoids guessing IN/OUT from punch order or relying on an optional M_Flag.
    const inOutUrl = new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
    inOutUrl.searchParams.set("Empcode", "TEST001");
    inOutUrl.searchParams.set("FromDate", apiDate);
    inOutUrl.searchParams.set("ToDate", apiDate);
    const inOutResponse = await fetch(inOutUrl, {
      method: "GET",
      headers: {
        Authorization: "Basic " + authValue,
        "Content-Type": "application/json",
        Accept: "application/json"
      }
    });
    const inOutText = await inOutResponse.text();
    let inOutPayload;
    try { inOutPayload = JSON.parse(inOutText); } catch { inOutPayload = null; }
    if (!inOutResponse.ok || !inOutPayload || typeof inOutPayload !== "object") {
      console.error("E-Timeoffice IN/OUT summary request failed:", inOutResponse.status);
      return res.status(502).json({
        error: "Raw punches were retrieved, but E-Timeoffice IN/OUT summary could not be verified.",
        providerStatus: inOutResponse.status
      });
    }
    const inOutRows = Array.isArray(inOutPayload.InOutPunchData) ? inOutPayload.InOutPunchData : [];
    const inOutError = inOutPayload.Error || inOutPayload.error || inOutPayload.Message || inOutPayload.message;
    if (inOutError && !inOutRows.length) {
      return res.status(502).json({
        error: "Raw punches were retrieved, but E-Timeoffice returned an IN/OUT summary message.",
        providerMessage: String(inOutError)
      });
    }

    return res.status(200).json({
      ok: true,
      employeeCode: "TEST001",
      attendanceDate,
      count: rows.length,
      punches: rows.map(row => ({
        name: row.Name ?? "",
        employeeCode: row.Empcode ?? "",
        punchDate: row.PunchDate ?? "",
        flag: row.M_Flag ?? "",
        machineId: row.mcid ?? ""
      })),
      dailySummary: inOutRows.map(row => ({
        name: row.Name ?? "",
        employeeCode: row.Empcode ?? "",
        inTime: row.INTime ?? "",
        outTime: row.OUTTime ?? "",
        workTime: row.WorkTime ?? "",
        overTime: row.OverTime ?? "",
        status: row.Status ?? "",
        date: row.DateString ?? "",
        remark: row.Remark ?? "",
        lateIn: row.Late_In ?? "",
        earlyOut: row.Erl_Out ?? ""
      }))
    });
  } catch (error) {
    console.error("E-Timeoffice test error:", error?.message || "unknown error");
    return res.status(502).json({ error: "Unable to complete the E-Timeoffice test. Check the server logs for details." });
  }
}
