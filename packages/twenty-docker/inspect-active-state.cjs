const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: 'postgres://postgres:postgres@db:5432/default' });
  await c.connect();

  const ws = (await c.query(`SELECT id, "displayName", "databaseSchema" FROM core.workspace WHERE "deletedAt" IS NULL`)).rows[0];

  const objs = ['company', 'person', 'opportunity', 'task', 'note', 'workspaceMember', 'dashboard'];

  for (const obj of objs) {
    const oRes = await c.query(`SELECT id FROM core."objectMetadata" WHERE "workspaceId" = $1 AND "nameSingular" = $2`, [ws.id, obj]);
    if (oRes.rows.length === 0) {
      console.log(`Object ${obj} not found`);
      continue;
    }
    const oId = oRes.rows[0].id;
    const fRes = await c.query(`SELECT name, label, type FROM core."fieldMetadata" WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 ORDER BY name`, [ws.id, oId]);
    console.log(`\n=== Fields for ${obj} (${fRes.rows.length}) ===`);
    console.log(fRes.rows.map(f => `${f.name} (${f.label}) [${f.type}]`).join(', '));
  }

  await c.end();
}

run().catch(console.error);
