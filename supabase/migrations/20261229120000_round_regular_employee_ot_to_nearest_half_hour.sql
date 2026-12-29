-- Round labour OT to the nearest 30-minute increment.
-- 00-19 minutes round down; 20-29 minutes round forward.
-- The database trigger applies this consistently to manual, bulk and device-import attendance.

create or replace function public.round_regular_employee_overtime(p_hours numeric)
returns numeric
language plpgsql
immutable
set search_path = public
as $function$
declare
  v_minutes integer;
  v_rounded_minutes integer;
begin
  v_minutes := greatest(0, round(coalesce(p_hours, 0) * 60)::integer);
  v_rounded_minutes := (v_minutes / 30) * 30;

  if mod(v_minutes, 30) >= 20 then
    v_rounded_minutes := v_rounded_minutes + 30;
  end if;

  return v_rounded_minutes::numeric / 60;
end;
$function$;

create or replace function public.normalize_regular_employee_attendance_overtime()
returns trigger
language plpgsql
set search_path = public
as $function$
begin
  new.overtime_hours := public.round_regular_employee_overtime(new.overtime_hours);
  return new;
end;
$function$;

drop trigger if exists trg_normalize_regular_employee_attendance_overtime
  on public.regular_employee_attendance;

create trigger trg_normalize_regular_employee_attendance_overtime
before insert or update of overtime_hours
on public.regular_employee_attendance
for each row
execute function public.normalize_regular_employee_attendance_overtime();

-- Normalize existing attendance only where the payroll period is not finalized.
-- Submitted/approved/paid muster snapshots remain untouched.
update public.regular_employee_attendance a
set overtime_hours = public.round_regular_employee_overtime(a.overtime_hours)
from public.regular_employees e
where e.id = a.employee_id
  and a.overtime_hours is distinct from public.round_regular_employee_overtime(a.overtime_hours)
  and not exists (
    select 1
    from public.regular_employee_musters m
    where m.project_id = a.project_id
      and m.muster_category = coalesce(e.muster_category, 'labour')
      and a.attendance_date between m.period_from and m.period_to
      and m.status not in ('draft', 'rejected')
  );

comment on function public.round_regular_employee_overtime(numeric)
is 'Rounds OT to 30-minute increments: 0-19 minutes down, 20-29 minutes up.';