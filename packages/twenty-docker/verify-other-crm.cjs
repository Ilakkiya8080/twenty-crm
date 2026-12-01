const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://postgres:postgres@db:5432/default' });
  await c.connect();
  const wsId = '22a414f8-d2e0-45cd-ae47-d7c6725e5d6b';
  const wsRes = await c.query(`SELECT id, "displayName", "databaseSchema", "activationStatus" FROM core.workspace WHERE id = $1`, [wsId]);
  const ws = wsRes.rows[0];
  console.log('Workspace:', ws);
  const schema = ws.databaseSchema;

  // 1. Check active objects
  const objs = await c.query(
    `SELECT id, "nameSingular", "labelSingular", "labelPlural", "isActive"
     FROM core."objectMetadata"
     WHERE "workspaceId" = $1 AND "isSystem" = false
     ORDER BY "nameSingular"`,
    [wsId]
  );
  console.log('\n=== NON-SYSTEM OBJECTS ===');
  objs.rows.forEach(o => console.log(`${o.nameSingular} (${o.labelPlural}): isActive=${o.isActive}`));

  // 2. Check navigationMenuItem
  const navs = await c.query(
    `SELECT n.position, n.type, n.name, om."nameSingular"
     FROM core."navigationMenuItem" n
     LEFT JOIN core."objectMetadata" om ON n."targetObjectMetadataId" = om.id
     WHERE n."workspaceId" = $1 AND n."folderId" IS NULL
     ORDER BY n.position`,
    [wsId]
  );
  console.log('\n=== SIDEBAR NAVIGATION ===');
  navs.rows.forEach(n => console.log(`[${n.position}] ${n.type} - ${n.name} (${n.nameSingular || 'folder'})`));

  // 3. Check record counts in physical tables
  console.log('\n=== RECORD COUNTS ===');
  const stdTables = ['company', 'person', 'note', 'opportunity', 'task'];
  for (const t of stdTables) {
    const cnt = await c.query(`SELECT COUNT(*)::int as cnt FROM ${schema}."${t}" WHERE "deletedAt" IS NULL`);
    console.log(`${t}: ${cnt.rows[0].cnt}`);
  }
  for (const t of ['product', 'invoice', 'meeting', 'ticket', 'marketingCampaign']) {
    const tblRes = await c.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE $2 LIMIT 1`,
      [schema, `_${t}%`]
    );
    if (tblRes.rows.length > 0) {
      const cnt = await c.query(`SELECT COUNT(*)::int as cnt FROM ${schema}."${tblRes.rows[0].table_name}" WHERE "deletedAt" IS NULL`);
      console.log(`${t} (${tblRes.rows[0].table_name}): ${cnt.rows[0].cnt}`);
    } else {
      console.log(`${t}: TABLE NOT FOUND`);
    }
  }

  await c.end();
}

run().catch(console.error);
