-- Use E-Timeoffice WorkTime (net worked duration), not clock elapsed time, for OT.
create or replace function public.approve_etimeoffice_attendance(
  p_import_id uuid,
  p_attendance_type text,
  p_activity_code_id uuid,
  p_review_note text default null,
  p_reviewed_by uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_import public.etimeoffice_attendance_imports%rowtype;
  v_employee public.regular_employees%rowtype;
  v_attendance_id uuid;
  v_category text;
  v_in timestamp;
  v_out timestamp;
  v_minutes numeric;
  v_work_minutes numeric := 0;
  v_overtime numeric;
  v_type text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'This operation is restricted to the attendance sync service';
  end if;
  if p_reviewed_by is null then raise exception 'Attendance audit identity is required'; end if;
  select * into v_import from public.etimeoffice_attendance_imports where id=p_import_id for update;
  if not found then raise exception 'E-Timeoffice import record not found'; end if;
  if v_import.import_status <> 'pending_review' then raise exception 'Only pending, matched records can be automatically created'; end if;
  if v_import.employee_id is null or v_import.project_id is null then raise exception 'Employee or project assignment is missing'; end if;
  if v_import.in_time is null or v_import.out_time is null or v_import.in_time in ('--:--','') or v_import.out_time in ('--:--','') then
    raise exception 'Both valid IN/OUT punches are required';
  end if;
  v_in := (v_import.attendance_date::text || ' ' || v_import.in_time)::timestamp;
  v_out := (v_import.attendance_date::text || ' ' || v_import.out_time)::timestamp;
  if v_out <= v_in then raise exception 'OUT time must be later than IN time'; end if;
  v_minutes := extract(epoch from (v_out-v_in))/60;
  if v_minutes < 240 then raise exception 'Work duration is below 4 hours; attendance requires HR exception review'; end if;
  v_type := case when v_minutes >= 570 then 'full_day' else 'half_day' end;
  if coalesce(v_import.work_time,'') ~ '^\s*[0-9]{1,3}:[0-5][0-9]' then
    v_work_minutes := split_part(btrim(v_import.work_time),':',1)::numeric*60
                     + split_part(btrim(v_import.work_time),':',2)::numeric;
  end if;
  -- OT only after 9h30 of actual E-Timeoffice WorkTime.
  v_overtime := round(greatest(v_work_minutes - 570,0)/60,2);
  select * into v_employee from public.regular_employees where id=v_import.employee_id and is_active=true;
  if not found then raise exception 'Employee is not active'; end if;
  v_category := coalesce(v_employee.muster_category,'labour');
  if not exists (
    select 1 from public.regular_employee_project_assignments a
    where a.employee_id=v_import.employee_id and a.project_id=v_import.project_id and a.is_active
      and (a.effective_from is null or a.effective_from<=v_import.attendance_date)
      and (a.effective_to is null or a.effective_to>=v_import.attendance_date)
  ) then raise exception 'Employee is not assigned to this project on the attendance date'; end if;
  if p_activity_code_id is not null and not exists (
    select 1 from public.regular_activity_codes c where c.id=p_activity_code_id and c.project_id=v_import.project_id and c.is_active
  ) then raise exception 'Selected activity code is not active for this project'; end if;
  if exists (select 1 from public.regular_employee_attendance a where a.employee_id=v_import.employee_id and a.attendance_date=v_import.attendance_date) then
    raise exception 'Attendance already exists for this employee and date';
  end if;
  if exists (select 1 from public.regular_employee_musters m where m.project_id=v_import.project_id and m.muster_category=v_category and v_import.attendance_date between m.period_from and m.period_to and m.status not in ('draft','rejected')) then
    raise exception 'Attendance belongs to a submitted or approved payroll period and cannot be changed';
  end if;
  insert into public.regular_employee_attendance
    (employee_id,project_id,attendance_date,attendance_type,overtime_hours,sunday_extra,other_amount,remarks,created_by,activity_code_id)
  values
    (v_import.employee_id,v_import.project_id,v_import.attendance_date,v_type,v_overtime,0,0,
     'E-Timeoffice automatic sync: IN '||v_import.in_time||', OUT '||v_import.out_time||', Work time '||coalesce(v_import.work_time,'—')||'. OT only after 09:30 actual WorkTime.',
     p_reviewed_by,p_activity_code_id)
  returning id into v_attendance_id;
  update public.etimeoffice_attendance_imports set import_status='reviewed',reviewed_by=p_reviewed_by,reviewed_at=now(),
    review_note=coalesce(nullif(btrim(p_review_note),''),'Automatically created attendance ('||v_attendance_id::text||').')
    where id=p_import_id;
  return jsonb_build_object('ok',true,'attendance_id',v_attendance_id,'attendance_type',v_type,'overtime_hours',v_overtime,'work_minutes',v_work_minutes,'activity_code_id',p_activity_code_id,'import_id',p_import_id);
end;
$function$;
revoke all on function public.approve_etimeoffice_attendance(uuid,text,uuid,text,uuid) from public, anon, authenticated;
grant execute on function public.approve_etimeoffice_attendance(uuid,text,uuid,text,uuid) to service_role;
