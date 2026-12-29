-- Apply 30-minute completed-block OT crediting to regular labour device punches.
-- Less than 30 minutes is ignored; each complete 30-minute block earns 0.5 hours.
do $$
declare
  v_def text;
begin
  v_def := pg_get_functiondef('public.approve_etimeoffice_attendance(uuid,text,uuid,text,uuid)'::regprocedure);
  v_def := replace(
    v_def,
    'v_overtime := round(greatest(v_work_minutes-570,0)/60,2);',
    'v_overtime := case when lower(coalesce((select e.muster_category from public.regular_employees e where e.id=v_import.employee_id), ''labour'')) = ''labour'' then floor(greatest(v_work_minutes-570,0)/30)*0.5 else round(greatest(v_work_minutes-570,0)/60,2) end;'
  );
  if position('floor(greatest(v_work_minutes-570,0)/30)*0.5' in v_def)=0 then
    raise exception 'Expected existing OT calculation was not found; review migration before applying.';
  end if;
  execute v_def;
end $$;
