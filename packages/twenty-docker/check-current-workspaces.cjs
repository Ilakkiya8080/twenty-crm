const { Client } = require('pg');

async function inspectWorkspaces() {
  const c = new Client({
    connectionString: process.env.PG_DATABASE_URL || 'postgres://postgres:postgres@db:5432/default',
  });
  await c.connect();

  const ws = await c.query(`
    SELECT id, "displayName", "databaseSchema", "createdAt", "deletedAt", "metadataVersion"
    FROM core.workspace
    ORDER BY "createdAt" DESC
  `);
  console.log('Workspaces in DB:');
  ws.rows.forEach(w => console.log(w));

  await c.end();
}

inspectWorkspaces().catch(console.error);

