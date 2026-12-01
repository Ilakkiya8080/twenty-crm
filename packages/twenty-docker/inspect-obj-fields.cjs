const { Client } = require('pg');

async function main() {
  const client = new Client(process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default');
  await client.connect();

  const wsId = '22a414f8-d2e0-45cd-ae47-d7c6725e5d6b';
  const schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb';

  const objects = ['company', 'person', 'note', 'opportunity', 'task'];

  for (const objName of objects) {
    console.log(`\n=================== ${objName.toUpperCase()} FIELDS ===================`);
    const fields = await client.query(`
      SELECT f.name, f.label, f.type, f."isNullable"
      FROM core."fieldMetadata" f
      JOIN core."objectMetadata" o ON f."objectMetadataId" = o.id
      WHERE o."workspaceId" = $1 AND o."nameSingular" = $2
      ORDER BY f.name;
    `, [wsId, objName]);
    console.table(fields.rows);

    const cols = await client.query(`
      SELECT column_name, data_type 
      FROM information_schema.columns 
      WHERE table_schema = $1 AND table_name = $2
      ORDER BY column_name;
    `, [schema, objName]);
    console.log(`Physical columns in ${schema}.${objName}:`, cols.rows.map(r => r.column_name).join(', '));
  }

  await client.end();
}

main().catch(console.error);
