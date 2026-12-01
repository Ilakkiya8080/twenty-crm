const { Client } = require('pg');

async function main() {
  const client = new Client(process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default');
  await client.connect();

  const schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb';
  const tables = ['company', 'person', 'note', 'opportunity', 'task'];

  for (const t of tables) {
    const res = await client.query(`SELECT count(*) FROM "${schema}"."${t}" WHERE "deletedAt" IS NULL;`);
    console.log(`${t}: ${res.rows[0].count} records`);
  }

  await client.end();
}

main().catch(console.error);
