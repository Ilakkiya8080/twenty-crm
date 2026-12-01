const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();

  const targetId = '10f6a86d-e846-4332-9365-8eeac5db225a';
  const uws = await c.query('SELECT id, "userId", "workspaceId", "deletedAt" FROM core."userWorkspace" WHERE "workspaceId" = $1', [targetId]);
  console.log('userWorkspaces:', uws.rows);

  await c.end();
})();
