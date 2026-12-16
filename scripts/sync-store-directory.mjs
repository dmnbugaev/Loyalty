#!/usr/bin/env node
/**
 * Syncs the store directory (name / city / address / status) from the
 * owner-confirmed public store lists of the two sites into Loya stores.
 *
 * Source of truth: the site data files the owners approved
 *   - ProHook: ProHook_WebSite/server/data/store-addresses.ts +
 *     shared/content/stores.ts (Саратов 25, Энгельс 2, Москва 3)
 *   - Bunker:  Bunker_WebSite/server/data/{store-names,store-addresses,store-cities}.ts
 *     (Саратов 16, Энгельс 1)
 *
 * Behaviour:
 *   - every directory warehouse is upserted into stores by (tenant,
 *     external_id): name/city/address are updated, status re-opened to
 *     'active' (a point from the public list is a live sales point);
 *   - any OTHER store of the tenant that carries an external_id (internal
 *     MoySklad warehouses: «шаблон», «САМОВЫВОЗ», «СКЛАД ШЕВЧЕНКО», …) is
 *     closed — it is not a public sales point; accruals still resolve it
 *     by external_id if old documents mention it;
 *   - stores without an external_id are left untouched and reported;
 *   - dry-run by default, `--apply` writes.
 *
 * Usage: node scripts/sync-store-directory.mjs [--apply]
 */
import postgres from 'postgres';

const apply = process.argv.includes('--apply');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

// --- ProHook: uuid -> [city, name, address] (site data, owner-confirmed) ---
const PROHOOK = {
  '9f4d4ab1-4e90-11f1-0a80-063800040ddb': ['Саратов', 'ул. Аткарская, 66а', 'ул. Аткарская, 66а'],
  '7a66454f-75dc-11f1-0a80-19c400196215': ['Саратов', 'ул. Чапаева В.И., 1/5', 'ул. Чапаева В.И., 1/5'],
  'f043dab1-dcda-11f0-0a80-009300103b72': ['Саратов', 'ул. Огородная, 140а', 'ул. Огородная, 140а'],
  'a6321a2d-dcdd-11f0-0a80-0f30000f941a': ['Саратов', 'ул. Энтузиастов, 54б', 'ул. Энтузиастов, 54б'],
  'a527ed4f-db14-11f0-0a80-05a500055f05': ['Саратов', 'ул. Антонова, 33', 'ул. Антонова, 33'],
  '0085a238-d1a9-11f0-0a80-059200059148': ['Саратов', 'ул. 2-я Садовая, 99', 'ул. 2-я Садовая, 99'],
  'd4269b38-d1ae-11f0-0a80-0cf2000680ab': ['Саратов', 'Проспект имени Петра Столыпина, 13', 'Проспект имени Петра Столыпина, 13'],
  'be800bbf-db0e-11f0-0a80-05a500044b53': ['Саратов', 'Проспект Строителей, 15', 'Проспект Строителей, 15'],
  '4c9cea65-d1af-11f0-0a80-0bf00006e37b': ['Саратов', 'ул. Менякина, 4', 'ул. Менякина, 4'],
  'eaff8706-db12-11f0-0a80-10430004dc03': ['Саратов', 'ул. Крымская, 9', 'ул. Крымская, 9'],
  'df954ca2-d1a6-11f0-0a80-0bf000050154': ['Саратов', 'ул. Тульская, 49д', 'ул. Тульская, 49д'],
  'ae98c318-db11-11f0-0a80-05a50004ca75': ['Саратов', 'ул. Большая Казачья, 103', 'ул. Большая Казачья, 103'],
  '028ae43e-db0e-11f0-0a80-07f60003e3ba': ['Саратов', 'ул. Жуковского, 6', 'ул. Жуковского, 6'],
  '8c27a0e2-d1a8-11f0-0a80-0f1100052280': ['Саратов', 'Проспект имени 50 лет Октября, 89', 'Проспект имени 50 лет Октября, 89'],
  '114864ba-dcdc-11f0-0a80-02d0000fcaf5': ['Саратов', 'ул. Большая Горная, 340а', 'ул. Большая Горная, 340а'],
  '84979593-dcdc-11f0-0a80-190b00100ce2': ['Саратов', 'ул. Буровая, 25', 'ул. Буровая, 25'],
  '35c5acea-db15-11f0-0a80-104300055c93': ['Саратов', 'ул. Тархова, 39', 'ул. Тархова, 39'],
  '05fbb0f7-d1b0-11f0-0a80-0df70006f32b': ['Саратов', 'ул. Панченко, 4/5', 'ул. Панченко, 4/5'],
  'd37aa5f1-dc11-11f0-0a80-08c800258022': ['Саратов', 'ул. Чернышевского, 67', 'ул. Чернышевского, 67'],
  '0bd59063-d19a-11f0-0a80-072b00031818': ['Саратов', 'ул. Энтузиастов, 26', 'ул. Энтузиастов, 26'],
  '6e48254c-dcdb-11f0-0a80-1670000f73e6': ['Саратов', 'Проспект Строителей, 84а', 'Проспект Строителей, 84а'],
  'daf69365-dcdc-11f0-0a80-1670000fb2d6': ['Саратов', 'ул. Алексеевская, 7б', 'ул. Алексеевская, 7б'],
  '34210b15-db12-11f0-0a80-166b0004eb58': ['Саратов', 'ул. Азина, 39', 'ул. Азина, 39'],
  '9a333d15-d1af-11f0-0a80-01720006a3fc': ['Саратов', 'ул. Мичурина, 51', 'ул. Мичурина, 51'],
  'eef89301-db0c-11f0-0a80-05a500040f2b': ['Саратов', 'ул. Гвардейская, 26', 'ул. Гвардейская, 26'],
  // Энгельс — 2 точки (организации на ул. Тельмана, группа «Саратов» в учёте).
  '5c684bc5-dcda-11f0-0a80-1823000f8fc6': ['Энгельс', 'ул. Тельмана, 29', 'ул. Тельмана, 29'],
  '06251449-db11-11f0-0a80-181f0005085f': ['Энгельс', 'ул. Тельмана, 6', 'ул. Тельмана, 6'],
  // Москва — 3 точки, названия учётные (владелец), адреса подтверждены.
  '87549354-a872-11f1-0a80-1a9f0038e743': ['Москва', 'Сомбреро (Янгеля)', 'Варшавское шоссе, 152а'],
  'a1b5b3ad-a872-11f1-0a80-15f1003a0fa0': ['Москва', 'Парковый', '3-я Парковая, вл. 57'],
  '63d2e3f9-a872-11f1-0a80-1ea600394f82': ['Москва', 'Боброво', 'ул. Крымская, 1'],
};

// --- Bunker: uuid -> [city, name, address] (список владелицы 24.10/14.12.2026,
// + «Шевченко, 30» — подтверждена 16.12.2026) ---
const BUNKER = {
  'd1cbbf67-353f-11f0-0a80-03f60003d8ef': ['Саратов', 'Рахова, 64/70а', 'ул. Рахова, 64/70а'],
  '067007d0-5281-11f0-0a80-01b70022a45b': ['Саратов', 'Танкистов, 64', 'ул. Танкистов, 64'],
  '0797590a-388c-11f0-0a80-0d5d0018d909': ['Саратов', '2-я Садовая, 4', '2-я Садовая ул., 4'],
  'ef183d21-388b-11f0-0a80-159b0019c3cd': ['Саратов', 'Вавилова, 9', 'ул. имени Н.И. Вавилова, 9'],
  'd1232641-5280-11f0-0a80-18e60021aa11': ['Саратов', 'Чапаева, 60/64', 'ул. имени В.И. Чапаева, 60/64'],
  '4ed9aeea-5280-11f0-0a80-01b70022795f': ['Саратов', 'Огородная, 149', 'ул. Огородная, 149'],
  'e755a126-388b-11f0-0a80-0f2800195508': ['Саратов', 'Техническая, 5', 'ул. Техническая, 5'],
  '01861b7c-388c-11f0-0a80-030800195577': ['Саратов', 'Тархова, 27', 'ул. имени С.Ф. Тархова, 27'],
  'fcb0f5fd-388b-11f0-0a80-11f80019242b': ['Саратов', 'Колхозная площадь, 1А', 'Колхозная площадь, 1А'],
  'f72762b9-388b-11f0-0a80-0cb30018da5f': ['Саратов', 'Сити Молл', 'Ново-Астраханское шоссе, 107Гс1'],
  '18c8a0df-5281-11f0-0a80-01b70022a80b': ['Саратов', 'Горького, 30', 'ул. имени А.М. Горького, 30'],
  '4987336f-7c08-11f0-0a80-05d4003c2670': ['Саратов', 'Вольская, 21/27', 'ул. Вольская, 21/27'],
  '3175d078-3889-11f0-0a80-196100192a69': ['Саратов', 'Ипподромная, 9', 'ул. Ипподромная, 9'],
  '5b53ae29-b94b-11f0-0a80-0d50002869c7': ['Саратов', 'Вольская, 44', 'ул. Вольская, 44'],
  '4edb6a87-bc61-11f0-0a80-0bb50015a597': ['Саратов', 'Семёнова, 9', 'ул. имени Академика Н.Н. Семёнова, 9'],
  '889ea0c5-a13d-11f1-0a80-0cd1000ff0d1': ['Саратов', 'Славянская площадь, 2', 'Славянская площадь, 2'],
  // «Шевченко, 30» — склад «СКЛАД ШЕВЧЕНКО», точка подтверждена 16.12.2026.
  'a7cca6e8-baff-11f1-0a80-00d700417a78': ['Саратов', 'Шевченко, 30', 'ул. Шевченко, 30'],
  // Энгельс
  '5062cdeb-46dc-11f0-0a80-19060010fe71': ['Энгельс', 'Фридриха Энгельса, 4', 'проспект Фридриха Энгельса, 4'],
};

/**
 * Точки без склада в МойСклад (публикуются сайтами справочно,
 * server/data/extra-stores.ts): в Лое создаются без external_id.
 */
const EXTRA = {
  bunker: [{ city: 'Саратов', name: 'Чапаева, 45', address: 'ул. Чапаева, 45' }],
};

const DIRECTORY = { prohook: PROHOOK, bunker: BUNKER };

/**
 * Реальные магазины, чей учётный склад не попал в публичные списки сайтов
 * (совпадение по точному учётному имени). «МСК. ЖК Студио - Аэропорта 8» —
 * московская точка ПроХука, не опубликованная на сайте (владелец считает
 * сеть из 31 магазина).
 */
const REOPEN = {
  prohook: [
    {
      matchName: 'МСК. ЖК Студио - Аэропорта 8',
      alsoMatch: ['ЖК Студио (Аэропорта, 8)'],
      city: 'Москва',
      name: 'ЖК Студио - Аэропорта 8',
      address: 'ЖК Студио - Аэропорта 8',
    },
  ],
};

const sql = postgres(url, { max: 1 });
try {
  const tenants = await sql`select id, slug from tenants`;
  const tenantBySlug = new Map(tenants.map((t) => [t.slug, t.id]));

  let upserted = 0;
  let closed = 0;
  for (const [slug, directory] of Object.entries(DIRECTORY)) {
    const tenantId = tenantBySlug.get(slug);
    if (!tenantId) {
      console.error(`ABORT: tenant ${slug} not found`);
      process.exit(1);
    }
    const rows = await sql`
      select id, name, city, address, external_id, status
      from stores where tenant_id = ${tenantId}`;

    const byExternal = new Map(
      rows.filter((row) => row.external_id).map((row) => [row.external_id, row]),
    );
    const unmapped = rows.filter((row) => !row.external_id);

    for (const [externalId, [city, name, address]] of Object.entries(directory)) {
      const existing = byExternal.get(externalId);
      if (existing) {
        const same =
          existing.name === name &&
          existing.city === city &&
          existing.address === address &&
          existing.status === 'active';
        if (same) continue;
        console.log(
          `${apply ? 'UPDATE' : 'WOULD UPDATE'}: [${slug}] ${existing.name} → ${city} / ${name} (${existing.status} → active)`,
        );
        if (apply) {
          await sql`
            update stores
            set name = ${name}, city = ${city}, address = ${address},
                status = 'active', updated_at = now()
            where id = ${existing.id}`;
        }
      } else {
        console.log(
          `${apply ? 'CREATE' : 'WOULD CREATE'}: [${slug}] ${city} / ${name} (${address})`,
        );
        if (apply) {
          await sql`
            insert into stores (tenant_id, external_id, name, city, address, status)
            values (${tenantId}, ${externalId}, ${name}, ${city}, ${address}, 'active')
            on conflict (tenant_id, external_id) do nothing`;
        }
      }
      upserted += 1;
    }

    // Real stores whose accounting warehouse missed the public lists.
    const reopenedIds = new Set();
    for (const entry of REOPEN[slug] ?? []) {
      const row = rows.find(
        (candidate) =>
          candidate.name === entry.matchName ||
          candidate.name === entry.name ||
          entry.alsoMatch?.includes(candidate.name),
      );
      if (!row) {
        console.log(
          `NOTE: [${slug}] REOPEN: склад «${entry.matchName}» не найден в stores`,
        );
        continue;
      }
      reopenedIds.add(row.id);
      const same =
        row.city === entry.city &&
        row.address === entry.address &&
        row.name === entry.name &&
        row.status === 'active';
      if (same) continue;
      console.log(
        `${apply ? 'REOPEN' : 'WOULD REOPEN'}: [${slug}] ${row.name} → ${entry.city} / ${entry.name}`,
      );
      if (apply) {
        await sql`
          update stores
          set name = ${entry.name}, city = ${entry.city}, address = ${entry.address},
              status = 'active', updated_at = now()
          where id = ${row.id}`;
      }
    }

    // Internal MoySklad warehouses («шаблон», «САМОВЫВОЗ», …) are not public
    // sales points: close them so pickers stop showing them.
    for (const row of rows) {
      if (reopenedIds.has(row.id)) continue;
      if (!row.external_id || directory[row.external_id]) continue;
      if (row.status === 'closed') continue;
      console.log(
        `${apply ? 'CLOSE' : 'WOULD CLOSE'}: [${slug}] ${row.name} (служебный склад вне публичного списка)`,
      );
      if (apply) {
        await sql`
          update stores set status = 'closed', updated_at = now()
          where id = ${row.id}`;
      }
      closed += 1;
    }

    // Точки без склада в МойСклад (EXTRA, ADR-списки сайтов): upsert по имени.
    for (const extra of EXTRA[slug] ?? []) {
      const existing = rows.find((row) => !row.external_id && row.name === extra.name);
      if (existing) {
        const same =
          existing.city === extra.city &&
          existing.address === extra.address &&
          existing.status === 'active';
        if (same) continue;
        console.log(
          `${apply ? 'UPDATE' : 'WOULD UPDATE'}: [${slug}] ${extra.name} → ${extra.city} / ${extra.address} (без склада МойСклад)`,
        );
        if (apply) {
          await sql`
            update stores
            set city = ${extra.city}, address = ${extra.address},
                status = 'active', updated_at = now()
            where id = ${existing.id}`;
        }
      } else {
        console.log(
          `${apply ? 'CREATE' : 'WOULD CREATE'}: [${slug}] ${extra.city} / ${extra.name} (без склада МойСклад)`,
        );
        if (apply) {
          await sql`
            insert into stores (tenant_id, name, city, address, status)
            values (${tenantId}, ${extra.name}, ${extra.city}, ${extra.address}, 'active')`;
        }
      }
    }

    for (const row of unmapped) {
      const isExtra = (EXTRA[slug] ?? []).some((extra) => extra.name === row.name);
      if (!isExtra) {
        console.log(
          `NOTE: [${slug}] "${row.name}" (id ${row.id}) без external_id — оставлен как есть`,
        );
      }
    }
  }

  console.log(
    `${apply ? 'Done' : 'Dry run (pass --apply to write)'}: ${upserted} в справочнике, ${closed} служебных к закрытию.`,
  );
  const summary = await sql`
    select t.slug, s.status, count(*)::int as n
    from stores s join tenants t on t.id = s.tenant_id
    group by t.slug, s.status order by t.slug, s.status`;
  console.log('Итог в stores:', JSON.stringify(summary));
} finally {
  await sql.end();
}
