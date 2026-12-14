// HR-triggered E-Timeoffice device sync. Refreshes staging and reconciles same-day system-created attendance.
const SUPABASE_URL = "https://iqltunrvlosxdxucibef.supabase.co";
const PUBLIC_KEY = "sb_publishable_F6gwvkXDVWv7baPVOcOMmQ_iuB1iNwT";
const EXCLUDED = new Set(["0001"]);

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let data = null;
  try { data = body ? JSON.parse(body) : null; } catch {}
  if (!response.ok) throw new Error("Request failed (" + response.status + ").");
  return data;
}
async function authorize(req) {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return null;
  const user = await requestJson(SUPABASE_URL + "/auth/v1/user", {
    headers: { apikey: PUBLIC_KEY, Authorization: auth }
  });
  if (!user?.id) return null;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!secret) throw new Error("Server database key is not configured.");
  const headers = { apikey: secret, Authorization: "Bearer " + secret, Accept: "application/json" };
  const [hr, reviewers, profiles] = await Promise.all([
    requestJson(SUPABASE_URL + "/rest/v1/regular_employee_hr_users?select=user_id&user_id=eq." + encodeURIComponent(user.id) + "&is_active=eq.true", { headers }),
    requestJson(SUPABASE_URL + "/rest/v1/regular_employee_etimeoffice_review_users?select=user_id&user_id=eq." + encodeURIComponent(user.id) + "&is_active=eq.true", { headers }),
    requestJson(SUPABASE_URL + "/rest/v1/user_profiles?select=is_admin,is_active&user_id=eq." + encodeURIComponent(user.id), { headers })
  ]);
  if (!(hr || []).length && !(reviewers || []).length && !(profiles || []).some(p => p.is_admin === true && p.is_active === true)) return null;
  return { user, secret, headers };
}
function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === value;
}
function dateForProvider(iso) { const [y,m,d] = iso.split("-"); return d + "/" + m + "/" + y; }
function safe(v) { return v == null ? null : String(v); }
export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).json({error:"Method not allowed."}); }
  try {
    const access = await authorize(req);
    if (!access) return res.status(403).json({error:"HR/Admin access required."});
    const date = String(req.body?.date || "");
    const today = new Intl.DateTimeFormat("en-CA", {timeZone:"Asia/Kolkata",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
    if (!validDate(date)) return res.status(400).json({error:"Choose a valid date."});
    if (date > today) return res.status(400).json({error:"Future dates cannot be synchronised."});
    const corporateId=process.env.ETIME_CORPORATE_ID, username=process.env.ETIME_API_USERNAME, password=process.env.ETIME_API_PASSWORD;
    if (!corporateId || !username || !password) return res.status(500).json({error:"E-Timeoffice credentials are not configured on the server."});
    const basic=Buffer.from(corporateId+":"+username+":"+password+":True","utf8").toString("base64");
    const url=new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
    url.searchParams.set("Empcode","ALL"); url.searchParams.set("FromDate",dateForProvider(date)); url.searchParams.set("ToDate",dateForProvider(date));
    const provider=await requestJson(url.toString(),{headers:{Authorization:"Basic "+basic,"Content-Type":"application/json",Accept:"application/json"}});
    const rows=Array.isArray(provider?.InOutPunchData)?provider.InOutPunchData:[];
    const providerError=provider?.Error||provider?.error||provider?.Message||provider?.message;
    if(providerError&&!rows.length)return res.status(502).json({error:"E-Timeoffice: "+String(providerError)});

    // Some E-Timeoffice accounts return an incomplete ALL daily-summary result
    // while the raw machine-punch endpoint already contains the missing employee.
    // Use raw punches to identify only those missing employee codes, then request
    // each missing employee's daily summary individually. Never guess IN/OUT times.
    let rawPunchRecords=0, recoveredFromRawPunches=0, rawPunchFallbackWarning=null;
    let rawRows=[];
    try {
      const rawUrl=new URL("https://api.etimeoffice.com/api/DownloadPunchDataMCID");
      rawUrl.searchParams.set("Empcode","ALL");
      rawUrl.searchParams.set("FromDate",dateForProvider(date)+"_00:00");
      rawUrl.searchParams.set("ToDate",dateForProvider(date)+"_23:59");
      const rawProvider=await requestJson(rawUrl.toString(),{headers:{Authorization:"Basic "+basic,"Content-Type":"application/json",Accept:"application/json"}});
      rawRows=Array.isArray(rawProvider?.PunchData)?rawProvider.PunchData:[];
      const rawError=rawProvider?.Error||rawProvider?.error||rawProvider?.Message||rawProvider?.message;
      if(rawError&&!rawRows.length) throw new Error(String(rawError));
      rawPunchRecords=rawRows.length;
      // Raw machine punches are the source of truth for the day's first IN and
      // latest OUT. Employees may punch repeatedly; use earliest and latest
      // chronological punches rather than the first OUT returned by summary.
      const punchesByEmployee=new Map();
      for(const punch of rawRows){
        const code=String(punch.Empcode||"").trim().toUpperCase();
        const stamp=String(punch.PunchDate||"").trim();
        const match=stamp.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
        if(!code||!match||EXCLUDED.has(code))continue;
        if(match[3]+"-"+match[2]+"-"+match[1]!==date)continue;
        if(!punchesByEmployee.has(code))punchesByEmployee.set(code,[]);
        punchesByEmployee.get(code).push({stamp,time:match[4]+":"+match[5]});
      }
      for(const [code,punches] of punchesByEmployee){
        punches.sort((a,b)=>a.stamp.localeCompare(b.stamp));
        const index=rows.findIndex(x=>String(x.Empcode||"").trim().toUpperCase()===code);
        const existing=index>=0?rows[index]:null;
        const first=punches[0],last=punches[punches.length-1];
        const merged={
          ...(existing||{}),Empcode:code,
          INTime:first.time,
          OUTTime:punches.length>1?last.time:(existing?.OUTTime||"--:--"),
          Status:"P"
        };
        if(index>=0)rows[index]=merged;else rows.push(merged);
      }
      // Preserve raw machine IN punches when the daily summary incorrectly reports Absent.
      // This is shared by the manual Refresh button and the scheduled importer.
      const rawByCode=new Map();
      for(const punch of rawRows){
        const code=String(punch.Empcode||"").trim().toUpperCase();
        const stamp=String(punch.PunchDate||"").trim();
        const match=stamp.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
        if(!code||!match||code==="0001")continue;
        if(match[3]+"-"+match[2]+"-"+match[1]!==date)continue;
        if(!rawByCode.has(code))rawByCode.set(code,[]);
        rawByCode.get(code).push({stamp,time:match[4]+":"+match[5],record:punch});
      }
      for(const [code,punches] of rawByCode){
        const existingIndex=rows.findIndex(p=>String(p.Empcode||"").trim().toUpperCase()===code);
        const existingRow=existingIndex>=0?rows[existingIndex]:null;
        const usable=v=>v!=null&&!["","--:--","00:00"].includes(String(v).trim());
        if(existingRow&&usable(existingRow.INTime))continue;
        punches.sort((a,b)=>a.stamp.localeCompare(b.stamp));
        const first=punches[0];
        const recoveredRow={Empcode:code,Name:first.record.Name||existingRow?.Name||"",INTime:first.time,OUTTime:"--:--",WorkTime:"00:00",OverTime:"00:00",Status:"P",Remark:"IN recovered from raw device punch; awaiting OUT punch.",RawPunchRecord:first.record};
        if(existingIndex>=0)rows.splice(existingIndex,1);
        rows.push(recoveredRow);
        recoveredFromRawPunches++;
      }
      const hasUsablePunch=p=>[p?.INTime,p?.OUTTime].some(v=>v!=null&&!["","--:--","00:00"].includes(String(v).trim()));
      const dailyCodes=new Set(rows.filter(hasUsablePunch).map(x=>String(x.Empcode||"").trim().toUpperCase()).filter(Boolean));
      const missingCodes=[...new Set(rawRows.map(x=>String(x.Empcode||"").trim()).filter(Boolean))]
        .filter(code=>!EXCLUDED.has(code.toUpperCase())&&!dailyCodes.has(code.toUpperCase()));
      const recovered=await Promise.all(missingCodes.slice(0,100).map(async code=>{
        const oneUrl=new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
        oneUrl.searchParams.set("Empcode",code);
        oneUrl.searchParams.set("FromDate",dateForProvider(date));
        oneUrl.searchParams.set("ToDate",dateForProvider(date));
        const one=await requestJson(oneUrl.toString(),{headers:{Authorization:"Basic "+basic,"Content-Type":"application/json",Accept:"application/json"}});
        const oneRows=Array.isArray(one?.InOutPunchData)?one.InOutPunchData:[];
        return oneRows.filter(x=>String(x.Empcode||"").trim().toUpperCase()===code.toUpperCase());
      }));
      for(const recoveredRows of recovered) {
        for(const recoveredRow of recoveredRows) {
          const code=String(recoveredRow.Empcode||"").trim().toUpperCase();
          if(!dailyCodes.has(code)) { rows.push(recoveredRow); dailyCodes.add(code); recoveredFromRawPunches++; }
        }
      }
    } catch(error) {
      rawPunchFallbackWarning=error?.message||"Raw punch fallback was unavailable.";
      console.error("E-Timeoffice raw punch fallback failed:",rawPunchFallbackWarning);
    }
    // Re-apply the raw machine punch aggregate AFTER individual daily-summary
    // lookups. Those lookups can otherwise overwrite the latest raw OUT time.
    const latestRawByCode=new Map();
    for(const punch of rawRows){
      const code=String(punch.Empcode||"").trim().toUpperCase();
      const stamp=String(punch.PunchDate||"").trim();
      const match=stamp.match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/);
      if(!code||!match||EXCLUDED.has(code))continue;
      if(match[3]+"-"+match[2]+"-"+match[1]!==date)continue;
      if(!latestRawByCode.has(code))latestRawByCode.set(code,[]);
      latestRawByCode.get(code).push({stamp,time:match[4]+":"+match[5]});
    }
    for(const [code,punches] of latestRawByCode){
      punches.sort((a,b)=>a.stamp.localeCompare(b.stamp));
      const index=rows.findIndex(x=>String(x.Empcode||"").trim().toUpperCase()===code);
      const existingRow=index>=0?rows[index]:{};
      rows[index>=0?index:rows.length]={
        ...existingRow,Empcode:code,INTime:punches[0].time,
        OUTTime:punches.length>1? punches[punches.length-1].time:(existingRow.OUTTime||"--:--"),
        Status:"P"
      };
    }

    // Derive punch duration from first IN to latest OUT. Do not trust an
    // inconsistent E-Timeoffice WorkTime value when it conflicts with punches.
    const clockMinutes=value=>{const m=String(value||"").match(/^([0-9]{1,2}):([0-9]{2})/);if(!m)return null;const h=Number(m[1]),n=Number(m[2]);return h<=23&&n<=59?h*60+n:null;};
    const formatClock=mins=>String(Math.floor(mins/60)).padStart(2,"0")+":"+String(mins%60).padStart(2,"0");
    for(const row of rows){
      const start=clockMinutes(row.INTime),end=clockMinutes(row.OUTTime);
      if(start===null||end===null||String(row.OUTTime||"").trim()==="--:--")continue;
      const elapsed=end>start?end-start:end+1440-start;
      if(elapsed<=0||elapsed>1440)continue;
      row.WorkTime=formatClock(elapsed);
      row.OverTime=formatClock(Math.max(0,elapsed-570));
      row.Remark=(row.Remark?String(row.Remark)+" | ":"")+"Duration calculated from first IN to latest OUT punch.";
    }

    const [employees,assignments,existing]=await Promise.all([
      requestJson(SUPABASE_URL+"/rest/v1/regular_employees?select=id,employee_code,employee_name,is_active&is_active=eq.true",{headers:access.headers}),
      requestJson(SUPABASE_URL+"/rest/v1/regular_employee_project_assignments?select=employee_id,project_id,effective_from,effective_to,is_active&is_active=eq.true&and=(or(effective_from.is.null,effective_from.lte."+date+"),or(effective_to.is.null,effective_to.gte."+date+"))",{headers:access.headers}),
      requestJson(SUPABASE_URL+"/rest/v1/etimeoffice_attendance_imports?select=id,employee_code,import_status&attendance_date=eq."+date,{headers:access.headers})
    ]);
    const byCode=new Map(); for(const e of employees){const k=String(e.employee_code||"").trim().toUpperCase();if(!byCode.has(k))byCode.set(k,[]);byCode.get(k).push(e);}

    // Final completeness check: the provider's ALL endpoint can omit individual
    // employees even though their machine punches exist. Query each still-missing
    // assigned employee by code and stage only rows with a real IN or OUT punch.
    let checkedIndividualCodes=0, recoveredByIndividualLookup=0, individualLookupFailures=0;
    const hasUsablePunch=p=>[p?.INTime,p?.OUTTime].some(v=>v!=null&&!["","--:--","00:00"].includes(String(v).trim()));
    const currentCodes=new Set(rows.filter(hasUsablePunch).map(x=>String(x.Empcode||"").trim().toUpperCase()).filter(Boolean));
    const eligibleMissing=[...byCode.entries()]
      .filter(([code,match])=>code&&!EXCLUDED.has(code)&&match.length===1&&!currentCodes.has(code))
      .filter(([code,match])=>(assignments||[]).some(a=>a.employee_id===match[0].id))
      .slice(0,150);
    const individualHeaders={Authorization:"Basic "+basic,"Content-Type":"application/json",Accept:"application/json"};
    for(let offset=0;offset<eligibleMissing.length;offset+=10){
      const batch=eligibleMissing.slice(offset,offset+10);
      const results=await Promise.all(batch.map(async ([code])=>{
        try{
          const oneUrl=new URL("https://api.etimeoffice.com/api/DownloadInOutPunchData");
          oneUrl.searchParams.set("Empcode",code);
          oneUrl.searchParams.set("FromDate",dateForProvider(date));
          oneUrl.searchParams.set("ToDate",dateForProvider(date));
          const one=await requestJson(oneUrl.toString(),{headers:individualHeaders});
          const oneRows=Array.isArray(one?.InOutPunchData)?one.InOutPunchData:[];
          return {code,rows:oneRows.filter(p=>String(p.Empcode||"").trim().toUpperCase()===code&&
            [p.INTime,p.OUTTime].some(v=>v!=null&&!["","--:--","00:00"].includes(String(v).trim())))};
        }catch(error){return {code,rows:[],error:error?.message||"lookup failed"};}
      }));
      checkedIndividualCodes+=results.length;
      for(const result of results){
        if(result.error)individualLookupFailures++;
        for(const recovered of result.rows){
          const code=String(recovered.Empcode||"").trim().toUpperCase();
          const existingIndex=rows.findIndex(p=>String(p.Empcode||"").trim().toUpperCase()===code);
          if(existingIndex>=0)rows.splice(existingIndex,1);
          rows.push(recovered);currentCodes.add(code);recoveredByIndividualLookup++;
        }
      }
    }
    // Recalculate after individual employee lookups as well, so a
    // recovered daily-summary row cannot reintroduce a bad provider WorkTime.
    for(const row of rows){
      const start=clockMinutes(row.INTime),end=clockMinutes(row.OUTTime);
      if(start===null||end===null||String(row.OUTTime||"").trim()==="--:--")continue;
      const elapsed=end>start?end-start:end+1440-start;
      if(elapsed<=0||elapsed>1440)continue;
      row.WorkTime=formatClock(elapsed);
      row.OverTime=formatClock(Math.max(0,elapsed-570));
    }
    const byEmployee=new Map();for(const a of assignments){if(!byEmployee.has(a.employee_id))byEmployee.set(a.employee_id,[]);byEmployee.get(a.employee_id).push(a);}
    const existingByCode=new Map((existing||[]).map(x=>[String(x.employee_code).trim().toUpperCase(),x]));
    let inserted=0, refreshed=0, protectedRows=0, excludedAdministrators=0, unmatchedEmployees=0, missingProject=0, assignmentConflicts=0;
    for(const punch of rows){
      const code=String(punch.Empcode||"").trim();if(!code)continue;
      if(EXCLUDED.has(code.toUpperCase())){excludedAdministrators++;continue;}
      const matches=byCode.get(code.toUpperCase())||[], employee=matches.length===1?matches[0]:null;
      const empAssignments=employee?(byEmployee.get(employee.id)||[]):[], assignment=empAssignments.length===1?empAssignments[0]:null;
      let status="pending_review";
      if(matches.length!==1){status="unmatched_employee";unmatchedEmployees++;}
      else if(empAssignments.length===0){status="missing_project";missingProject++;}
      else if(empAssignments.length>1){status="duplicate_conflict";assignmentConflicts++;}
      const payload={attendance_date:date,employee_code:code,employee_name:safe(punch.Name),employee_id:employee?.id||null,project_id:assignment?.project_id||null,in_time:safe(punch.INTime),out_time:safe(punch.OUTTime),work_time:safe(punch.WorkTime),overtime:safe(punch.OverTime),provider_status:safe(punch.Status),provider_remark:safe(punch.Remark),raw_payload:punch,import_status:status,import_source:"etimeoffice"};
      const prior=existingByCode.get(code.toUpperCase());
      if(prior && prior.import_status==="ignored"){protectedRows++;continue;}
      if(prior){
        // A reviewed record for today's date may already have been auto-created
        // before the employee's final machine punch. Refresh its device times
        // while preserving reviewed status and review metadata. Never reopen it.
        const allowedStatuses=date===today
          ? "(pending_review,unmatched_employee,missing_project,duplicate_conflict,reviewed)"
          : "(pending_review,unmatched_employee,missing_project,duplicate_conflict)";
        const patchPayload=prior.import_status==="reviewed"
          ? {...payload,import_status:"reviewed"}
          : payload;
        const update=await requestJson(SUPABASE_URL+"/rest/v1/etimeoffice_attendance_imports?id=eq."+encodeURIComponent(prior.id)+"&import_status=in."+allowedStatuses,{method:"PATCH",headers:{...access.headers,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify(patchPayload)});
        refreshed++;
        if(prior.import_status==="reviewed"&&date===today&&employee?.id&&assignment?.project_id){
          const start=clockMinutes(punch.INTime),end=clockMinutes(punch.OUTTime);
          if(start!==null&&end!==null&&String(punch.OUTTime||"").trim()!=="--:--"){
            const elapsed=end>start?end-start:end+1440-start;
            const hours=Math.round(Math.max(0,elapsed-570)/60*100)/100;
            const attendanceType=elapsed>285?"full_day":"half_day";
            await requestJson(SUPABASE_URL+"/rest/v1/regular_employee_attendance?employee_id=eq."+employee.id+"&project_id=eq."+assignment.project_id+"&attendance_date=eq."+date,{method:"PATCH",headers:{...access.headers,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify({attendance_type:attendanceType,overtime_hours:hours,remarks:"E-Timeoffice refreshed: IN "+punch.INTime+", OUT "+punch.OUTTime+", punch duration "+formatClock(elapsed)+". Full day after 04:45; OT only after 09:30."})});
          }
        }
      } else {
        await requestJson(SUPABASE_URL+"/rest/v1/etimeoffice_attendance_imports",{method:"POST",headers:{...access.headers,"Content-Type":"application/json",Prefer:"return=minimal"},body:JSON.stringify(payload)});
        inserted++;
      }
    }
    return res.status(200).json({ok:true,date,providerRecords:rows.length,rawPunchRecords,recoveredFromRawPunches,rawPunchFallbackWarning,checkedIndividualCodes,recoveredByIndividualLookup,individualLookupFailures,excludedAdministrators,newlyStaged:inserted,refreshedPending:refreshed,protectedReviewedOrIgnored:protectedRows,unmatchedEmployees,missingProject,assignmentConflicts,attendanceWritten:false,payrollChanged:false});
  } catch(error) {
    console.error("E-Timeoffice manual sync failed:",error?.message||"unknown error");
    return res.status(500).json({error:error?.message||"Device sync failed. Check server logs."});
  }
}
