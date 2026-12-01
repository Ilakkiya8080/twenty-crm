const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();

  const ws = await c.query('SELECT id, "displayName", "databaseSchema", "deletedAt", "createdAt" FROM core.workspace ORDER BY "createdAt" DESC LIMIT 5;');
  console.log('--- Workspaces ---');
  for (const w of ws.rows) {
    console.log(`ID: ${w.id} | Name: ${w.displayName} | Schema: ${w.databaseSchema} | DeletedAt: ${w.deletedAt} | CreatedAt: ${w.createdAt}`);
  }

  // Undelete 10f6a86d-e846-4332-9365-8eeac5db225a if deleted
  const targetId = '10f6a86d-e846-4332-9365-8eeac5db225a';
  await c.query(`UPDATE core.workspace SET "deletedAt" = NULL WHERE id = $1`, [targetId]);
  await c.query(`UPDATE core."userWorkspace" SET "deletedAt" = NULL WHERE "workspaceId" = $1`, [targetId]);
  console.log(`\nWorkspace ${targetId} restored (deletedAt set to NULL)!`);

  await c.end();
})();
