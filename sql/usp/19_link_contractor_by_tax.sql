-- 19. Привязка аккаунта мобилки к организации по налоговому номеру (БИН / ИИН / VÖEN).
--
-- Раньше подрядчик вводил вручную UUID контрагента. Теперь основной путь — налоговый
-- номер из erp.contractors.bin_iin. Безопасность прежняя: привязка создаётся в статусе
-- PENDING (05_mobile_approval.sql), и ничего не открывается, пока администратор её не
-- подтвердит. Если номер не найден или найден у нескольких организаций — приложение
-- просит ID контрагента и работает старый mobile.link_contractor(uuid, text).
--
-- Только добавляет функцию; существующие функции, таблицы и данные не меняются.
-- Повторный запуск безопасен.

begin;

create or replace function mobile.link_contractor_by_tax(p_tax text)
returns table (contractor_id uuid, company_name text)
language plpgsql security definer set search_path = mobile, erp, pg_temp
as $$
declare
  v_tax  text := regexp_replace(coalesce(p_tax, ''), '\s', '', 'g');
  v_ids  uuid[];
  v_contractor erp.contractors%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Не авторизован' using errcode = '28000';
  end if;
  -- Короткий номер не ищем: слишком легко попасть в чужую организацию.
  if length(v_tax) < 9 then
    raise exception 'mobile_contractor_not_found' using errcode = 'P0002';
  end if;

  select array_agg(c.id) into v_ids
    from erp.contractors c
   where regexp_replace(coalesce(c.bin_iin, ''), '\s', '', 'g') = v_tax
     and coalesce(c.is_active, true);

  if v_ids is null then
    raise exception 'mobile_contractor_not_found' using errcode = 'P0002';
  end if;
  if cardinality(v_ids) > 1 then
    raise exception 'mobile_contractor_ambiguous' using errcode = 'P0001';
  end if;

  select * into v_contractor from erp.contractors c where c.id = v_ids[1];

  -- Как в link_contractor: единственное уникальное ограничение — первичный ключ;
  -- статус по умолчанию PENDING — доступ после подтверждения администратором.
  insert into mobile.contractor_users (contractor_id, profile_id)
  values (v_contractor.id, auth.uid())
  on conflict do nothing;

  return query select v_contractor.id, v_contractor.company_name;
end;
$$;

revoke all on function mobile.link_contractor_by_tax(text) from public, anon;
grant execute on function mobile.link_contractor_by_tax(text) to authenticated;

notify pgrst, 'reload schema';
commit;

-- Проверка после запуска (должна вернуть одну строку):
-- select proname from pg_proc where proname = 'link_contractor_by_tax';
