const { Client } = require('pg');

async function fixAllRelations() {
  const c = new Client({
    connectionString: process.env.PG_DATABASE_URL || 'postgres://postgres:postgres@db:5432/default',
  });
  await c.connect();

  console.log('🔗 Fixing all 7 bidirectional RELATION pairs in Twenty CRM...');

  const ws = (await c.query(`SELECT id, "databaseSchema" FROM core.workspace WHERE "deletedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1`)).rows[0];
  const wsId = ws.id;
  const schema = ws.databaseSchema;
  console.log(`🏢 Active Target Workspace: ${wsId} [Schema: ${schema}]`);

  const stdAppRes = await c.query(`SELECT id FROM core.application WHERE "workspaceId" = $1 AND name = 'Standard' LIMIT 1`, [wsId]);
  const appId = stdAppRes.rows[0].id;

  const pairs = [
    {
      forwardFieldId: '3aded35d-e384-4164-8d61-191b549ed838', // person.assignedAgent
      forwardName: 'person.assignedAgent',
      targetObjSingular: 'workspaceMember',
      reverseName: 'assignedAgentForPeople',
      reverseLabel: 'Assigned Buyers & Leads',
      reverseIcon: 'IconUserCheck',
      reverseDesc: 'Buyers and leads assigned to this agent',
    },
    {
      forwardFieldId: 'f1f64e52-a928-4e93-be46-403c7987694a', // note.assignedAgent
      forwardName: 'note.assignedAgent',
      targetObjSingular: 'workspaceMember',
      reverseName: 'assignedAgentForNotes',
      reverseLabel: 'Assigned Site Visits',
      reverseIcon: 'IconCalendarEvent',
      reverseDesc: 'Site visits conducted by this agent',
    },
    {
      forwardFieldId: '99bd9ed7-a5e7-402d-af6c-7350f900f720', // task.lead
      forwardName: 'task.lead',
      targetObjSingular: 'person',
      reverseName: 'followUps',
      reverseLabel: 'Follow-ups',
      reverseIcon: 'IconPhoneCall',
      reverseDesc: 'Follow-ups for this buyer / lead',
    },
    {
      forwardFieldId: '4ac8ec77-db7a-4c10-9765-a9c1ed4667ee', // note.buyerLead
      forwardName: 'note.buyerLead',
      targetObjSingular: 'person',
      reverseName: 'siteVisits',
      reverseLabel: 'Site Visits',
      reverseIcon: 'IconCalendarEvent',
      reverseDesc: 'Site visits attended by this buyer / lead',
    },
    {
      forwardFieldId: '79ed2419-966f-46e8-8190-2a566ec9b386', // task.relatedProperty
      forwardName: 'task.relatedProperty',
      targetObjSingular: 'company',
      reverseName: 'followUps',
      reverseLabel: 'Follow-ups',
      reverseIcon: 'IconPhoneCall',
      reverseDesc: 'Follow-ups for this property',
    },
    {
      forwardFieldId: 'e7375d1b-6a73-47b2-988f-d44c1722c2f9', // note.property
      forwardName: 'note.property',
      targetObjSingular: 'company',
      reverseName: 'siteVisits',
      reverseLabel: 'Site Visits',
      reverseIcon: 'IconCalendarEvent',
      reverseDesc: 'Site visits conducted for this property',
    },
    {
      forwardFieldId: 'b2baa0e4-e504-4f2d-bd60-2184f1ff86e7', // task.relatedDeal
      forwardName: 'task.relatedDeal',
      targetObjSingular: 'opportunity',
      reverseName: 'followUps',
      reverseLabel: 'Follow-ups',
      reverseIcon: 'IconPhoneCall',
      reverseDesc: 'Follow-ups for this deal',
    },
  ];

  for (const p of pairs) {
    const fField = (await c.query(`SELECT id, "objectMetadataId" FROM core."fieldMetadata" WHERE id = $1`, [p.forwardFieldId])).rows[0];
    if (!fField) {
      console.log(`⚠️ Forward field ${p.forwardName} not found!`);
      continue;
    }

    const tObj = (await c.query(`SELECT id FROM core."objectMetadata" WHERE "workspaceId" = $1 AND "nameSingular" = $2`, [wsId, p.targetObjSingular])).rows[0];
    if (!tObj) {
      console.log(`⚠️ Target object ${p.targetObjSingular} not found!`);
      continue;
    }

    // Check if reverse field already exists
    let revFieldRes = await c.query(
      `SELECT id FROM core."fieldMetadata" WHERE "objectMetadataId" = $1 AND name = $2`,
      [tObj.id, p.reverseName]
    );

    let reverseFieldId;
    if (revFieldRes.rows.length === 0) {
      const ins = await c.query(`
        INSERT INTO core."fieldMetadata" (
          id, "universalIdentifier", "objectMetadataId", "workspaceId", "applicationId",
          name, label, type, icon, description, settings, "isActive", "isSystem",
          "isUIEditable", "isUIReadOnly", "isNullable", "isLabelSyncedWithName",
          "relationTargetObjectMetadataId", "relationTargetFieldMetadataId",
          "isAuditLogged", "isSystemSideEffect", writability, "createdAt", "updatedAt"
        ) VALUES (
          gen_random_uuid(), gen_random_uuid(), $1, $2, $3,
          $4, $5, 'RELATION', $6, $7,
          '{"relationType": "ONE_TO_MANY"}'::jsonb,
          true, false,
          true, false, false, false,
          $8, $9,
          true, false, 'OPEN', NOW(), NOW()
        ) RETURNING id;
      `, [tObj.id, wsId, appId, p.reverseName, p.reverseLabel, p.reverseIcon, p.reverseDesc, fField.objectMetadataId, fField.id]);
      reverseFieldId = ins.rows[0].id;
      console.log(`  ✓ Created reverse field ${p.targetObjSingular}.${p.reverseName} (${reverseFieldId})`);
    } else {
      reverseFieldId = revFieldRes.rows[0].id;
      await c.query(`
        UPDATE core."fieldMetadata"
        SET "relationTargetObjectMetadataId" = $1, "relationTargetFieldMetadataId" = $2, "updatedAt" = NOW()
        WHERE id = $3
      `, [fField.objectMetadataId, fField.id, reverseFieldId]);
      console.log(`  ↻ Updated reverse field ${p.targetObjSingular}.${p.reverseName} (${reverseFieldId})`);
    }

    // Update forward field to point to reverseFieldId
    await c.query(`
      UPDATE core."fieldMetadata"
      SET "relationTargetObjectMetadataId" = $1, "relationTargetFieldMetadataId" = $2, "updatedAt" = NOW()
      WHERE id = $3
    `, [tObj.id, reverseFieldId, fField.id]);
    console.log(`  ✓ Linked ${p.forwardName} <---> ${p.targetObjSingular}.${p.reverseName}`);
  }

  // Ensure workspaceMember.phoneNumberAdditionalPhones exists in schema
  await c.query(`
    ALTER TABLE ${schema}."workspaceMember"
      ADD COLUMN IF NOT EXISTS "phoneNumberAdditionalPhones" jsonb DEFAULT '[]'::jsonb;
  `);
  console.log(`  ✓ Ensured phoneNumberAdditionalPhones column in ${schema}."workspaceMember"`);

  // Increment workspace metadataVersion to force cache invalidation
  await c.query(`UPDATE core.workspace SET "metadataVersion" = "metadataVersion" + 1 WHERE id = $1`, [wsId]);
  console.log(`  🔄 Incremented workspace metadataVersion`);

  await c.end();
  console.log('🎉 All relation pairs successfully configured and linked!');
}

fixAllRelations().catch(console.error);
