const { Client } = require('pg');

async function run() {
  const c = new Client({ connectionString: process.env.PG_DATABASE_URL || 'postgres://postgres:postgres@db:5432/default' });
  await c.connect();
  const wsId = '22a414f8-d2e0-45cd-ae47-d7c6725e5d6b';
  const schema = 'workspace_21tvf5otbay1kpgxdguvvo2gb';

  // 1. Check opportunity stage options
  const stageRes = await c.query(`
    SELECT fm.id, fm.name, fm.options
    FROM core."fieldMetadata" fm
    JOIN core."objectMetadata" om ON fm."objectMetadataId" = om.id
    WHERE om."workspaceId" = $1 AND om."nameSingular" = 'opportunity' AND fm.name = 'stage'
  `, [wsId]);
  console.log('=== OPPORTUNITY STAGE OPTIONS ===');
  console.log(JSON.stringify(stageRes.rows[0]?.options, null, 2));

  // 2. Check views & viewField counts
  const viewsRes = await c.query(`
    SELECT v.id, om."nameSingular", v.name, v.type, v.key,
      (SELECT COUNT(*)::int FROM core."viewField" vf WHERE vf."viewId" = v.id) as vf_count,
      (SELECT COUNT(*)::int FROM core."viewGroup" vg WHERE vg."viewId" = v.id) as vg_count
    FROM core.view v
    JOIN core."objectMetadata" om ON v."objectMetadataId" = om.id
    WHERE v."workspaceId" = $1 AND om."isSystem" = false
    ORDER BY om."nameSingular", v.type
  `, [wsId]);
  console.log('\n=== VIEWS & FIELDS ===');
  viewsRes.rows.forEach(r => console.log(`${r.nameSingular} | ${r.type} (${r.key || '-'}) "${r.name}" -> viewFields=${r.vf_count}, viewGroups=${r.vg_count}`));

  // 3. Check workspaceMember
  const wmRes = await c.query(`SELECT id, "nameFirstName", "nameLastName", "userEmail" FROM ${schema}."workspaceMember" WHERE "deletedAt" IS NULL`);
  console.log('\n=== WORKSPACE MEMBERS ===');
  console.log(wmRes.rows);

  // 4. Check standard object active field names
  const fmRes = await c.query(`
    SELECT om."nameSingular", fm.name, fm.type
    FROM core."fieldMetadata" fm
    JOIN core."objectMetadata" om ON fm."objectMetadataId" = om.id
    WHERE om."workspaceId" = $1
      AND om."nameSingular" IN ('note', 'task', 'company', 'person', 'opportunity')
      AND fm."isActive" = true
    ORDER BY om."nameSingular", fm.name
  `, [wsId]);
  console.log('\n=== STANDARD OBJECT ACTIVE FIELDS ===');
  fmRes.rows.forEach(r => console.log(`${r.nameSingular}.${r.name} (${r.type})`));

  await c.end();
}

run().catch(console.error);
