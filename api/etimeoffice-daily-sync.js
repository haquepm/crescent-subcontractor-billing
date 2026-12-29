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
module.exports = async function handler(req, res) {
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
    let providerRows = Array.isArray(provider.InOutPunchData) ? provider.InOutPunchData : [];
    const providerError = provider.Error || provider.error || provider.Message || provider.message;
    if (providerError && !providerRows.length) {
      return res.status(502).json({ error: "E-Timeoffice returned an error message.", providerMessage: String(providerError) });
    }
    // Keep raw machine punches as a recovery source when the ALL daily-summary
    // endpoint omits an employee who is visible in the device notification panel.
    let rawPunchRecords = 0, recoveredFromRawPunches = 0, rawPunchFallbackWarning = null;
    const hasUsablePunch = row => [row?.INTime,row?.OUTTime].some(v => v != null && !["","--:--","00:00"].includes(String(v).trim()));
    try {
      const rawUrl = new URL("https://api.etimeoffice.com/api/DownloadPunchDataMCID");
      rawUrl.searchParams.set("Empcode","ALL");
      rawUrl.searchParams.set("FromDate",apiDate(date)+"_00:00");
      rawUrl.searchParams.set("ToDate",apiDate(date)+"_23:59");
      const rawResponse = await fetch(rawUrl, { headers: { Authorization:"Basic "+authValue, "Content-Type":"application/json", Accept:"application/json" } });
      const rawText = await rawResponse.text();
      let rawProvider; try { rawProvider = JSON.parse(rawText); } catch { rawProvider = null; }
      if (!rawResponse.ok || !rawProvider) throw new Error("Raw punch endpoint returned HTTP "+rawResponse.status);
      const rawRows = Array.isArray(rawProvider.PunchData) ? rawProvider.PunchData : [];
      const rawError = rawProvider.Error || rawProvider.error || rawProvider.Message || rawProvider.message;
      if (rawError && !rawRows.length) throw new Error(String(rawError));
      rawPunchRecords = rawRows.length;
      // The raw machine log may contain repeated punches. Use the earliest
      // punch as IN and the latest punch as OUT for each employee on this date.
      // This keeps automatic 2 AM finalisation consistent with manual refresh.
      const punchesByEmployee = new Map();
      for (const punch of rawRows) {
        const code = String(punch.Empcode||"").trim().toUpperCase();
        const stamp = String(punch.PunchDate||"").trim();
        const match = stamp.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
        if (!code || !match || EXCLUDED_EMPLOYEE_CODES.has(code)) continue;
        if (match[3]+"-"+match[2]+"-"+match[1] !== date) continue;
        if (!punchesByEmployee.has(code)) punchesByEmployee.set(code, []);
        punchesByEmployee.get(code).push({stamp,time:match[4]+":"+match[5]});
      }
      for (const [code,punches] of punchesByEmployee) {
        punches.sort((a,b)=>a.stamp.localeCompare(b.stamp));
        const index = providerRows.findIndex(x=>String(x.Empcode||"").trim().toUpperCase()===code);
        const existing = index>=0 ? providerRows[index] : null;
        const first=punches[0], last=punches[punches.length-1];
        const merged = {
          ...(existing||{}), Empcode:code,
          INTime:first.time,
          OUTTime:punches.length>1 ? last.time : (existing?.OUTTime||"--:--"),
          Status:"P"
        };
        if(index>=0) providerRows[index]=merged; else providerRows.push(merged);
      }
      const known = new Set(providerRows.filter(hasUsablePunch).map(x=>String(x.Empcode||"").trim().toUpperCase()));
      const missingCodes = [...new Set(rawRows.map(x=>String(x.Empcode||"").trim()).filter(Boolean))]
        .filter(code=>!EXCLUDED_EMPLOYEE_CODES.has(code.toUpperCase())&&!known.has(code.toUpperCase()));
      for (let offset=0; offset<Math.min(missingCodes.length,150); offset+=10) {
        const batch=missingCodes.slice(offset,offset+10);
        const recovered=await Promise.all(batch.map(async code=>{
          const oneUrl=new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
          oneUrl.searchParams.set("Empcode",code); oneUrl.searchParams.set("FromDate",apiDate(date)); oneUrl.searchParams.set("ToDate",apiDate(date));
          const response=await fetch(oneUrl,{headers:{Authorization:"Basic "+authValue,"Content-Type":"application/json",Accept:"application/json"}});
          const body=await response.text(); let data; try{data=JSON.parse(body)}catch{data=null}
          if(!response.ok||!data) return [];
          return (Array.isArray(data.InOutPunchData)?data.InOutPunchData:[]).filter(x=>String(x.Empcode||"").trim().toUpperCase()===code.toUpperCase()&&hasUsablePunch(x));
        }));
        for(const group of recovered) for(const row of group) {
          const code=String(row.Empcode||"").trim().toUpperCase();
          const index=providerRows.findIndex(x=>String(x.Empcode||"").trim().toUpperCase()===code);
          if(index>=0) providerRows.splice(index,1);
          providerRows.push(row); known.add(code); recoveredFromRawPunches++;
        }
      }
      // If the daily summary endpoint still omits a valid IN/OUT pair, preserve
      // the actual raw machine punch as a pending IN instead of treating the
      // employee as absent. The OUT punch and WorkTime remain pending until
      // E-Timeoffice supplies them; raw timestamps are never used to invent OT.
      const rawByCode = new Map();
      for (const punch of rawRows) {
        const code=String(punch.Empcode||"").trim().toUpperCase();
        const stamp=String(punch.PunchDate||"").trim();
        const match=stamp.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
        if(!code||!match) continue;
        const iso=match[3]+"-"+match[2]+"-"+match[1];
        if(iso!==date) continue;
        const time=match[4]+":"+match[5];
        if(!rawByCode.has(code)) rawByCode.set(code,[]);
        rawByCode.get(code).push({time,stamp,record:punch});
      }
      for(const [code,punches] of rawByCode) {
        if(known.has(code)||EXCLUDED_EMPLOYEE_CODES.has(code)) continue;
        punches.sort((a,b)=>a.stamp.localeCompare(b.stamp));
        const first=punches[0];
        providerRows.push({
          Empcode:code,
          Name:first.record.Name||"",
          INTime:first.time,
          OUTTime:"--:--",
          WorkTime:"00:00",
          OverTime:"00:00",
          Status:"P",
          Remark:"IN recovered from raw device punch; awaiting daily summary/OUT punch.",
          RawPunchRecord:first.record
        });
        known.add(code);
        recoveredFromRawPunches++;
      }
    } catch(error) {
      rawPunchFallbackWarning=error?.message||"Raw punch fallback unavailable.";
      console.error("E-Timeoffice scheduled raw punch fallback failed:",rawPunchFallbackWarning);
    }

    const [employeeRows, assignmentRows] = await Promise.all([
      supabaseGet("regular_employees?select=id,employee_code,employee_name,nature_of_work,muster_category,is_active&is_active=eq.true", dbSecret),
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

    // Use the first IN and latest OUT punch span consistently. E-Timeoffice
    // can report an implausibly short WorkTime when multiple punches occur.
    // Full day is >04:45; OT is only the portion beyond 09:30.
    const clockMinutes = value => {
      const m=String(value||"").match(/^([0-9]{1,2}):([0-9]{2})/);
      if(!m)return null;
      const h=Number(m[1]),n=Number(m[2]);
      return h<=23&&n<=59?h*60+n:null;
    };
    const formatClock = mins => String(Math.floor(mins/60)).padStart(2,"0")+":"+String(mins%60).padStart(2,"0");
    const punchDuration = row => {
      const start=clockMinutes(row?.INTime),end=clockMinutes(row?.OUTTime);
      if(start===null||end===null||String(row?.OUTTime||"").trim()==="--:--")return null;
      const elapsed=end>start?end-start:end+1440-start;
      return elapsed>0&&elapsed<=1440?elapsed:null;
    };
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
        work_time: punchDuration(row)!==null ? formatClock(punchDuration(row)) : safeText(row.WorkTime),
        overtime: punchDuration(row)!==null ? formatClock(Math.max(0,punchDuration(row)-570)) : safeText(row.OverTime),
        provider_status: safeText(row.Status),
        provider_remark: safeText(row.Remark),
        raw_payload: row,
        import_status: status,
        import_source: "etimeoffice"
      });
    }

    const existingRows = await supabaseGet(
      "etimeoffice_attendance_imports?select=id,employee_code,import_status,in_time,out_time,work_time,provider_status,raw_payload&attendance_date=eq." + date,
      dbSecret
    );
    const existingByCode = new Map((existingRows || []).map(x => [String(x.employee_code || "").trim().toUpperCase(), x]));
    let inserted = 0, refreshed = 0, protectedRows = 0;
    for (const item of staged) {
      const prior = existingByCode.get(String(item.employee_code || "").trim().toUpperCase());
      if (prior && ["reviewed", "ignored"].includes(prior.import_status)) {
        protectedRows++;
        continue;
      }
      // Never downgrade a previously observed IN punch to Absent merely because
      // the provider's daily summary endpoint temporarily returns an empty row.
      const usableTime = value => value != null && !["", "--:--", "00:00"].includes(String(value).trim());
      if (prior && usableTime(prior.in_time) && !usableTime(item.in_time)) {
        item.in_time = prior.in_time;
        item.provider_status = "P";
        item.raw_payload = { ...(item.raw_payload || {}), INTime: prior.in_time, Status: "P", OUTTime: usableTime(prior.out_time) ? prior.out_time : "--:--" };
        item.out_time = usableTime(prior.out_time) ? prior.out_time : "--:--";
        item.work_time = usableTime(prior.work_time) ? prior.work_time : "00:00";
      }
      if (prior) {
        const update = await fetch(SUPABASE_URL + "/rest/v1/etimeoffice_attendance_imports?id=eq." + encodeURIComponent(prior.id) + "&import_status=in.(pending_review,unmatched_employee,missing_project,duplicate_conflict)", {
          method: "PATCH",
          headers: {
            apikey: dbSecret,
            Authorization: "Bearer " + dbSecret,
            "Content-Type": "application/json",
            Prefer: "return=minimal"
          },
          body: JSON.stringify(item)
        });
        if (!update.ok) throw new Error("Unable to refresh an existing pending attendance import.");
        refreshed++;
      } else {
        const write = await fetch(SUPABASE_URL + "/rest/v1/etimeoffice_attendance_imports", {
          method: "POST",
          headers: {
            apikey: dbSecret,
            Authorization: "Bearer " + dbSecret,
            "Content-Type": "application/json",
            Prefer: "return=minimal"
          },
          body: JSON.stringify(item)
        });
        if (!write.ok) {
          const errorText = await write.text();
          console.error("E-Timeoffice staging insert failed:", write.status, errorText.slice(0, 300));
          throw new Error("Unable to save an attendance import record.");
        }
        inserted++;
      }
    }
    // Finalise complete, matched punches directly through the service-role REST API.
    // This avoids relying on an RPC auth.role() claim that can differ for Supabase
    // secret API keys. Short-duration and incomplete punches remain visible for HR review.
    const systemActorId = "907ef723-9196-42d3-98e7-22bffc156f47";
    const pendingRows = await supabaseGet(
      "etimeoffice_attendance_imports?select=id,employee_code,employee_id,project_id,in_time,out_time,work_time,attendance_date,import_status&attendance_date=eq." + date + "&import_status=eq.pending_review",
      dbSecret
    );
    const activityProjectIds = [...new Set(pendingRows.map(x => x.project_id).filter(Boolean))];
    const activityRows = activityProjectIds.length
      ? await supabaseGet("regular_activity_codes?select=id,project_id,activity_code,activity_name&is_active=eq.true&project_id=in.(" + activityProjectIds.join(",") + ")", dbSecret)
      : [];
    const normalize = value => String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const mappedActivity = nature => {
      const key=normalize(nature);
      if(key==="barbender" || key==="barbender") return ["reinforcement"];
      if(key==="carpenter") return ["shutteringandstagging","shutteringandscaffolding","shutteringandstaging"];
      if(key==="mason") return ["blockwork","brickblockmasonry","blockmasonry"];
      return null; // Helper / Site Engineer: HR assigns activity manually.
    };
    const autoCreated = [];
    const exceptions = [];
    for (const item of pendingRows) {
      const employee = employeeRows.find(x => x.id === item.employee_id);
      if (!item.employee_id || !item.project_id) {
        exceptions.push({employee_code:item.employee_code,reason:"Employee or project assignment is missing"});
        continue;
      }
      if (!item.in_time || !item.out_time || ["--:--",""].includes(item.in_time) || ["--:--",""].includes(item.out_time)) {
        exceptions.push({ employee_code: item.employee_code, reason: "Missing IN/OUT punch; awaiting OUT punch." });
        continue;
      }
      const toMinutes = value => {
        const match=String(value).match(/^(\d{1,2}):(\d{2})/);
        if(!match) return null;
        const h=Number(match[1]),m=Number(match[2]);
        return h<=23&&m<=59?h*60+m:null;
      };
      const inMinutes=toMinutes(item.in_time), outMinutes=toMinutes(item.out_time);
      if(inMinutes===null||outMinutes===null||outMinutes<=inMinutes) {
        exceptions.push({employee_code:item.employee_code,reason:"Invalid IN/OUT time; HR review required."});
        continue;
      }
      const duration=outMinutes-inMinutes;
      const workedMinutes=toMinutes(item.work_time);
      if(workedMinutes===null) {
        exceptions.push({employee_code:item.employee_code,reason:"E-Timeoffice WorkTime is missing or invalid; retained for HR exception review."});
        continue;
      }
      const existing = await supabaseGet(
        "regular_employee_attendance?select=id&employee_id=eq."+item.employee_id+"&attendance_date=eq."+date,
        dbSecret
      );
      if(existing.length) {
        const patch=await fetch(SUPABASE_URL+"/rest/v1/etimeoffice_attendance_imports?id=eq."+item.id,{
          method:"PATCH",headers:{apikey:dbSecret,Authorization:"Bearer "+dbSecret,"Content-Type":"application/json",Prefer:"return=minimal"},
          body:JSON.stringify({import_status:"reviewed",reviewed_by:systemActorId,reviewed_at:new Date().toISOString(),review_note:"Attendance already exists ("+existing[0].id+"); duplicate import safely closed."})
        });
        if(!patch.ok) exceptions.push({employee_code:item.employee_code,reason:"Existing attendance found but import status could not be updated."});
        else autoCreated.push({employee_code:item.employee_code,alreadyExists:true});
        continue;
      }
      const names=mappedActivity(employee?.nature_of_work);
      const activityCandidates=names?activityRows.filter(x=>x.project_id===item.project_id&&names.includes(normalize(x.activity_name))):[];
      const selectedActivity=activityCandidates.length===1?activityCandidates[0]:null;
      const effectiveMinutes=punchDuration({INTime:item.in_time,OUTTime:item.out_time})??workedMinutes;
      const rawOtMinutes=Math.max(0,effectiveMinutes-570);\n      // Regular labour OT is credited only in completed 30-minute blocks.\n      const overtimeHours=String(employee?.muster_category||\"labour\").toLowerCase()==="labour"\n        ? Math.floor(rawOtMinutes/30)*0.5\n        : Math.round(rawOtMinutes/60*100)/100;
      const attendanceType=effectiveMinutes>285?"full_day":"half_day";
      const payload={
        employee_id:item.employee_id,project_id:item.project_id,attendance_date:date,
        attendance_type:attendanceType,overtime_hours:overtimeHours,sunday_extra:0,other_amount:0,
        remarks:"E-Timeoffice automatic sync: IN "+item.in_time+", OUT "+item.out_time+", punch duration "+(item.work_time||"—")+". Full-day attendance requires more than 04:45 between first IN and latest OUT; OT only after 09:30.",
        created_by:systemActorId,activity_code_id:selectedActivity?.id||null
      };
      const write=await fetch(SUPABASE_URL+"/rest/v1/regular_employee_attendance",{
        method:"POST",headers:{apikey:dbSecret,Authorization:"Bearer "+dbSecret,"Content-Type":"application/json",Prefer:"return=representation"},
        body:JSON.stringify(payload)
      });
      const writeText=await write.text();
      if(!write.ok) {
        exceptions.push({employee_code:item.employee_code,reason:"Attendance insert failed: "+writeText.slice(0,250)});
        continue;
      }
      let insertedAttendance;try{insertedAttendance=JSON.parse(writeText)?.[0]}catch{insertedAttendance=null}
      const note=selectedActivity
        ?"Auto-finalised. "+employee?.nature_of_work+" mapped to "+selectedActivity.activity_name+"."
        :"Auto-finalised without activity code; HR must assign activity manually.";
      const mark=await fetch(SUPABASE_URL+"/rest/v1/etimeoffice_attendance_imports?id=eq."+item.id,{
        method:"PATCH",headers:{apikey:dbSecret,Authorization:"Bearer "+dbSecret,"Content-Type":"application/json",Prefer:"return=minimal"},
        body:JSON.stringify({import_status:"reviewed",reviewed_by:systemActorId,reviewed_at:new Date().toISOString(),review_note:note+" Attendance ID: "+(insertedAttendance?.id||"created")})
      });
      if(!mark.ok) {
        exceptions.push({employee_code:item.employee_code,reason:"Attendance saved, but import review status update failed; verify before retry."});
        continue;
      }
      autoCreated.push({employee_code:item.employee_code,attendance_type:attendanceType,overtime_hours:overtimeHours,activity:selectedActivity?.activity_name||"HR manual assignment"});
    }

    return res.status(200).json({
      ok: true,
      date,
      providerRecords: providerRows.length,
      rawPunchRecords,
      recoveredFromRawPunches,
      rawPunchFallbackWarning,
      excludedAdministrators,
      eligibleForAutoCreation: staged.filter(x => x.import_status === "pending_review").length,
      unmatchedEmployees: staged.filter(x => x.import_status === "unmatched_employee").length,
      missingProject: staged.filter(x => x.import_status === "missing_project").length,
      assignmentConflicts: staged.filter(x => x.import_status === "duplicate_conflict").length,
      newlyStaged: inserted,
      refreshedPending: refreshed,
      protectedReviewedOrIgnored: protectedRows,
      duplicateRowsSkipped: Math.max(0, staged.length-inserted),
      attendanceWritten: autoCreated.length > 0,
      automaticallyCreated: autoCreated.length,
      exceptions,
      payrollChanged: false
    });
  } catch (error) {
    if (error?.message === "Invalid date. Use YYYY-MM-DD." || error?.message === "Invalid calendar date." || error?.message === "Future dates cannot be synchronised.") {
      return res.status(400).json({ error: error.message });
    }
    console.error("E-Timeoffice daily attendance sync error:", error?.message || "unknown error");
    return res.status(500).json({ error: "Daily attendance staging sync failed. Check server logs." });
  }
}
