const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: 'postgres://postgres:postgres@db:5432/default' });
  await c.connect();
  const ws = (await c.query(`SELECT id, "databaseSchema" FROM core.workspace WHERE "deletedAt" IS NULL`)).rows[0];
  const obj = (await c.query(`SELECT id FROM core."objectMetadata" WHERE "workspaceId" = $1 AND "nameSingular" = 'company'`, [ws.id])).rows[0];
  const views = await c.query(`SELECT id, name, type FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2`, [ws.id, obj.id]);
  console.log('Company views:', views.rows);
  for (const v of views.rows) {
    const vfs = await c.query(`SELECT vf.position, fm.name, fm.label FROM core."viewField" vf JOIN core."fieldMetadata" fm ON vf."fieldMetadataId" = fm.id WHERE vf."viewId" = $1 ORDER BY vf.position`, [v.id]);
    console.log('View', v.name, '(', v.id, '):', vfs.rows.map(r => r.label));
  }
  await c.end();
}

run().catch(console.error);

