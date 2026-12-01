const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();
  const schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb';
  for (const t of ['opportunity', 'person', 'note', 'task', 'company', 'noteTarget', 'taskTarget']) {
    const res = await c.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2
       ORDER BY ordinal_position`,
      [schema, t]
    );
    console.log(`=== TABLE: ${t} ===`);
    console.log(res.rows.map(r => `${r.column_name}: ${r.data_type} (nullable: ${r.is_nullable})`).join('\n'));
  }
  await c.end();
}

run().catch(console.error);
