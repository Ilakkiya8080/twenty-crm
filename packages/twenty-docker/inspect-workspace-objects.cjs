const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();
  const wsId = '22a414f8-d2e0-45cd-ae47-d7c6725e5d6b';
  
  const res = await c.query(`
    SELECT id, "nameSingular", "namePlural", "labelSingular", "labelPlural", "isSystem", "isActive"
    FROM core."objectMetadata"
    WHERE "workspaceId" = $1
    ORDER BY "nameSingular";
  `, [wsId]);

  console.log(`=== OBJECTS IN WORKSPACE ${wsId} ===`);
  for (const r of res.rows) {
    console.log(`${r.nameSingular} (${r.labelPlural}): isSystem=${r.isSystem}, isActive=${r.isActive}, id=${r.id}`);
  }
  await c.end();
}

run().catch(console.error);
