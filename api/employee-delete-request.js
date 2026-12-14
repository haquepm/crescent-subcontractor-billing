// Employee deletion request workflow. Approval archives (deactivates) the employee;
// historical attendance, wage and muster records are retained.
const URL_BASE = "https://iqltunrvlosxdxucibef.supabase.co";
const PUBLIC_KEY = "sb_publishable_F6gwvkXDVWv7baPVOcOMmQ_iuB1iNwT";
async function call(url, options={}) {
  const r=await fetch(url,options),t=await r.text();let d=null;try{d=t?JSON.parse(t):null}catch{}
  if(!r.ok)throw new Error(d?.message||d?.error||"Database request failed ("+r.status+").");
  return d;
}
async function auth(req) {
  const bearer=req.headers.authorization||"";
  if(!bearer.startsWith("Bearer "))return null;
  const user=await call(URL_BASE+"/auth/v1/user",{headers:{apikey:PUBLIC_KEY,Authorization:bearer}});
  if(!user?.id)return null;
  const key=process.env.SUPABASE_SECRET_KEY;if(!key)throw new Error("Server database key is not configured.");
  const headers={apikey:key,Authorization:"Bearer "+key,"Content-Type":"application/json",Prefer:"return=representation"};
  const [profile,roles]=await Promise.all([
    call(URL_BASE+"/rest/v1/user_profiles?select=is_admin,is_active&user_id=eq."+user.id,{headers}),
    call(URL_BASE+"/rest/v1/project_assignments?select=role,is_active&user_id=eq."+user.id+"&is_active=eq.true",{headers})
  ]);
  const admin=(profile||[]).some(x=>x.is_admin===true&&x.is_active===true);
  const siteEngineer=(roles||[]).some(x=>String(x.role).toLowerCase()==="site_engineer");
  return {user,key,headers,admin,siteEngineer};
}
export default async function handler(req,res){
  res.setHeader("Cache-Control","no-store, max-age=0");
  res.setHeader("Vary","Authorization");
  if(!["GET","POST","PATCH"].includes(req.method)){res.setHeader("Allow","GET, POST, PATCH");return res.status(405).json({error:"Method not allowed."});}
  try{
    const a=await auth(req);if(!a)return res.status(401).json({error:"Sign in required."});
    const base=URL_BASE+"/rest/v1/regular_employee_delete_requests";
    if(req.method==="GET"){
      if(!a.admin)return res.status(403).json({error:"System Admin approval access required."});
      const rows=await call(base+"?select=*,regular_employees(employee_code,employee_name)&order=requested_at.desc&limit=200",{headers:a.headers});
      return res.status(200).json({requests:rows||[]});
    }
    if(req.method==="POST"){
      if(!a.siteEngineer&&!a.admin)return res.status(403).json({error:"Site Engineer access required to request employee deletion."});
      const employeeId=String(req.body?.employee_id||"");
      const reason=String(req.body?.reason||"").trim().slice(0,1000)||null;
      if(!/^[0-9a-f-]{36}$/i.test(employeeId))return res.status(400).json({error:"Choose a valid employee."});
      const pending=await call(base+"?select=id&employee_id=eq."+employeeId+"&status=eq.pending&limit=1",{headers:a.headers});
      if((pending||[]).length)return res.status(409).json({error:"A deletion request is already pending for this employee."});
      const created=await call(base,{method:"POST",headers:a.headers,body:JSON.stringify({employee_id:employeeId,requested_by:a.user.id,reason,status:"pending"})});
      return res.status(201).json({request:created?.[0]||null});
    }
    if(!a.admin)return res.status(403).json({error:"Only a System Admin can approve or reject deletion requests."});
    const id=String(req.body?.id||""),decision=String(req.body?.decision||""),note=String(req.body?.note||"").trim().slice(0,1000)||null;
    if(!/^[0-9a-f-]{36}$/i.test(id)||!["approved","rejected"].includes(decision))return res.status(400).json({error:"Invalid approval decision."});
    const found=await call(base+"?select=id,employee_id,status& id=eq."+id,{headers:a.headers});
    const request=found?.[0];if(!request)return res.status(404).json({error:"Deletion request not found."});
    if(request.status!=="pending")return res.status(409).json({error:"This request has already been processed."});
    if(decision==="approved"){
      await call(URL_BASE+"/rest/v1/regular_employees?id=eq."+request.employee_id,{method:"PATCH",headers:a.headers,body:JSON.stringify({is_active:false})});
    }
    const updated=await call(base+"?id=eq."+id,{method:"PATCH",headers:a.headers,body:JSON.stringify({status:decision,reviewed_by:a.user.id,reviewed_at:new Date().toISOString(),review_note:note})});
    return res.status(200).json({request:updated?.[0]||null,archived:decision==="approved"});
  }catch(e){console.error("Employee delete approval error:",e?.message||e);return res.status(500).json({error:e.message||"Unable to process request."});}
}