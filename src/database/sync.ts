import { synchronize } from '@nozbe/watermelondb/sync';
import { Q } from '@nozbe/watermelondb';
import { database } from './index';
import WorkAssignment from './models/WorkAssignment';
import { removeRetiredWriteOffs, RETIRED_WRITE_OFF_IDS } from '@/lib/legacyWriteOffCleanup';
import { supabase } from '@/lib/supabase';
import { isDemoId, referencesDemoData } from '@/lib/demoData';
import { actualValue, isEligibleAssignment, readAllView, unavailableAssignments } from './assignmentPolicy';
import { canAcknowledge, deliveryFingerprint, onlySyncMetadata, DeliveryError, type DeliveryReceipt, type DeliveryIssue } from '@/lib/sync-delivery';
import { localReportPhoto, reportPhotoBytes } from '@/lib/report-photo';
import { useSyncStore } from '@/store/syncStore';
import { isHeld } from '@/lib/report-refusals';
import { clearDeliveredCache } from './safe-reset';

/**
 * Синхронизация WatermelonDB ↔ Supabase УСП.
 *
 * АРХИТЕКТУРА ПОСЛЕ ПЕРЕХОДА НА УСП
 *
 * Данные делятся надвое, и это деление проходит через весь файл:
 *
 *   1. Справочные — сметы, договоры, работы. Живут в схеме `erp`, ими владеет
 *      УСП. Мобилка их только ЧИТАЕТ, и только через представления схемы
 *      `mobile` (v_objects, v_assignments, v_assignment_resources): на самих
 *      таблицах erp включена RLS команды УСП, прямой select возвращает пусто.
 *      Представления сами сужают выдачу до договоров контрагента вошедшего
 *      пользователя, поэтому фильтровать на клиенте не нужно.
 *
 *   2. Собственные — отчёты, склад, техника, технадзор, закупки. Схема
 *      `mobile`, читаются и пишутся один в один.
 *
 * Одно представление наполняет несколько локальных таблиц: v_assignments
 * несёт в себе и работу, и договор, и контрагента, и строку сметы. Разбор
 * идёт в fanOut ниже — так экраны продолжают работать с привычными
 * таблицами, не зная, что источник стал витриной.
 */

const MOBILE_SCHEMA = 'mobile';

/** Секунда «сейчас» для строк, у которых на сервере нет отметки времени. */
const now = () => Date.now();

// ═══════════════════════════════════════════════════════════════════════════
// 1. ЧТЕНИЕ СПРАВОЧНЫХ ДАННЫХ ИЗ ВИТРИН
// ═══════════════════════════════════════════════════════════════════════════

type FanOut = {
  /** Представление в схеме mobile. */
  view: string;
  /** Витрины из поздних миграций: отсутствие — предупреждение, а не отказ. */
  optional?: boolean;
  /** Локальные таблицы, которые оно наполняет. */
  targets: string[];
  /**
   * Разбирает строку витрины на записи локальных таблиц.
   * Возвращает объект «таблица → массив строк»; дубли снимаются по id.
   */
  split: (row: any) => Record<string, any[]>;
};

const FAN_OUTS: FanOut[] = [
  {
    // Объект стройки и проект, которому он принадлежит. Терминология
    // инвертирована относительно УСП: там project → project_objects, в
    // мобилке объект (ЖК) → проекты (корпуса). Сущности те же.
    view: 'v_objects',
    targets: ['construction_objects', 'projects'],
    split: (r) => ({
      construction_objects: r.project_id
        ? [{ id: r.project_id, name: r.project_name ?? 'Без названия', ext_id: r.project_code ?? null, updated_at: now() }]
        : [],
      projects: [
        {
          id: r.id,
          object_id: r.project_id ?? null,
          name: r.name ?? 'Без названия',
          ext_id: null,
          // Признаки поквартирного учёта в УСП не заводятся — мобилка
          // использует их только для собственной разбивки по этажам.
          is_apartment: false,
          floors_count: 0,
          sections_count: 0,
          updated_at: now(),
        },
      ],
    }),
  },
  {
    view: 'v_assignments',
    targets: ['contractors', 'contracts', 'estimate_works', 'work_assignments'],
    split: (r) => ({
      contractors: r.contractor_id
        ? [{ id: r.contractor_id, company_name: r.contractor_name ?? 'Контрагент', updated_at: now() }]
        : [],
      contracts: r.contract_id
        ? [
            {
              id: r.contract_id,
              // project_id локального договора указывает на локальный
              // projects, то есть на объект (erp.project_objects).
              // Колонка обязательная — пустая строка вместо null, иначе
              // санитайзер Watermelon подставит её молча.
              project_id: r.object_id ?? '',
              contractor_id: r.contractor_id ?? null,
              contract_number: r.contract_number ?? r.contract_name ?? null,
              ext_id: null,
              // Миграция 18: без неё колонок нет — заголовок договора без суммы и сроков.
              amount: numOrNull(r.contract_amount),
              currency: r.contract_currency_symbol ?? r.contract_currency ?? null,
              date_start: r.contract_date_start ? String(r.contract_date_start).slice(0, 10) : null,
              date_end: r.contract_date_end ? String(r.contract_date_end).slice(0, 10) : null,
              updated_at: now(),
            },
          ]
        : [],
      estimate_works: r.est_doc_work_id
        ? [
            {
              id: r.est_doc_work_id,
              version_id: r.estimate_doc_id ?? '',
              name: r.work_name ?? 'Без названия',
              unit: r.work_unit ?? '',
              // План — объём фактической сметы. Не fact_volume: после первого
              // решения ERP там сумма подтверждённого, и план «сжимался» до неё.
              total_quantity: Number(r.estimate_volume ?? 0),
              ext_id: null,
              updated_at: now(),
            },
          ]
        : [],
      work_assignments: [
        {
          id: r.id,
          estimate_work_id: r.est_doc_work_id ?? null,
          is_available: true,
          // Пункт ГПР в договорах УСП не фигурирует: работа договора
          // ссылается на строку сметы, а не на график.
          wbs_item_id: null,
          resource_id: r.est_doc_resource_id ?? null,
          contract_id: r.contract_id ?? '',
          assignment_type: r.assignment_type ?? 'FIXED',
          assigned_quantity: Number(r.assigned_quantity ?? r.total_quantity ?? 0),
          status: r.status ?? 'PLANNED',
          // Миграция 16: без неё колонок нет, остаток считается от плана.
          work_confirmed_volume: numOrNull(r.work_confirmed_volume),
          work_pending_volume: numOrNull(r.work_pending_volume),
          assignment_confirmed_volume: numOrNull(r.assignment_confirmed_volume),
          assignment_pending_volume: numOrNull(r.assignment_pending_volume),
          updated_at: r.created_at ? new Date(r.created_at).getTime() : now(),
        },
      ],
    }),
  },
  {
    view: 'v_assignment_resources',
    targets: ['estimate_resources'],
    split: (r) => ({
      estimate_resources: [
        {
          id: r.id,
          name: r.resource_name ?? 'Ресурс',
          // unit_name — локализованное «Килограмм», unit_code — «KG».
          // Первое читаемее, второе всегда есть.
          unit: r.unit_name ?? r.unit_code ?? '',
          type_id: null,
          norm: actualValue(r.fact_norm, r.norm),
          estimate_quantity: actualValue(r.fact_quantity, r.quantity),
          resource_kind: r.resource_kind ?? null,
          in_actual_estimate: true,
          estimate_work_id: r.work_id ?? null,
          updated_at: now(),
        },
      ],
    }),
  },
  {
    // Доп. соглашения к договорам организации (миграция 17): уведомления и окно «ДС согласовано».
    view: 'v_contract_addenda',
    targets: ['contract_addenda'],
    optional: true,
    split: (r) => ({
      contract_addenda: [
        {
          id: r.id,
          contract_id: r.contract_id,
          contract_number: r.contract_number ?? null,
          project_name: r.project_name ?? null,
          object_name: r.object_name ?? null,
          number: Number(r.number ?? 0),
          status: r.status,
          addendum_date: r.addendum_date ?? null,
          submitted_at: r.submitted_at ?? null,
          decided_at: r.decided_at ?? null,
          decision_comment: r.decision_comment ?? null,
          changes: JSON.stringify(Array.isArray(r.changes) ? r.changes : []),
          blocked_ids: Array.isArray(r.blocked_assignment_ids) ? JSON.stringify(r.blocked_assignment_ids) : null,
          updated_at: now(),
        },
      ],
    }),
  },
  {
    // История отправленных объёмов по работам организации (миграция 16).
    view: 'v_work_reports',
    targets: ['work_reports'],
    optional: true,
    split: (r) => ({
      work_reports: [
        {
          id: r.id,
          mobile_report_id: r.mobile_report_id ?? null,
          assignment_id: r.assignment_id ?? null,
          estimate_work_id: r.doc_work_id ?? null,
          reported_volume: Number(r.reported_volume ?? 0),
          confirmed_volume: numOrNull(r.confirmed_volume),
          unit: r.unit ?? null,
          status: r.status ?? 'pending_approval',
          executor_name: r.executor_name ?? null,
          reported_at: r.reported_at ?? null,
          decided_at: r.decided_at ?? null,
          decided_by_name: r.decided_by_name ?? null,
          rejection_reason: r.rejection_reason ?? null,
          matching_error_details: r.matching_error_details ?? null,
          updated_at: now(),
        },
      ],
    }),
  },
];

function numOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. СОБСТВЕННЫЕ ТАБЛИЦЫ МОБИЛКИ
// ═══════════════════════════════════════════════════════════════════════════

type MobileTable = {
  table: string;
  limit: number;
  /**
   * Таблицы может не быть на сервере, если миграция sql/usp не применена.
   * Отсутствие — предупреждение, а не отказ всей синхронизации.
   */
  optional?: boolean;
};

/** Порядок важен: родители раньше детей, иначе ломаются внешние ключи. */
const MOBILE_TABLES: MobileTable[] = [
  { table: 'reports', limit: 10000 },
  { table: 'material_movements', limit: 50000 },
  { table: 'assets', limit: 20000 },
  { table: 'asset_movements', limit: 20000 },
  { table: 'inspections', limit: 20000 },
  { table: 'prescriptions', limit: 20000 },
  { table: 'deviations', limit: 20000 },
  { table: 'purchase_requests', limit: 10000 },
  { table: 'purchase_request_items', limit: 10000 },
  { table: 'purchase_orders', limit: 10000 },
  { table: 'purchase_order_items', limit: 10000 },
  { table: 'warehouse_receipts', limit: 10000 },
  { table: 'warehouse_receipt_items', limit: 10000 },
  { table: 'documents', limit: 10000 },
  { table: 'bpm_instances', limit: 10000 },
  { table: 'bpm_tasks', limit: 10000 },
  { table: 'document_signatures', limit: 10000 },
];

/**
 * Читаются целиком постранично; удалённое на сервере убирается из кеша.
 * Иначе удалённый в ERP отчёт оставался бы на телефоне и занимал объём
 * работы как «на подтверждении».
 */
const SNAPSHOT_TABLES = new Set(['material_movements', 'reports']);

/**
 * Таблицы, которые мобилка отправляет на сервер. Справочные сюда не входят
 * принципиально: сметы и договоры ведёт УСП, а витрины доступны только на
 * чтение — попытка записи в них завершилась бы ошибкой представления.
 */
const PUSH_ORDER = MOBILE_TABLES.map((t) => t.table);

/** Локальные таблицы, которые наполняются витринами и никогда не отправляются. */
const READ_ONLY_TABLES = new Set(FAN_OUTS.flatMap((f) => f.targets));

/** Ошибка PostgREST «таблицы нет в схеме». */
function isMissingTable(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  // 42P01 — undefined_table в Postgres, PGRST205 — нет в кеше схемы PostgREST
  if (error.code === '42P01' || error.code === 'PGRST205') return true;
  const m = (error.message ?? '').toLowerCase();
  return m.includes('does not exist') || m.includes('could not find the table');
}

/**
 * Текущая синхронизация. Экраны запускают её независимо (авто-синк на
 * дашборде, pull-to-refresh, кнопка на экране синхронизации), и параллельные
 * прогоны конфликтовали между собой. Одновременный вызов присоединяется к
 * уже идущему прогону.
 */
let inFlight: Promise<void> | null = null;

/** Reconnection must not join a push whose snapshot predates a queued report. */
export async function syncPendingReports(): Promise<void> {
  if (inFlight) await inFlight.catch(() => undefined);
  await syncDatabase();
}

/** A saved report must not join a sync whose push snapshot predates it. */
export async function syncSavedReport(reportId?: string): Promise<void> {
  if (inFlight) await inFlight.catch(() => undefined);
  try { await syncDatabase(); }
  catch (error) {
    // Another queued report may have failed; the form must report its own result.
    const own = reportId ? await database.get('reports').find(reportId).catch(() => null) : null;
    if ((own?._raw as any)?.sync_status === 'synced') return;
    throw error;
  }
}

export function syncDatabase(forceFullSync: boolean = false): Promise<void> {
  if (inFlight) {
    console.info('[Sync] Синхронизация уже идёт — присоединяемся к текущему прогону');
    return inFlight;
  }

  return trackSync(runSync(forceFullSync));
}

function trackSync(operation: Promise<void>): Promise<void> {
  const tracked = operation.finally(() => { if (inFlight === tracked) inFlight = null; });
  inFlight = tracked;
  return tracked;
}

/** Serialize reset with synchronization; the guard itself runs under the database writer lock. */
export function resetCacheSafely(): Promise<void> {
  const previous = inFlight?.catch(() => undefined) ?? Promise.resolve();
  return trackSync(previous.then(async () => {
    await clearDeliveredCache(database, SYNCED_TABLES, PUSH_ORDER);
    await runSync(true);
  }));
}

async function runSync(_forceFullSync: boolean): Promise<void> {
  const receipts: DeliveryReceipt[] = [], issues: DeliveryIssue[] = [];
  useSyncStore.getState().setIssues([]);
  await removeRetiredWriteOffs();
  await synchronize({
    database,

    // ─────────────────────────────────────────────────────────────────────
    // PULL
    // ─────────────────────────────────────────────────────────────────────
    pullChanges: async () => {
      // Берём id из локальной сессии, а не через getUser(): тот делает
      // сетевой запрос и захватывает блокировку токена, из-за чего при
      // параллельных синхронизациях падало с «Lock ... was stolen».
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) {
        console.warn('[Sync] Сессия:', sessionError.message);
        throw new Error('mobile_sync_session');
      }
      if (!session?.user) {
        throw new Error('mobile_sync_unauthorized');
      }

      const client = supabase.schema(MOBILE_SCHEMA);

      // Витрины и собственные таблицы тянем одним пакетом запросов.
      // Инкремента нет намеренно: у представлений УСП нет надёжного
      // updated_at, а объёмы после фильтрации по договорам — сотни строк.
      const [viewRes, tableRes] = await Promise.all([
        Promise.all(FAN_OUTS.map((f) => readAllView(client, f.view))),
        Promise.all(MOBILE_TABLES.map((t) => SNAPSHOT_TABLES.has(t.table)
          ? readAllView(client, t.table)
          : client.from(t.table).select('*').limit(t.limit))),
      ]);

      const errors: string[] = [];
      const skipped: string[] = [];
      const eligibleIds = new Set((viewRes[1].data ?? [])
        .filter(isEligibleAssignment).map((r: any) => r.id));

      // Пустые наборы для всех локальных таблиц: Watermelon требует ключ на
      // каждую коллекцию, иначе падает на неполном наборе изменений.
      const rows: Record<string, any[]> = {};
      for (const f of FAN_OUTS) for (const t of f.targets) rows[t] = [];
      for (const t of MOBILE_TABLES) rows[t.table] = [];
      // wbs_items источника в УСП не имеет: пункты графика к работам
      // договора не привязаны. Коллекция должна присутствовать пустой.
      rows['wbs_items'] = [];

      viewRes.forEach((res, i) => {
        const f = FAN_OUTS[i];
        if (res.error) {
          if (f.optional && isMissingTable(res.error)) {
            skipped.push(f.view);
            return;
          }
          errors.push(`${f.view}: ${res.error.message}`);
          return;
        }
        for (const raw of res.data ?? []) {
          if (f.view === 'v_assignment_resources' && !eligibleIds.has(raw.assignment_id)) continue;
          if (f.view === 'v_assignments') {
            if (!('estimate_type' in raw)) {
              errors.push('На сервере требуется миграция 11: согласованные договоры и фактическая смета.');
              break;
            }
            if (!isEligibleAssignment(raw)) continue;
          }
          const parts = f.split(raw);
          for (const [table, list] of Object.entries(parts)) {
            rows[table].push(...list);
          }
        }
      });

      tableRes.forEach((res, i) => {
        const t = MOBILE_TABLES[i];
        if (res.error) {
          if (isMissingTable(res.error)) {
            skipped.push(t.table);
            return;
          }
          errors.push(`${t.table}: ${res.error.message}`);
          return;
        }
        rows[t.table].push(...(res.data ?? []).filter((r: any) =>
          t.table !== 'material_movements' || !RETIRED_WRITE_OFF_IDS.has(r.id)));
      });

      if (skipped.length > 0) {
        console.warn(
          `[Sync] Нет на сервере: ${skipped.join(', ')}. ` +
            'Примените миграции из sql/usp и откройте схему mobile в PostgREST.'
        );
      }
      if (errors.length > 0) {
        // Технические подробности — в консоль; пользователю — переводимый код (i18n/delivery.ts).
        console.warn('[Sync] Ошибка загрузки данных:', errors.join('; '));
        throw new Error(/failed to fetch|network|timeout|fetch failed/i.test(errors.join(' ')) ? 'mobile_sync_network' : 'mobile_sync_pull');
      }

      // Витрины — полный снимок. Пропавшие задания не удаляем: на них
      // могут ссылаться история и ещё не отправленные отчёты.
      const existing = await database.get('work_assignments').query().fetch();
      rows.work_assignments.push(...unavailableAssignments(
        existing.map((r) => r._raw), rows.work_assignments
      ));
      const resourceIds = new Set(rows.estimate_resources.map((r) => r.id));
      const oldResources = await database.get('estimate_resources').query().fetch();
      for (const resource of oldResources) {
        if (!resourceIds.has(resource.id)) {
          const { _status, _changed, ...fields } = resource._raw;
          rows.estimate_resources.push({ ...fields, norm: null, in_actual_estimate: false });
        }
      }

      const changes: Record<string, { created: any[]; updated: any[]; deleted: string[] }> = {};
      for (const [table, list] of Object.entries(rows)) {
        // Журнал движений, отчёты и история отправок — полные снимки:
        // пропавшее на сервере убирается и из кеша.
        const reconcile = (SNAPSHOT_TABLES.has(table) && !skipped.includes(table))
          || (table === 'work_reports' && !skipped.includes('v_work_reports'))
          || (table === 'contract_addenda' && !skipped.includes('v_contract_addenda'));
        changes[table] = await mapToChanges(table, dedupeById(list), reconcile);
      }

      console.log(
        '[Sync] Загружено:',
        Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.length]))
      );

      return { changes, timestamp: Date.now() };
    },

    // ─────────────────────────────────────────────────────────────────────
    // PUSH: только собственные таблицы мобилки
    // ─────────────────────────────────────────────────────────────────────
    pushChanges: async ({ changes }) => {
      const client = supabase.schema(MOBILE_SCHEMA);
      const rejected: Record<string, string[]> = {};
      const reject = (table: string, id: string, code: DeliveryIssue['code'], detail?: string, serverCode?: string) => {
        // ERP не принимает объём, пока по работе идёт доп. соглашение на согласовании: своя понятная причина.
        if (code === 'write' && /соглашени|addendum/i.test(detail || '')) code = 'addendum';
        (rejected[table] ||= []).push(id); issues.push({ table, id, code, detail, serverCode: serverCode || undefined });
      };
      for (const table of PUSH_ORDER) {
        const raw = (changes as any)[table];
        if (!raw) continue;

        // Демо-данные живут только на устройстве: их id начинаются с
        // DEMO_ID_PREFIX. Иначе тестовые записи уехали бы в рабочую базу.
        //
        // Проверяем и внешние ключи: отчёт, оформленный в демо-режиме,
        // получает настоящий UUID, но ссылается на демо-задание. На сервере
        // такого задания нет, и push упирался в RLS — «new row violates
        // row-level security policy for table reports» — блокируя отправку
        // всех остальных записей.
        const sendable = (r: any) => !isDemoId(r.id) && !referencesDemoData(r)
          && !(table === 'material_movements' && RETIRED_WRITE_OFF_IDS.has(r.id));
        const created = (raw.created ?? []).filter(sendable);
        const updated = (raw.updated ?? []).filter(sendable);
        const deleted = (raw.deleted ?? []).filter((id: string) => !isDemoId(id));

        if (deleted.length > 0) {
          try {
            const { error } = await client.from(table).delete().in('id', deleted);
            if (error) throw error;
          } catch (error: any) { deleted.forEach((id: string) => reject(table, id, 'write', error.message)); }
        }

        const all = [...created, ...updated];
        if (all.length === 0) continue;

        const records = [], originals = new Map<string, any>();
        for (const row of all) {
          // Local-only acknowledgement needs no server upsert (and no new photo upload).
          if (onlySyncMetadata(row)) continue;
          // Отклонённый сервером отчёт сам не уходит повторно (lib/report-refusals.ts): ждёт «Отправить снова».
          if (table === 'reports' && isHeld(useSyncStore.getState().refusals?.[row.id])) { (rejected[table] ||= []).push(row.id); continue; }
          if (table === 'reports') {
            const assignment = await database.get<WorkAssignment>('work_assignments').find(row.assignment_id).catch(() => null);
            if (!assignment?.isAvailable) { reject(table, row.id, 'assignment'); continue; }
          }
          const { _status, _changed, sync_status, updated_at, ...fields } = row;
          try {
          // Старые отчёты без даты (0): пусть сервер оставит свою, а не получит 1970 год.
          if (table === 'reports' && !fields.created_at) delete fields.created_at;
          if (table === 'reports' && typeof fields.resource_usage === 'string') {
            fields.resource_usage = JSON.parse(fields.resource_usage);
          }

          if (table === 'reports' && localReportPhoto(fields.photo_uri)) {
            try { fields.photo_uri = await uploadFileToSupabase(fields.photo_uri, fields.id); }
            catch (error: any) { reject(table, row.id, 'photo', error.message); continue; }
          }

          for (const key in fields) {
            const val = fields[key];
            if (typeof val === 'number' && key.endsWith('_at')) {
              fields[key] = new Date(val).toISOString();
            }
          }
          if (table === 'purchase_requests' && typeof fields.required_date === 'number') {
            fields.required_date = new Date(fields.required_date).toISOString().split('T')[0];
          }

          records.push(fields);
          originals.set(row.id, row);
          } catch (error: any) { reject(table, row.id, 'write', error.message); }
        }

        console.info(`[Sync] Отправка ${records.length} записей в ${table}`);
        if (table === 'reports') {
          // По одному: ERP может отклонить отчёт сверх остатка объёма, и
          // такой отчёт не должен задерживать остальные.
          for (const record of records) {
            try {
              const { error } = await client.from(table).upsert(record);
              if (error) throw error;
              receipts.push({ table, id: record.id, fingerprint: deliveryFingerprint(originals.get(record.id)) });
            } catch (error: any) { reject(table, record.id, 'write', error.message, error.code); }
          }
          continue;
        }
        if (!records.length) continue;
        try {
          const { error } = await client.from(table).upsert(records);
          if (error) throw error;
          records.forEach(row => receipts.push({ table, id: row.id, fingerprint: deliveryFingerprint(originals.get(row.id)) }));
        } catch (error: any) { records.forEach(row => reject(table, row.id, 'write', error.message)); }
      }
      // Watermelon acknowledges only accepted versions. Failed rows retain their dirty state for retry.
      return { experimentalRejectedIds: rejected };
    },

    migrationsEnabledAtVersion: 1,
  });

  await markPushedRecordsAsSynced(receipts);
  // Принятый отчёт больше не числится отклонённым.
  useSyncStore.getState().forgetRefusals?.(receipts.filter(r => r.table === 'reports').map(r => r.id));
  useSyncStore.getState().setIssues(issues);
  if (issues.length) throw new DeliveryError(issues);
}

/** Строки из витрин повторяются: одна работа приносит один и тот же договор. */
function dedupeById(list: any[]): any[] {
  const seen = new Map<string, any>();
  for (const row of list) {
    if (row?.id && !seen.has(row.id)) seen.set(row.id, row);
  }
  return Array.from(seen.values());
}

/**
 * Разделяет пришедшие с сервера строки на created/updated: Watermelon считает
 * диагностической ошибкой попытку «создать» уже существующий id.
 */
async function mapToChanges(table: string, records: any[] | null, reconcileDeleted = false) {
  if ((!records || records.length === 0) && !reconcileDeleted) {
    return { created: [], updated: [], deleted: [] as string[] };
  }

  const mapped = (records ?? []).map((r) => {
    const row = { ...r };
    if (table === 'reports' && row.resource_usage != null && typeof row.resource_usage !== 'string') {
      row.resource_usage = JSON.stringify(row.resource_usage);
    }
    // Даты Supabase приходят строками, Watermelon хранит числа.
    for (const key in row) {
      const val = row[key];
      if (typeof val === 'string' && (key.endsWith('_at') || key === 'required_date')) {
        const t = new Date(val).getTime();
        if (!Number.isNaN(t)) row[key] = t;
      }
    }
    if (!row.updated_at) row.updated_at = Date.now();
    // A server snapshot is already delivered; it must not erase the local display status.
    if (database.schema.tables[table]?.columns.sync_status) row.sync_status = 'synced';
    return row;
  });

  let existingIds: string[];
  try {
    existingIds = await database.get(table).query().fetchIds();
  } catch (err: any) {
    // На web (LokiJS) отсутствие локальной коллекции даёт невнятное
    // «Cannot read properties of null (reading 'chain')». Обычно это значит,
    // что локальная база осталась на старой версии схемы.
    if (String(err?.message ?? '').includes('chain')) {
      throw new Error(
        `Локальная база не содержит таблицу «${table}» — она осталась на старой ` +
          'версии схемы. Откройте Ещё → Синхронизация → «Сбросить БД и перезагрузить».'
      );
    }
    throw err;
  }
  const idSet = new Set(existingIds);
  const incomingIds = new Set(mapped.map((r) => r.id));
  // Полный снимок журнала убирает удалённые на сервере записи и из кеша.
  // Новые/изменённые локальные записи ждут отправки и не удаляются.
  const deleted = reconcileDeleted
    ? (await database.get(table).query().fetch())
      .filter((r) => (r._raw._status === 'synced' ||
        (r._raw._status === 'updated' && r._raw._changed.split(',').every((key) => key === 'sync_status')))
        && !isDemoId(r.id) && !incomingIds.has(r.id))
      .map((r) => r.id)
    : [];

  return {
    created: mapped.filter((r) => !idSet.has(r.id)),
    updated: mapped.filter((r) => idSet.has(r.id)),
    deleted,
  };
}

/**
 * Прикладное поле sync_status Watermelon не знает и сам не обновляет. Без
 * этого шага отправленные записи навсегда оставались бы в списке «ожидают
 * отправки».
 */
async function markPushedRecordsAsSynced(receipts: DeliveryReceipt[]): Promise<void> {
  // Модель отчёта назвала поле reportSyncStatus, остальные — recordSyncStatus.
  // Присваивать оба вслепую нельзя: у модели нет недекорированного свойства,
  // и запись ушла бы в пустоту вместо колонки.
  const FIELD: Record<string, string> = { reports: 'reportSyncStatus' };

  if (!receipts.length) return;
  await database.write(async () => {
    const updates = [];
    for (const receipt of receipts) {
      const record = await database.get(receipt.table).find(receipt.id).catch(() => null);
      if (!record || !canAcknowledge(record._raw, receipt)) continue;
      const field = FIELD[receipt.table] ?? 'recordSyncStatus';
      updates.push(record.prepareUpdate((row: any) => { row[field] = 'synced'; }));
    }
    if (updates.length) await database.batch(...updates);
  });
}

/**
 * Загружает локальный файл в Supabase Storage и возвращает публичную ссылку.
 *
 * Читаем файл через expo-file-system, а не `fetch(uri).blob()`: в React Native
 * Blob из локального файла приходит без данных, и в бакет улетал файл нулевого
 * размера — фотоподтверждения работ фактически терялись.
 */
async function uploadFileToSupabase(localUri: string, reportId: string): Promise<string> {
    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !session?.user?.id) throw new Error('mobile_photo_session');
    const filePath = `reports/${session.user.id}/${reportId}/photo.jpg`;
    const bytes = await reportPhotoBytes(localUri);
    if (bytes.byteLength === 0) {
      throw new Error('mobile_photo_unavailable');
    }
    if (bytes.byteLength > 10 * 1024 * 1024) throw new Error('mobile_photo_too_large');

    const { data, error } = await supabase.storage
      .from('report-photos')
      .upload(filePath, bytes, { contentType: 'image/jpeg', upsert: true });

    if (error || !data?.path) throw new Error('mobile_photo_upload_failed');
    return supabase.storage.from('report-photos').getPublicUrl(data.path).data.publicUrl;
}

/** Список таблиц для экрана диагностики. */
export const SYNCED_TABLES = [
  ...READ_ONLY_TABLES,
  ...MOBILE_TABLES.map((t) => t.table),
];
