const { Client } = require('pg');

async function main() {
  const client = new Client(process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default');
  await client.connect();

  const wsId = '22a414f8-d2e0-45cd-ae47-d7c6725e5d6b';
  const objects = await client.query(`
    SELECT id, "nameSingular", "namePlural", "labelSingular", "labelPlural", "targetTableName", "isActive", "isSystem"
    FROM core."objectMetadata"
    WHERE "workspaceId" = $1
    ORDER BY "isSystem", "nameSingular";
  `, [wsId]);

  console.log('=== ALL OBJECTS IN WORKSPACE ===');
  console.table(objects.rows);

  const tables = await client.query(`
    SELECT table_name 
    FROM information_schema.tables 
    WHERE table_schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb'
    ORDER BY table_name;
  `);
  console.log('=== PHYSICAL TABLES IN SCHEMA ===');
  console.log(tables.rows.map(r => r.table_name));

  await client.end();
}

main().catch(console.error);
