const { Client } = require('pg');

(async () => {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://twenty:twenty@db:5432/default' });
  await c.connect();

  const ws = await c.query('SELECT id, "displayName", "databaseSchema", "deletedAt", "createdAt" FROM core.workspace ORDER BY "createdAt" DESC LIMIT 5;');
  console.log('--- Workspaces ---');
  for (const w of ws.rows) {
    console.log(`ID: ${w.id} | Name: ${w.displayName} | Schema: ${w.databaseSchema} | DeletedAt: ${w.deletedAt} | CreatedAt: ${w.createdAt}`);
  }

  const activeWs = ws.rows.find(w => !w.deletedAt);
  if (!activeWs) {
    console.log('No active workspace');
    process.exit(0);
  }
  console.log('\n--- Active Workspace:', activeWs.id, activeWs.displayName, activeWs.databaseSchema);

  // List views
  const views = await c.query(`
    SELECT v.id, v.name, v.key, om."nameSingular" 
    FROM core.view v 
    JOIN core."objectMetadata" om ON v."objectMetadataId" = om.id 
    WHERE v."workspaceId" = $1 
    ORDER BY om."nameSingular", v.position;
  `, [activeWs.id]);
  
  console.log(`\n--- Views (${views.rows.length} total) ---`);
  for (const v of views.rows) {
    console.log(`  View ID: ${v.id} | Object: ${v.nameSingular} | Name: "${v.name}" | Key: ${v.key}`);
  }

  // Check viewFields for each view of company
  const companyViews = views.rows.filter(v => v.nameSingular === 'company');
  for (const cv of companyViews) {
    console.log(`\n--- ViewFields for Company View "${cv.name}" (${cv.id}) ---`);
    const vfRes = await c.query(`
      SELECT vf.id, vf.position, vf."isVisible", fm.name as field_name, fm."label"
      FROM core."viewField" vf
      JOIN core."fieldMetadata" fm ON vf."fieldMetadataId" = fm.id
      WHERE vf."viewId" = $1
      ORDER BY vf.position;
    `, [cv.id]);
    for (const row of vfRes.rows) {
      console.log(`    pos: ${row.position} | visible: ${row.isVisible} | field: ${row.field_name} ("${row.label}")`);
    }
  }

  // Check live rows in company table
  console.log('\n--- Live rows in schema company table ---');
  const compRows = await c.query(`SELECT * FROM "${activeWs.databaseSchema}"."company" LIMIT 3;`);
  if (compRows.rows.length > 0) {
    for (let i = 0; i < compRows.rows.length; i++) {
      console.log(`\nRow ${i + 1}:`);
      const row = compRows.rows[i];
      for (const [k, v] of Object.entries(row)) {
        if (v !== null && v !== undefined && v !== '') {
          console.log(`    ${k}: ${JSON.stringify(v)}`);
        }
      }
    }
  } else {
    console.log('No rows in company table!');
  }

  await c.end();
})();
