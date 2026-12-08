-- 20. Дата выполнения в отчёте мобилки + все работы, заблокированные ДС на согласовании.
--
-- 1) mobile.reports.work_date (date, необязательная) — дата выполнения, выбранная на телефоне
--    в местном времени. Мост в УСП пишет её в est_operational_facts.execution_date; без неё —
--    как раньше, дата created_at по UTC (старые версии приложения продолжают работать).
--    Дата не может быть позже завтрашнего дня (UTC) и раньше 60 дней до сохранения отчёта.
-- 2) mobile.v_contract_addenda.blocked_assignment_ids — назначения, которые ДС затрагивает
--    объёмом, ресурсами или расценкой (то же правило, что erp.usp_contract_addendum_blocked_work):
--    приложение заранее предупреждает, а не узнаёт об отказе после отправки.
--
-- Меняются только объекты схемы mobile. Функции и таблицы erp (УСП) не меняются.
-- Тело моста правится точечной заменой текста живого определения (как миграции УСП);
-- если текст не совпал — ничего не применяется. Повторный запуск безопасен.

begin;
set local lock_timeout = '3s';

alter table mobile.reports add column if not exists work_date date;

do $bridge$
declare
  def text;
  pairs text[][] := array[
    -- дата выполнения
    array[$$(new.created_at at time zone 'UTC')::date,new.created_at,$$,
          $$coalesce(new.work_date,(new.created_at at time zone 'UTC')::date),new.created_at,$$],
    -- смена даты — тоже изменение содержания отчёта
    array[$$(new.assignment_id,new.reported_quantity,new.reported_by,new.comment,new.photo_uri,new.resource_usage)$$,
          $$(new.assignment_id,new.reported_quantity,new.reported_by,new.comment,new.photo_uri,new.resource_usage,new.work_date)$$],
    array[$$(old.assignment_id,old.reported_quantity,old.reported_by,old.comment,old.photo_uri,old.resource_usage)$$,
          $$(old.assignment_id,old.reported_quantity,old.reported_by,old.comment,old.photo_uri,old.resource_usage,old.work_date)$$],
    -- повторная отправка обновляет и дату
    array[$$resource_usage=new.resource_usage,mobile_comment=new.comment,$$,
          $$resource_usage=new.resource_usage,mobile_comment=new.comment,execution_date=coalesce(new.work_date,execution_date),$$],
    -- проверка даты
    -- (якорь однострочный: тело живой функции хранится с CRLF)
    array[$$if tg_op = 'UPDATE' then$$,
          $$if new.work_date is not null and (new.work_date > (now() at time zone 'UTC')::date + 1
     or new.work_date < (coalesce(new.created_at, now()) at time zone 'UTC')::date - 60) then
    raise exception 'Недопустимая дата выполнения' using errcode='22023';
  end if;
  if tg_op = 'UPDATE' then$$]
  ];
  i int;
begin
  def := pg_get_functiondef('mobile.bridge_report_to_operfact()'::regprocedure);
  if position('new.work_date' in def) > 0 then
    raise notice 'bridge already patched';
    return;
  end if;
  for i in 1 .. array_length(pairs, 1) loop
    if array_length(string_to_array(def, pairs[i][1]), 1) <> 2 then
      raise exception 'bridge: fragment % not found exactly once; nothing applied', i;
    end if;
    def := replace(def, pairs[i][1], pairs[i][2]);
  end loop;
  execute def;
end;
$bridge$;

do $view$
declare
  def text;
  marker text := E'\n   FROM erp.contract_addenda ad';
  extra text := $$,
    COALESCE(( SELECT jsonb_agg(DISTINCT x.assignment_id)
           FROM ( SELECT l2.assignment_id FROM erp.contract_addendum_lines l2 WHERE l2.addendum_id = ad.id
                 UNION SELECT r2.assignment_id FROM erp.contract_addendum_resources r2 WHERE r2.addendum_id = ad.id
                 UNION SELECT p2.assignment_id FROM erp.contract_addendum_prices p2 WHERE p2.addendum_id = ad.id) x
          WHERE x.assignment_id IS NOT NULL), '[]'::jsonb) AS blocked_assignment_ids$$;
begin
  def := pg_get_viewdef('mobile.v_contract_addenda'::regclass, true);
  if position('blocked_assignment_ids' in def) > 0 then
    raise notice 'view already patched';
    return;
  end if;
  if array_length(string_to_array(def, marker), 1) <> 2 then
    raise exception 'view: FROM marker not found exactly once; nothing applied';
  end if;
  execute 'create or replace view mobile.v_contract_addenda as ' || replace(def, marker, extra || marker);
end;
$view$;

grant select on mobile.v_contract_addenda to authenticated;
notify pgrst, 'reload schema';
commit;
