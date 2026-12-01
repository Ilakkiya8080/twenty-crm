const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();

  const targetId = '10f6a86d-e846-4332-9365-8eeac5db225a';
  await c.query(`UPDATE core.workspace SET "deletedAt" = NULL WHERE id = $1`, [targetId]);
  await c.query(`UPDATE core."userWorkspace" SET "deletedAt" = NULL WHERE id = '5bcc5fd7-26b4-47ef-b934-4b24dee35205'`);
  console.log(`Workspace ${targetId} and userWorkspace successfully undeleted!`);

  await c.end();
})();
