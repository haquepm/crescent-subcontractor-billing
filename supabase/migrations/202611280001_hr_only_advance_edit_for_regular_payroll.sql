create table if not exists public.regular_employee_muster_advance_edits (
 id uuid primary key default gen_random_uuid(),
 muster_line_id uuid not null references public.regular_employee_muster_lines(id) on delete cascade,
 old_advance_deduction numeric(14,2) not null,
 new_advance_deduction numeric(14,2) not null,
 reason text not null,
 edited_by uuid not null references auth.users(id),
 edited_at timestamptz not null default now()
);
alter table public.regular_employee_muster_advance_edits enable row level security;
revoke all on public.regular_employee_muster_advance_edits from anon, authenticated;
grant all on public.regular_employee_muster_advance_edits to service_role;
create or replace function public.hr_update_regular_employee_muster_advance(p_muster_line_id uuid,p_advance_deduction numeric,p_reason text)
returns void language plpgsql security definer set search_path=public,auth as $function$
declare v_line public.regular_employee_muster_lines%rowtype; v_muster public.regular_employee_musters%rowtype; v_reason text;
begin
 if auth.uid() is null or not (public.is_regular_employee_hr() or public.is_system_admin()) then raise exception 'Only HR or a system administrator can edit payroll advances'; end if;
 if p_advance_deduction is null or p_advance_deduction<0 then raise exception 'Advance deduction must be zero or a positive amount'; end if;
 v_reason:=nullif(btrim(p_reason),''); if v_reason is null then raise exception 'A reason is required for changing the advance deduction'; end if;
 select * into v_line from public.regular_employee_muster_lines where id=p_muster_line_id for update;
 if not found then raise exception 'Payroll employee row was not found'; end if;
 select * into v_muster from public.regular_employee_musters where id=v_line.muster_id for update;
 if not found then raise exception 'Payroll register was not found'; end if;
 if v_muster.status='paid' or v_muster.paid_at is not null or exists(select 1 from public.regular_employee_muster_payments p where p.muster_id=v_muster.id) then raise exception 'Advance cannot be edited after payment has been recorded'; end if;
 if p_advance_deduction>coalesce(v_line.gross_amount,0) then raise exception 'Advance deduction cannot exceed this employee gross payable amount'; end if;
 update public.regular_employee_muster_lines set advance_deduction=round(p_advance_deduction,2),net_amount=round(coalesce(gross_amount,0)-p_advance_deduction,2) where id=p_muster_line_id;
 insert into public.regular_employee_muster_advance_edits(muster_line_id,old_advance_deduction,new_advance_deduction,reason,edited_by)
 values(p_muster_line_id,coalesce(v_line.advance_deduction,0),round(p_advance_deduction,2),v_reason,auth.uid());
 update public.regular_employee_musters m set
 total_advance_deduction=coalesce((select sum(l.advance_deduction) from public.regular_employee_muster_lines l where l.muster_id=v_muster.id),0),
 total_net=coalesce((select sum(l.net_amount) from public.regular_employee_muster_lines l where l.muster_id=v_muster.id),0),
 updated_at=now() where m.id=v_muster.id;
end; $function$;
revoke all on function public.hr_update_regular_employee_muster_advance(uuid,numeric,text) from public,anon;
grant execute on function public.hr_update_regular_employee_muster_advance(uuid,numeric,text) to authenticated,service_role;