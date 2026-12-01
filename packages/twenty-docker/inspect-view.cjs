const { Client } = require('pg');

async function main() {
  const client = new Client(process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default');
  await client.connect();

  const view = await client.query('SELECT id, name, "objectMetadataId", "workspaceId" FROM core.view WHERE id = $1;', ['b85370ab-8cd4-40d4-b45d-62c6bec91e6d']);
  console.log('=== VIEW ===');
  console.table(view.rows);

  if (view.rows.length > 0) {
    const wsId = view.rows[0].workspaceId;
    const ws = await client.query('SELECT id, "displayName", "databaseSchema", "activationStatus", "deletedAt" FROM core.workspace WHERE id = $1;', [wsId]);
    console.log('=== WORKSPACE ===');
    console.table(ws.rows);

    const objects = await client.query('SELECT id, "nameSingular", "namePlural", "labelSingular", "labelPlural", "isActive" FROM core."objectMetadata" WHERE "workspaceId" = $1 ORDER BY "nameSingular";', [wsId]);
    console.log('=== OBJECTS ===');
    console.table(objects.rows);

    const nav = await client.query('SELECT id, name, position, "targetObjectMetadataId" FROM core."navigationMenuItem" WHERE "workspaceId" = $1 ORDER BY position;', [wsId]);
    console.log('=== NAVIGATION ===');
    console.table(nav.rows);
  }

  await client.end();
}

main().catch(console.error);
