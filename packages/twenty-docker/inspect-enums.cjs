const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();
  const schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb';
  
  const res = await c.query(`
    SELECT t.typname, e.enumlabel
    FROM pg_type t 
    JOIN pg_enum e ON t.oid = e.enumtypid 
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = $1
    ORDER BY t.typname, e.enumsortorder;
  `, [schema]);

  console.log('=== ENUMS IN SCHEMA ===');
  const enums = {};
  for (const r of res.rows) {
    if (!enums[r.typname]) enums[r.typname] = [];
    enums[r.typname].push(r.enumlabel);
  }
  for (const [k, v] of Object.entries(enums)) {
    console.log(k + ':', v.join(', '));
  }
  await c.end();
}

run().catch(console.error);
