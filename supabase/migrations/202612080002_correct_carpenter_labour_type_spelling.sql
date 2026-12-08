update public.regular_employees
set nature_of_work='Carpenter', updated_at=now()
where lower(trim(coalesce(nature_of_work,'')))='carpender';

create or replace function public.update_regular_employee_labour_type(
 p_employee_id uuid,
 p_labour_type text
) returns void
language plpgsql
security definer
set search_path to 'public','auth'
as $function$
declare v_labour_type text;
begin
 if auth.uid() is null then raise exception 'Authentication required'; end if;
 if not (public.is_system_admin() or public.is_regular_employee_hr()) then
  raise exception 'Only HR or a system administrator can change an employee labour type';
 end if;
 v_labour_type:=nullif(btrim(p_labour_type),'');
 if v_labour_type not in ('Barbender','Carpenter','Mason','Helper') then
  raise exception 'Select a valid labour type';
 end if;
 update public.regular_employees
 set nature_of_work=v_labour_type,updated_at=now()
 where id=p_employee_id;
 if not found then raise exception 'Employee was not found'; end if;
end
$function$;
revoke all on function public.update_regular_employee_labour_type(uuid,text) from public,anon;
grant execute on function public.update_regular_employee_labour_type(uuid,text) to authenticated,service_role;