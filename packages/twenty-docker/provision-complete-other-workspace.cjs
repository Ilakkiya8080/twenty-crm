const { Client } = require('pg');
const { createClient } = require('redis');

const MODULE_PATH_BASE = '/app/packages/twenty-server/dist';

function getPgConnectionString() {
  return process.env.PG_DATABASE_URL || 'postgres://postgres:postgres@db:5432/default';
}

async function provisionOtherModules(app, targetWorkspaceId, options = {}) {
  const { isOnboardingTemplate = true } = options;

  const { ObjectMetadataService } = require(`${MODULE_PATH_BASE}/engine/metadata-modules/object-metadata/object-metadata.service`);
  const { FieldMetadataService } = require(`${MODULE_PATH_BASE}/engine/metadata-modules/field-metadata/services/field-metadata.service`);
  const { ViewService } = require(`${MODULE_PATH_BASE}/engine/metadata-modules/view/services/view.service`);
  const { WorkspaceCacheService } = require(`${MODULE_PATH_BASE}/engine/workspace-cache/services/workspace-cache.service`);

  const objectMetadataService = app.get(ObjectMetadataService);
  const fieldMetadataService = app.get(FieldMetadataService);
  const viewService = app.get(ViewService);
  const workspaceCacheService = app.get(WorkspaceCacheService);

  const c = new Client({ connectionString: getPgConnectionString() });
  await c.connect();

  try {
    const wsQuery = targetWorkspaceId
      ? `SELECT id, "displayName", "databaseSchema" FROM core.workspace WHERE id = $1`
      : `SELECT id, "displayName", "databaseSchema" FROM core.workspace WHERE "deletedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1`;
    const wsRes = targetWorkspaceId ? await c.query(wsQuery, [targetWorkspaceId]) : await c.query(wsQuery);
    if (wsRes.rows.length === 0) {
      throw new Error('No active target workspace found for Other CRM provisioning');
    }

    const ws = wsRes.rows[0];
    const wsId = ws.id;
    const schema = ws.databaseSchema;

    console.log('=========================================================================');
    console.log(`OTHER / GENERAL CRM PROVISIONER - Workspace: "${ws.displayName}" (${wsId}) [${schema}]`);
    console.log('=========================================================================');

    const getObjectByName = async (nameSingular) => {
      const res = await c.query(
        `SELECT id, "nameSingular", "namePlural", "labelSingular", "labelPlural", "targetTableName"
         FROM core."objectMetadata"
         WHERE "workspaceId" = $1 AND "nameSingular" = $2`,
        [wsId, nameSingular],
      );
      return res.rows[0] || null;
    };

    const getFieldByName = async (objectMetadataId, name) => {
      const res = await c.query(
        `SELECT id, name, label, type
         FROM core."fieldMetadata"
         WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND name = $3`,
        [wsId, objectMetadataId, name],
      );
      return res.rows[0] || null;
    };

    const ensureObject = async (def) => {
      let existing = await getObjectByName(def.nameSingular);
      if (existing) {
        console.log(`  [exists] Object ${def.nameSingular} (${existing.id})`);
        await c.query(
          `UPDATE core."objectMetadata"
           SET "isActive" = true, "isUICreatable" = true, "isUIEditable" = true, "isUIReadOnly" = false,
               "labelSingular" = $1, "labelPlural" = $2, icon = $3, color = $4, description = $5, "updatedAt" = NOW()
           WHERE id = $6`,
          [def.labelSingular, def.labelPlural, def.icon, def.color, def.description, existing.id],
        );
      } else {
        console.log(`  [create] Creating custom object ${def.nameSingular} (${def.labelPlural})...`);
        await objectMetadataService.createOneObject({
          workspaceId: wsId,
          createObjectInput: {
            nameSingular: def.nameSingular,
            namePlural: def.namePlural,
            labelSingular: def.labelSingular,
            labelPlural: def.labelPlural,
            description: def.description,
            icon: def.icon,
            color: def.color,
            isLabelSyncedWithName: false,
          },
        });
        existing = await getObjectByName(def.nameSingular);
        if (!existing) {
          throw new Error(`Failed to create object ${def.nameSingular}`);
        }
        console.log(`  [ok] Created object ${def.nameSingular} (${existing.id})`);
      }

      if (def.nameFieldLabel) {
        const nameField = await getFieldByName(existing.id, 'name');
        if (nameField && nameField.label !== def.nameFieldLabel) {
          await fieldMetadataService.updateOneField({
            workspaceId: wsId,
            updateFieldInput: {
              id: nameField.id,
              label: def.nameFieldLabel,
              description: def.nameFieldDescription || `${def.nameFieldLabel} identifier`,
              isLabelSyncedWithName: false,
            },
          });
          console.log(`    [ok] Relabeled ${def.nameSingular}.name -> "${def.nameFieldLabel}"`);
        }
      }

      return existing;
    };

    const pendingScalarFields = [];
    const pendingRelationFields = [];

    const ensureField = async (objectMetadataId, objectName, fieldDef) => {
      const existing = await getFieldByName(objectMetadataId, fieldDef.name);
      if (existing) {
        return existing;
      }
      const createFieldInput = {
        objectMetadataId,
        name: fieldDef.name,
        label: fieldDef.label,
        type: fieldDef.type,
        description: fieldDef.description || '',
        icon: fieldDef.icon || 'IconList',
        isNullable: fieldDef.isNullable !== undefined ? fieldDef.isNullable : true,
        isUnique: fieldDef.isUnique === true,
        isLabelSyncedWithName: false,
      };
      if (fieldDef.options) createFieldInput.options = fieldDef.options;
      if (fieldDef.settings) createFieldInput.settings = fieldDef.settings;
      if (fieldDef.relationCreationPayload) {
        createFieldInput.relationCreationPayload = fieldDef.relationCreationPayload;
        pendingRelationFields.push({ objectName, fieldName: fieldDef.name, input: createFieldInput });
      } else {
        pendingScalarFields.push({ objectName, fieldName: fieldDef.name, input: createFieldInput });
      }
      return null;
    };

    const flushPendingFields = async () => {
      if (pendingScalarFields.length > 0) {
        console.log(`  [batch] Creating ${pendingScalarFields.length} scalar/select/currency/date fields in 1 migration...`);
        try {
          await fieldMetadataService.createManyFields({
            workspaceId: wsId,
            createFieldInputs: pendingScalarFields.map((f) => f.input),
          });
        } catch (e) {
          const details = e?.failedWorkspaceMigrationBuildResult?.report ? JSON.stringify(e.failedWorkspaceMigrationBuildResult.report) : e.message;
          throw new Error('Batch scalar fields failed: ' + details);
        }
        pendingScalarFields.length = 0;
      }
      if (pendingRelationFields.length > 0) {
        console.log(`  [batch] Creating ${pendingRelationFields.length} database-backed relation fields in 1 migration...`);
        try {
          await fieldMetadataService.createManyFields({
            workspaceId: wsId,
            createFieldInputs: pendingRelationFields.map((f) => f.input),
          });
        } catch (e) {
          const details = e?.failedWorkspaceMigrationBuildResult?.report ? JSON.stringify(e.failedWorkspaceMigrationBuildResult.report) : e.message;
          throw new Error('Batch relation fields failed: ' + details);
        }
        pendingRelationFields.length = 0;
      }
    };

    // =========================================================================
    // STEP 1: CONFIGURE STANDARD CRM OBJECTS
    // =========================================================================
    console.log('\n[1/6] Configuring Standard CRM objects (Leads, Opportunities, Contacts, Companies, Tasks)...');

    const noteObj = await getObjectByName('note');
    if (noteObj) {
      await c.query(
        `UPDATE core."objectMetadata"
         SET "labelSingular" = 'Lead', "labelPlural" = 'Leads', icon = 'IconUserSearch', color = 'sky', "isActive" = true, "updatedAt" = NOW()
         WHERE id = $1`,
        [noteObj.id],
      );
    }

    const oppObj = await getObjectByName('opportunity');
    if (oppObj) {
      await c.query(
        `UPDATE core."objectMetadata"
         SET "labelSingular" = 'Opportunity', "labelPlural" = 'Opportunities', icon = 'IconTarget', color = 'orange', "isActive" = true, "updatedAt" = NOW()
         WHERE id = $1`,
        [oppObj.id],
      );
    }

    const personObj = await getObjectByName('person');
    if (personObj) {
      await c.query(
        `UPDATE core."objectMetadata"
         SET "labelSingular" = 'Contact', "labelPlural" = 'Contacts', icon = 'IconUser', color = 'teal', "isActive" = true, "updatedAt" = NOW()
         WHERE id = $1`,
        [personObj.id],
      );
    }

    const companyObj = await getObjectByName('company');
    if (companyObj) {
      await c.query(
        `UPDATE core."objectMetadata"
         SET "labelSingular" = 'Company', "labelPlural" = 'Companies', icon = 'IconBuildingSkyscraper', color = 'blue', "isActive" = true, "updatedAt" = NOW()
         WHERE id = $1`,
        [companyObj.id],
      );
    }

    const taskObj = await getObjectByName('task');
    if (taskObj) {
      await c.query(
        `UPDATE core."objectMetadata"
         SET "labelSingular" = 'Task', "labelPlural" = 'Tasks', icon = 'IconChecklist', color = 'purple', "isActive" = true, "updatedAt" = NOW()
         WHERE id = $1`,
        [taskObj.id],
      );
    }

    // Ensure Workflows objects are active
    await c.query(
      `UPDATE core."objectMetadata"
       SET "isActive" = true, "updatedAt" = NOW()
       WHERE "workspaceId" = $1 AND "nameSingular" IN ('workflow', 'workflowRun', 'workflowVersion')`,
      [wsId],
    );

    // Disable unwanted objects from other industries if present
    await c.query(
      `UPDATE core."objectMetadata"
       SET "isActive" = false, "updatedAt" = NOW()
       WHERE "workspaceId" = $1 AND "nameSingular" IN (
         'patient', 'doctor', 'appointment', 'department', 'medicalRecord',
         'rawMaterial', 'productionOrder', 'supplier', 'inventoryItem', 'qualityControl', 'billOfMaterial', 'supplierMaterial',
         'propertyListing', 'buyerLead', 'siteVisit', 'deal', 'realEstateAgent'
       )`,
      [wsId],
    );

    // =========================================================================
    // STEP 2: CREATE CUSTOM OBJECTS (Product, Invoice, Meeting, Ticket, Campaign)
    // =========================================================================
    console.log('\n[2/6] Creating custom Other CRM objects (Product, Invoice, Meeting, Ticket, Campaign)...');

    const productObj = await ensureObject({
      nameSingular: 'product',
      namePlural: 'products',
      labelSingular: 'Product',
      labelPlural: 'Products',
      description: 'Products and services catalog',
      icon: 'IconPackage',
      color: 'indigo',
      nameFieldLabel: 'Product Name',
      nameFieldDescription: 'Name of the product or service',
    });

    const invoiceObj = await ensureObject({
      nameSingular: 'invoice',
      namePlural: 'invoices',
      labelSingular: 'Invoice',
      labelPlural: 'Invoices',
      description: 'Client invoices, billing, and payment tracking',
      icon: 'IconReceipt',
      color: 'green',
      nameFieldLabel: 'Invoice Number',
      nameFieldDescription: 'Unique invoice identifier (e.g. INV-2026-101)',
    });

    const meetingObj = await ensureObject({
      nameSingular: 'meeting',
      namePlural: 'meetings',
      labelSingular: 'Meeting',
      labelPlural: 'Meetings',
      description: 'Client meetings, product demos, discovery calls, and reviews',
      icon: 'IconCalendarEvent',
      color: 'purple',
      nameFieldLabel: 'Meeting Title',
      nameFieldDescription: 'Subject or title of the meeting',
    });

    const ticketObj = await ensureObject({
      nameSingular: 'ticket',
      namePlural: 'tickets',
      labelSingular: 'Ticket',
      labelPlural: 'Tickets',
      description: 'Customer support tickets, technical inquiries, and service requests',
      icon: 'IconLifebuoy',
      color: 'red',
      nameFieldLabel: 'Ticket ID',
      nameFieldDescription: 'Unique ticket reference (e.g. TIK-1001)',
    });

    const campaignObj = await ensureObject({
      nameSingular: 'marketingCampaign',
      namePlural: 'marketingCampaigns',
      labelSingular: 'Campaign',
      labelPlural: 'Campaigns',
      description: 'Marketing campaigns, lead generation, events, and promotions',
      icon: 'IconSpeakerphone',
      color: 'amber',
      nameFieldLabel: 'Campaign Name',
      nameFieldDescription: 'Name of the marketing campaign or initiative',
    });

    // =========================================================================
    // STEP 3: DEFINE FIELDS & RELATIONS FOR ALL CUSTOM OBJECTS
    // =========================================================================
    console.log('\n[3/6] Defining fields and relationships...');

    // --- 1. PRODUCT FIELDS ---
    await ensureField(productObj.id, 'product', {
      name: 'productCode',
      label: 'SKU / Code',
      type: 'TEXT',
      icon: 'IconBarcode',
      description: 'Unique product SKU or service code',
      isUnique: true,
    });
    await ensureField(productObj.id, 'product', {
      name: 'category',
      label: 'Category',
      type: 'SELECT',
      icon: 'IconCategory',
      description: 'Product or service category',
      options: [
        { value: 'SOFTWARE', label: 'Software & SaaS', color: 'blue', position: 0 },
        { value: 'HARDWARE', label: 'Hardware & Devices', color: 'orange', position: 1 },
        { value: 'SUBSCRIPTION', label: 'Recurring Subscription', color: 'green', position: 2 },
        { value: 'CONSULTING', label: 'Consulting & Advisory', color: 'purple', position: 3 },
        { value: 'SERVICES', label: 'Professional Services', color: 'turquoise', position: 4 },
        { value: 'SUPPORT', label: 'Support & Maintenance', color: 'sky', position: 5 },
      ],
    });
    await ensureField(productObj.id, 'product', {
      name: 'unitPrice',
      label: 'Unit Price',
      type: 'CURRENCY',
      icon: 'IconCurrencyDollar',
      description: 'Standard selling price',
    });
    await ensureField(productObj.id, 'product', {
      name: 'standardCost',
      label: 'Standard Cost',
      type: 'CURRENCY',
      icon: 'IconCoin',
      description: 'Internal cost or delivery expense',
    });
    await ensureField(productObj.id, 'product', {
      name: 'status',
      label: 'Status',
      type: 'SELECT',
      icon: 'IconProgressCheck',
      description: 'Product lifecycle status',
      options: [
        { value: 'ACTIVE', label: 'Active', color: 'green', position: 0 },
        { value: 'INACTIVE', label: 'Inactive', color: 'gray', position: 1 },
        { value: 'DRAFT', label: 'Draft', color: 'yellow', position: 2 },
      ],
    });
    await ensureField(productObj.id, 'product', {
      name: 'description',
      label: 'Description',
      type: 'TEXT',
      icon: 'IconFileDescription',
      description: 'Detailed specifications and product description',
    });

    // --- 2. INVOICE FIELDS ---
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'subject',
      label: 'Invoice Subject',
      type: 'TEXT',
      icon: 'IconFileText',
      description: 'Brief description or billing subject',
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'company',
      label: 'Client Company',
      type: 'RELATION',
      icon: 'IconBuildingSkyscraper',
      description: 'Billed client company',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: companyObj.id,
        targetFieldLabel: 'Invoices',
        targetFieldIcon: 'IconReceipt',
      },
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'opportunity',
      label: 'Related Opportunity',
      type: 'RELATION',
      icon: 'IconTarget',
      description: 'Sales deal linked to this invoice',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: oppObj.id,
        targetFieldLabel: 'Invoices',
        targetFieldIcon: 'IconReceipt',
      },
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'totalAmount',
      label: 'Total Amount',
      type: 'CURRENCY',
      icon: 'IconCurrencyDollar',
      description: 'Total invoiced billing amount',
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'issueDate',
      label: 'Issue Date',
      type: 'DATE',
      icon: 'IconCalendar',
      description: 'Date invoice was issued to client',
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'dueDate',
      label: 'Due Date',
      type: 'DATE',
      icon: 'IconCalendarDue',
      description: 'Payment due date',
    });
    const invoiceStatusField = await ensureField(invoiceObj.id, 'invoice', {
      name: 'status',
      label: 'Payment Status',
      type: 'SELECT',
      icon: 'IconProgressCheck',
      description: 'Current status of invoice payment',
      options: [
        { value: 'DRAFT', label: 'Draft', color: 'gray', position: 0 },
        { value: 'SENT', label: 'Sent', color: 'blue', position: 1 },
        { value: 'PAID', label: 'Paid', color: 'green', position: 2 },
        { value: 'OVERDUE', label: 'Overdue', color: 'red', position: 3 },
        { value: 'CANCELLED', label: 'Cancelled', color: 'orange', position: 4 },
      ],
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'paymentMethod',
      label: 'Payment Method',
      type: 'SELECT',
      icon: 'IconCreditCard',
      description: 'Method of payment',
      options: [
        { value: 'BANK_TRANSFER', label: 'Bank Transfer / Wire', color: 'blue', position: 0 },
        { value: 'CREDIT_CARD', label: 'Credit Card', color: 'purple', position: 1 },
        { value: 'ACH', label: 'ACH Direct Debit', color: 'green', position: 2 },
        { value: 'PAYPAL', label: 'PayPal', color: 'sky', position: 3 },
        { value: 'CHECK', label: 'Corporate Check', color: 'orange', position: 4 },
      ],
    });
    await ensureField(invoiceObj.id, 'invoice', {
      name: 'notes',
      label: 'Billing Notes',
      type: 'TEXT',
      icon: 'IconNotes',
      description: 'Payment terms, bank details, or internal memos',
    });

    // --- 3. MEETING FIELDS ---
    await ensureField(meetingObj.id, 'meeting', {
      name: 'contact',
      label: 'Contact',
      type: 'RELATION',
      icon: 'IconUser',
      description: 'Primary customer or prospect contact attending',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: personObj.id,
        targetFieldLabel: 'Meetings',
        targetFieldIcon: 'IconCalendarEvent',
      },
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'company',
      label: 'Company',
      type: 'RELATION',
      icon: 'IconBuildingSkyscraper',
      description: 'Associated company account',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: companyObj.id,
        targetFieldLabel: 'Meetings',
        targetFieldIcon: 'IconCalendarEvent',
      },
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'meetingDate',
      label: 'Meeting Date & Time',
      type: 'DATE_TIME',
      icon: 'IconCalendar',
      description: 'Scheduled meeting start time',
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'durationMinutes',
      label: 'Duration (Min)',
      type: 'NUMBER',
      icon: 'IconClock',
      description: 'Meeting duration in minutes',
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'meetingType',
      label: 'Meeting Type',
      type: 'SELECT',
      icon: 'IconTag',
      description: 'Classification of meeting',
      options: [
        { value: 'DISCOVERY', label: 'Discovery Call', color: 'blue', position: 0 },
        { value: 'PRODUCT_DEMO', label: 'Product Demo', color: 'purple', position: 1 },
        { value: 'NEGOTIATION', label: 'Contract & Pricing', color: 'orange', position: 2 },
        { value: 'QBR', label: 'Quarterly Business Review', color: 'green', position: 3 },
        { value: 'SUPPORT', label: 'Technical Review', color: 'sky', position: 4 },
        { value: 'CHECK_IN', label: 'Relationship Check-in', color: 'yellow', position: 5 },
      ],
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'status',
      label: 'Status',
      type: 'SELECT',
      icon: 'IconProgressCheck',
      description: 'Meeting attendance status',
      options: [
        { value: 'SCHEDULED', label: 'Scheduled', color: 'blue', position: 0 },
        { value: 'COMPLETED', label: 'Completed', color: 'green', position: 1 },
        { value: 'RESCHEDULED', label: 'Rescheduled', color: 'yellow', position: 2 },
        { value: 'CANCELLED', label: 'Cancelled', color: 'red', position: 3 },
      ],
    });
    await ensureField(meetingObj.id, 'meeting', {
      name: 'meetingNotes',
      label: 'Meeting Notes & Outcomes',
      type: 'TEXT',
      icon: 'IconNotes',
      description: 'Detailed agenda notes, decisions made, and follow-up items',
    });

    // --- 4. TICKET FIELDS ---
    await ensureField(ticketObj.id, 'ticket', {
      name: 'subject',
      label: 'Ticket Subject',
      type: 'TEXT',
      icon: 'IconFileDescription',
      description: 'Summary of customer issue or request',
    });
    await ensureField(ticketObj.id, 'ticket', {
      name: 'contact',
      label: 'Requester Contact',
      type: 'RELATION',
      icon: 'IconUser',
      description: 'Customer point of contact who raised the ticket',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: personObj.id,
        targetFieldLabel: 'Support Tickets',
        targetFieldIcon: 'IconLifebuoy',
      },
    });
    await ensureField(ticketObj.id, 'ticket', {
      name: 'company',
      label: 'Client Company',
      type: 'RELATION',
      icon: 'IconBuildingSkyscraper',
      description: 'Account linked to support request',
      relationCreationPayload: {
        type: 'MANY_TO_ONE',
        targetObjectMetadataId: companyObj.id,
        targetFieldLabel: 'Support Tickets',
        targetFieldIcon: 'IconLifebuoy',
      },
    });
    await ensureField(ticketObj.id, 'ticket', {
      name: 'priority',
      label: 'Priority',
      type: 'SELECT',
      icon: 'IconAlertCircle',
      description: 'Urgency level of ticket',
      options: [
        { value: 'LOW', label: 'Low', color: 'gray', position: 0 },
        { value: 'MEDIUM', label: 'Medium', color: 'blue', position: 1 },
        { value: 'HIGH', label: 'High', color: 'orange', position: 2 },
        { value: 'URGENT', label: 'Urgent (P1)', color: 'red', position: 3 },
      ],
    });
    const ticketStatusField = await ensureField(ticketObj.id, 'ticket', {
      name: 'status',
      label: 'Ticket Status',
      type: 'SELECT',
      icon: 'IconProgressCheck',
      description: 'Support workflow pipeline stage',
      options: [
        { value: 'NEW', label: 'New', color: 'sky', position: 0 },
        { value: 'OPEN', label: 'Open', color: 'blue', position: 1 },
        { value: 'IN_PROGRESS', label: 'In Progress', color: 'purple', position: 2 },
        { value: 'WAITING_ON_CUSTOMER', label: 'Waiting on Customer', color: 'yellow', position: 3 },
        { value: 'RESOLVED', label: 'Resolved', color: 'green', position: 4 },
        { value: 'CLOSED', label: 'Closed', color: 'gray', position: 5 },
      ],
    });
    await ensureField(ticketObj.id, 'ticket', {
      name: 'category',
      label: 'Category',
      type: 'SELECT',
      icon: 'IconCategory',
      description: 'Support category',
      options: [
        { value: 'TECHNICAL', label: 'Technical Issue', color: 'red', position: 0 },
        { value: 'BILLING', label: 'Billing & Invoice', color: 'green', position: 1 },
        { value: 'FEATURE_REQUEST', label: 'Feature Request', color: 'purple', position: 2 },
        { value: 'INTEGRATION', label: 'API & Integration', color: 'orange', position: 3 },
        { value: 'ONBOARDING', label: 'User Onboarding', color: 'blue', position: 4 },
        { value: 'GENERAL', label: 'General Inquiry', color: 'sky', position: 5 },
      ],
    });
    await ensureField(ticketObj.id, 'ticket', {
      name: 'resolutionNotes',
      label: 'Resolution Notes',
      type: 'TEXT',
      icon: 'IconCheck',
      description: 'Root cause analysis and corrective resolution steps',
    });

    // --- 5. CAMPAIGN FIELDS ---
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'campaignType',
      label: 'Campaign Type',
      type: 'SELECT',
      icon: 'IconSpeakerphone',
      description: 'Marketing channel or campaign format',
      options: [
        { value: 'EMAIL_NEWSLETTER', label: 'Email Newsletter', color: 'blue', position: 0 },
        { value: 'WEBINAR', label: 'Live Webinar', color: 'purple', position: 1 },
        { value: 'GOOGLE_SEARCH_ADS', label: 'Google Search Ads', color: 'green', position: 2 },
        { value: 'LINKEDIN_OUTREACH', label: 'LinkedIn Outreach', color: 'sky', position: 3 },
        { value: 'TRADE_SHOW', label: 'Industry Conference', color: 'orange', position: 4 },
        { value: 'CONTENT_MARKETING', label: 'Content & SEO', color: 'yellow', position: 5 },
      ],
    });
    const campaignStatusField = await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'status',
      label: 'Campaign Status',
      type: 'SELECT',
      icon: 'IconProgressCheck',
      description: 'Execution stage of the campaign',
      options: [
        { value: 'PLANNING', label: 'Planning', color: 'yellow', position: 0 },
        { value: 'ACTIVE', label: 'Active', color: 'green', position: 1 },
        { value: 'COMPLETED', label: 'Completed', color: 'blue', position: 2 },
        { value: 'PAUSED', label: 'Paused', color: 'gray', position: 3 },
      ],
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'budget',
      label: 'Campaign Budget',
      type: 'CURRENCY',
      icon: 'IconCurrencyDollar',
      description: 'Allocated marketing spend',
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'expectedRevenue',
      label: 'Expected Revenue',
      type: 'CURRENCY',
      icon: 'IconCoin',
      description: 'Target pipeline revenue generated',
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'startDate',
      label: 'Start Date',
      type: 'DATE',
      icon: 'IconCalendar',
      description: 'Launch date of campaign',
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'endDate',
      label: 'End Date',
      type: 'DATE',
      icon: 'IconCalendarDue',
      description: 'Campaign conclusion date',
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'targetAudience',
      label: 'Target Audience',
      type: 'TEXT',
      icon: 'IconUsers',
      description: 'Target buyer personas, industry vertical, and company tier',
    });
    await ensureField(campaignObj.id, 'marketingCampaign', {
      name: 'description',
      label: 'Campaign Objectives',
      type: 'TEXT',
      icon: 'IconFileDescription',
      description: 'Core messaging, conversion goals, and KPI targets',
    });

    // Flush all fields into the database
    await flushPendingFields();

    // =========================================================================
    // STEP 4: CONFIGURE VIEWS, KANBANS, AND COLUMNS FOR ALL MODULES
    // =========================================================================
    console.log('\n[4/6] Configuring Views, Kanbans, and Column layouts...');

    const appRes = await c.query(`SELECT id FROM core.application WHERE "workspaceId" = $1 AND name = 'Custom' LIMIT 1`, [wsId]);
    const customAppId = appRes.rows[0]?.id || (await c.query(`SELECT id FROM core.application WHERE "workspaceId" = $1 LIMIT 1`, [wsId])).rows[0]?.id;

    // A. Opportunity Views (Kanban & Table)
    if (oppObj) {
      const enumStages = ['NEW', 'CONTACTED', 'MEETING', 'PROPOSAL', 'NEGOTIATION', 'CLOSED_WON', 'CLOSED_LOST'];
      for (const stageVal of enumStages) {
        try {
          await c.query(`ALTER TYPE ${schema}.opportunity_stage_enum ADD VALUE IF NOT EXISTS '${stageVal}'`);
        } catch (e) {}
      }

      const oppStageField = await getFieldByName(oppObj.id, 'stage');
      if (oppStageField) {
        await c.query(
          `UPDATE core."fieldMetadata"
           SET options = '[
             {"id": "60606060-0001-4afd-9c39-d2063097587a", "color": "sky", "label": "New", "value": "NEW", "position": 0},
             {"id": "60606060-0002-4671-ac32-26d304dacb6e", "color": "blue", "label": "Contacted", "value": "CONTACTED", "position": 1},
             {"id": "60606060-0003-4acc-b5ca-f6531a8ecb4a", "color": "yellow", "label": "Meeting Scheduled", "value": "MEETING", "position": 2},
             {"id": "60606060-0004-4f6b-91bc-f413e9b2f654", "color": "purple", "label": "Proposal Sent", "value": "PROPOSAL", "position": 3},
             {"id": "60606060-0005-4a6f-a8b2-774bbad21104", "color": "orange", "label": "Negotiation", "value": "NEGOTIATION", "position": 4},
             {"id": "60606060-0006-4a6f-a8b2-774bbad21105", "color": "green", "label": "Closed Won", "value": "CLOSED_WON", "position": 5},
             {"id": "60606060-0007-4a6f-a8b2-774bbad21106", "color": "red", "label": "Closed Lost", "value": "CLOSED_LOST", "position": 6}
           ]'::jsonb
           WHERE id = $1`,
          [oppStageField.id],
        );
      }

      const salesStages = [
        { value: 'NEW', label: 'New', color: 'sky' },
        { value: 'CONTACTED', label: 'Contacted', color: 'blue' },
        { value: 'MEETING', label: 'Meeting Scheduled', color: 'yellow' },
        { value: 'PROPOSAL', label: 'Proposal Sent', color: 'purple' },
        { value: 'NEGOTIATION', label: 'Negotiation', color: 'orange' },
        { value: 'CLOSED_WON', label: 'Closed Won', color: 'green' },
        { value: 'CLOSED_LOST', label: 'Closed Lost', color: 'red' },
      ];

      // Ensure Kanban View exists
      let oppKanban = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'KANBAN' LIMIT 1`, [wsId, oppObj.id]);
      let oppKanbanId;
      if (oppKanban.rows.length === 0) {
        await viewService.createOne({
          workspaceId: wsId,
          createViewInput: {
            name: 'Sales Pipeline',
            objectMetadataId: oppObj.id,
            type: 'KANBAN',
            icon: 'IconTarget',
            position: 1,
            visibility: 'WORKSPACE',
            mainGroupByFieldMetadataId: oppStageField?.id,
          },
        });
        const createdOppK = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'KANBAN' LIMIT 1`, [wsId, oppObj.id]);
        oppKanbanId = createdOppK.rows[0]?.id;
      } else {
        oppKanbanId = oppKanban.rows[0].id;
        await c.query(`UPDATE core.view SET name = 'Sales Pipeline', icon = 'IconTarget', "mainGroupByFieldMetadataId" = $1 WHERE id = $2`, [oppStageField?.id, oppKanbanId]);
      }

      // Populate viewGroups for Sales Pipeline Kanban
      await c.query(`DELETE FROM core."viewGroup" WHERE "viewId" = $1`, [oppKanbanId]);
      for (let i = 0; i < salesStages.length; i++) {
        await c.query(
          `INSERT INTO core."viewGroup" (id, "universalIdentifier", "viewId", "fieldValue", "isVisible", position, "workspaceId", "applicationId", "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, true, $3, $4, $5, NOW(), NOW())`,
          [oppKanbanId, salesStages[i].value, i, wsId, customAppId],
        );
      }

      // Opportunity Table View
      const oppTableRes = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'TABLE' LIMIT 1`, [wsId, oppObj.id]);
      if (oppTableRes.rows.length > 0) {
        await c.query(`UPDATE core.view SET name = 'All Opportunities', icon = 'IconTarget' WHERE id = $1`, [oppTableRes.rows[0].id]);
      }
    }

    // B. Helper to configure Kanban View & groups
    const ensureKanbanWithStages = async (objId, viewName, icon, groupField, stages) => {
      if (!groupField) return;
      let kv = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'KANBAN' LIMIT 1`, [wsId, objId]);
      let viewId;
      if (kv.rows.length === 0) {
        await viewService.createOne({
          workspaceId: wsId,
          createViewInput: {
            name: viewName,
            objectMetadataId: objId,
            type: 'KANBAN',
            icon,
            position: 1,
            visibility: 'WORKSPACE',
            mainGroupByFieldMetadataId: groupField.id,
          },
        });
        const createdKv = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'KANBAN' LIMIT 1`, [wsId, objId]);
        viewId = createdKv.rows[0]?.id;
      } else {
        viewId = kv.rows[0].id;
        await c.query(`UPDATE core.view SET name = $1, icon = $2, "mainGroupByFieldMetadataId" = $3 WHERE id = $4`, [viewName, icon, groupField.id, viewId]);
      }

      await c.query(`DELETE FROM core."viewGroup" WHERE "viewId" = $1`, [viewId]);
      for (let i = 0; i < stages.length; i++) {
        await c.query(
          `INSERT INTO core."viewGroup" (id, "universalIdentifier", "viewId", "fieldValue", "isVisible", position, "workspaceId", "applicationId", "createdAt", "updatedAt")
           VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, true, $3, $4, $5, NOW(), NOW())`,
          [viewId, stages[i], i, wsId, customAppId],
        );
      }
    };

    const resolvedInvoiceStatusField = await getFieldByName(invoiceObj.id, 'status');
    await ensureKanbanWithStages(invoiceObj.id, 'Invoice Pipeline', 'IconReceipt', resolvedInvoiceStatusField, ['DRAFT', 'SENT', 'PAID', 'OVERDUE', 'CANCELLED']);

    const resolvedTicketStatusField = await getFieldByName(ticketObj.id, 'status');
    await ensureKanbanWithStages(ticketObj.id, 'Ticket Support Pipeline', 'IconLifebuoy', resolvedTicketStatusField, ['NEW', 'OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED']);

    const resolvedCampaignStatusField = await getFieldByName(campaignObj.id, 'status');
    await ensureKanbanWithStages(campaignObj.id, 'Campaign Pipeline', 'IconSpeakerphone', resolvedCampaignStatusField, ['PLANNING', 'ACTIVE', 'COMPLETED', 'PAUSED']);

    const populateKanbanFields = async (objId, viewName, fieldNames) => {
      const vRes = await c.query(`SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'KANBAN' AND name = $3 LIMIT 1`, [wsId, objId, viewName]);
      if (vRes.rows.length === 0) return;
      const viewId = vRes.rows[0].id;
      const fRes = await c.query(`SELECT id, name FROM core."fieldMetadata" WHERE "workspaceId" = $1 AND "objectMetadataId" = $2`, [wsId, objId]);
      const fMap = {};
      fRes.rows.forEach((r) => { fMap[r.name] = r.id; });
      await c.query(`DELETE FROM core."viewField" WHERE "viewId" = $1`, [viewId]);
      for (let i = 0; i < fieldNames.length; i++) {
        const fId = fMap[fieldNames[i]];
        if (fId) {
          await c.query(
            `INSERT INTO core."viewField" (id, "universalIdentifier", "viewId", "fieldMetadataId", position, "isVisible", "isActive", size, "workspaceId", "applicationId", "createdAt", "updatedAt")
             VALUES (gen_random_uuid(), gen_random_uuid(), $1, $2, $3, true, true, 160, $4, $5, NOW(), NOW())`,
            [viewId, fId, i, wsId, customAppId],
          );
        }
      }
    };

    if (oppObj) await populateKanbanFields(oppObj.id, 'Sales Pipeline', ['name', 'amount', 'closeDate', 'company', 'pointOfContact']);
    await populateKanbanFields(invoiceObj.id, 'Invoice Pipeline', ['name', 'subject', 'company', 'totalAmount', 'dueDate']);
    await populateKanbanFields(ticketObj.id, 'Ticket Support Pipeline', ['name', 'subject', 'company', 'priority', 'category']);
    await populateKanbanFields(campaignObj.id, 'Campaign Pipeline', ['name', 'campaignType', 'budget', 'expectedRevenue', 'endDate']);

    // C. Setup Table View Columns for ALL 10 Modules
    const moduleColumns = [
      {
        objId: noteObj.id,
        viewName: 'All Leads',
        fields: ['title', 'bodyV2', 'noteTargets', 'createdAt'],
      },
      {
        objId: oppObj.id,
        viewName: 'All Opportunities',
        fields: ['name', 'amount', 'stage', 'closeDate', 'company', 'pointOfContact', 'owner'],
      },
      {
        objId: personObj.id,
        viewName: 'All Contacts',
        fields: ['name', 'emails', 'phones', 'jobTitle', 'company', 'linkedinLink'],
      },
      {
        objId: companyObj.id,
        viewName: 'All Companies',
        fields: ['name', 'domainName', 'annualRevenue', 'address', 'linkedinLink', 'accountOwner'],
      },
      {
        objId: productObj.id,
        viewName: 'All Products',
        fields: ['name', 'productCode', 'category', 'unitPrice', 'standardCost', 'status', 'description'],
      },
      {
        objId: invoiceObj.id,
        viewName: 'All Invoices',
        fields: ['name', 'subject', 'company', 'opportunity', 'totalAmount', 'issueDate', 'dueDate', 'status', 'paymentMethod'],
      },
      {
        objId: meetingObj.id,
        viewName: 'All Meetings',
        fields: ['name', 'contact', 'company', 'meetingDate', 'durationMinutes', 'meetingType', 'status', 'meetingNotes'],
      },
      {
        objId: ticketObj.id,
        viewName: 'All Support Tickets',
        fields: ['name', 'subject', 'contact', 'company', 'priority', 'status', 'category', 'resolutionNotes'],
      },
      {
        objId: campaignObj.id,
        viewName: 'All Campaigns',
        fields: ['name', 'campaignType', 'status', 'budget', 'expectedRevenue', 'startDate', 'endDate', 'targetAudience'],
      },
      {
        objId: taskObj.id,
        viewName: 'All Tasks',
        fields: ['title', 'status', 'dueAt', 'assignee', 'bodyV2', 'taskTargets'],
      },
    ];

    for (const cfg of moduleColumns) {
      const fRes = await c.query(
        `SELECT id, name FROM core."fieldMetadata" WHERE "workspaceId" = $1 AND "objectMetadataId" = $2`,
        [wsId, cfg.objId],
      );
      const fMap = {};
      fRes.rows.forEach((r) => { fMap[r.name] = r.id; });

      const vRes = await c.query(
        `SELECT id FROM core.view WHERE "workspaceId" = $1 AND "objectMetadataId" = $2 AND type = 'TABLE' ORDER BY CASE WHEN key = 'INDEX' THEN 0 ELSE 1 END, position ASC LIMIT 1`,
        [wsId, cfg.objId],
      );
      if (vRes.rows.length > 0) {
        const viewId = vRes.rows[0].id;
        await c.query(`UPDATE core.view SET name = $1, "updatedAt" = NOW() WHERE id = $2`, [cfg.viewName, viewId]);
        await c.query(`DELETE FROM core."viewField" WHERE "viewId" = $1`, [viewId]);
        for (let i = 0; i < cfg.fields.length; i++) {
          const fId = fMap[cfg.fields[i]];
          if (fId) {
            await c.query(
              `INSERT INTO core."viewField" (
                 id, "universalIdentifier", "viewId", "fieldMetadataId", position, "isVisible", "isActive", size, "workspaceId", "applicationId", "createdAt", "updatedAt"
               ) VALUES (
                 gen_random_uuid(), gen_random_uuid(), $1, $2, $3, true, true, $4, $5, $6, NOW(), NOW()
               )`,
              [viewId, fId, i, i === 0 ? 220 : 160, wsId, customAppId],
            );
          }
        }
      }
    }

    // =========================================================================
    // STEP 5: SIDEBAR NAVIGATION (10 MODULES + WORKFLOWS)
    // =========================================================================
    console.log('\n[5/6] Setting up sidebar navigation (10 Business CRM Modules + Workflows)...');

    const navItems = [
      { objId: noteObj.id, name: 'Leads', icon: 'IconUserSearch', color: 'sky' },
      { objId: oppObj.id, name: 'Opportunities', icon: 'IconTarget', color: 'orange' },
      { objId: personObj.id, name: 'Contacts', icon: 'IconUser', color: 'teal' },
      { objId: companyObj.id, name: 'Companies', icon: 'IconBuildingSkyscraper', color: 'blue' },
      { objId: productObj.id, name: 'Products', icon: 'IconPackage', color: 'indigo' },
      { objId: invoiceObj.id, name: 'Invoices', icon: 'IconReceipt', color: 'green' },
      { objId: meetingObj.id, name: 'Meetings', icon: 'IconCalendarEvent', color: 'purple' },
      { objId: ticketObj.id, name: 'Tickets', icon: 'IconLifebuoy', color: 'red' },
      { objId: campaignObj.id, name: 'Campaigns', icon: 'IconSpeakerphone', color: 'amber' },
      { objId: taskObj.id, name: 'Tasks', icon: 'IconChecklist', color: 'purple' },
    ];

    // Wipe legacy or orphan navigation items for this workspace
    await c.query(`DELETE FROM core."navigationMenuItem" WHERE "workspaceId" = $1 AND "folderId" IS NULL AND type = 'OBJECT'`, [wsId]);

    for (let i = 0; i < navItems.length; i++) {
      const item = navItems[i];
      await c.query(
        `INSERT INTO core."navigationMenuItem" (
           id, "universalIdentifier", name, icon, color, position, type, "targetObjectMetadataId", "workspaceId", "applicationId", "createdAt", "updatedAt"
         ) VALUES (
           gen_random_uuid(), gen_random_uuid(), $1, $2, $3, $4, 'OBJECT', $5, $6, $7, NOW(), NOW()
         )`,
        [item.name, item.icon, item.color, i, item.objId, wsId, customAppId],
      );
    }

    // Workflows in sidebar at position 10
    const exWfFolder = await c.query(
      `SELECT id FROM core."navigationMenuItem" WHERE "workspaceId" = $1 AND type = 'FOLDER' AND name = 'Workflows'`,
      [wsId],
    );
    if (exWfFolder.rows.length > 0) {
      await c.query(`UPDATE core."navigationMenuItem" SET position = 10, "updatedAt" = NOW() WHERE id = $1`, [exWfFolder.rows[0].id]);
    } else {
      const wfIns = await c.query(
        `INSERT INTO core."navigationMenuItem" (
           id, "universalIdentifier", name, icon, color, position, type, "workspaceId", "applicationId", "createdAt", "updatedAt"
         ) VALUES (
           gen_random_uuid(), gen_random_uuid(), 'Workflows', 'IconSettingsAutomation', 'orange', 10, 'FOLDER', $1, $2, NOW(), NOW()
         ) RETURNING id`,
        [wsId, customAppId],
      );
      const wfFolderId = wfIns.rows[0].id;
      const wfObjs = await c.query(
        `SELECT id, "nameSingular" FROM core."objectMetadata" WHERE "workspaceId" = $1 AND "nameSingular" IN ('workflow', 'workflowRun', 'workflowVersion')`,
        [wsId],
      );
      const wfOrder = { workflow: 0, workflowRun: 1, workflowVersion: 2 };
      for (const wo of wfObjs.rows) {
        await c.query(
          `INSERT INTO core."navigationMenuItem" (
             id, "universalIdentifier", position, type, "folderId", "targetObjectMetadataId", "workspaceId", "applicationId", "createdAt", "updatedAt"
           ) VALUES (
             gen_random_uuid(), gen_random_uuid(), $1, 'OBJECT', $2, $3, $4, $5, NOW(), NOW()
           )`,
          [wfOrder[wo.nameSingular] ?? 0, wfFolderId, wo.id, wsId, customAppId],
        );
      }
    }

    // =========================================================================
    // STEP 6: SEED REALISTIC INTERCONNECTED DUMMY DATA ACROSS ALL 10 OBJECTS
    // =========================================================================
    console.log('\n[6/6] Seeding interconnected dummy data across all 10 modules...');

    // Resolve physical table names for custom objects
    const tableMap = {};
    for (const nameSingular of ['product', 'invoice', 'meeting', 'ticket', 'marketingCampaign']) {
      const tblRes = await c.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE $2 LIMIT 1`,
        [schema, `_${nameSingular}%`],
      );
      if (tblRes.rows.length > 0) {
        tableMap[nameSingular] = tblRes.rows[0].table_name;
        console.log(`  [table] ${nameSingular} -> ${schema}."${tableMap[nameSingular]}"`);
      }
    }

    const SYS_COLS = '"createdByName", "updatedByName", "createdBySource", "updatedBySource"';
    const SYS_VALS = "'System', 'System', 'MANUAL', 'MANUAL'";

    // Clear existing data cleanly in reverse dependency order
    if (tableMap.ticket) await c.query(`DELETE FROM ${schema}."${tableMap.ticket}"`);
    if (tableMap.meeting) await c.query(`DELETE FROM ${schema}."${tableMap.meeting}"`);
    if (tableMap.invoice) await c.query(`DELETE FROM ${schema}."${tableMap.invoice}"`);
    if (tableMap.marketingCampaign) await c.query(`DELETE FROM ${schema}."${tableMap.marketingCampaign}"`);
    if (tableMap.product) await c.query(`DELETE FROM ${schema}."${tableMap.product}"`);

    await c.query(`
      DELETE FROM ${schema}."timelineActivity";
      DELETE FROM ${schema}."taskTarget";
      DELETE FROM ${schema}."noteTarget";
      DELETE FROM ${schema}.task;
      DELETE FROM ${schema}.opportunity;
      DELETE FROM ${schema}.person;
      DELETE FROM ${schema}.company;
      DELETE FROM ${schema}.note;
    `);

    const wmRes = await c.query(`SELECT id FROM ${schema}."workspaceMember" WHERE "deletedAt" IS NULL ORDER BY "createdAt" ASC LIMIT 1`);
    const ownerMemberId = wmRes.rows[0]?.id || null;

    // 1. Companies (8)
    const sampleCompanies = [
      { id: '22222222-2001-4000-8000-000000000001', name: 'Stripe Payments Inc', domain: 'stripe.com', street: '510 Townsend St', city: 'San Francisco', state: 'CA', country: 'USA', post: '94103', rev: 14000000000 },
      { id: '22222222-2002-4000-8000-000000000002', name: 'Acme Global Enterprises', domain: 'acmeglobal.com', street: '350 Fifth Ave', city: 'New York', state: 'NY', country: 'USA', post: '10118', rev: 5200000000 },
      { id: '22222222-2003-4000-8000-000000000003', name: 'NovaTech AI Systems', domain: 'novatech.ai', street: '1100 Congress Ave', city: 'Austin', state: 'TX', country: 'USA', post: '78701', rev: 180000000 },
      { id: '22222222-2004-4000-8000-000000000004', name: 'Apex Logistics & Freight', domain: 'apexlogistics.com', street: '800 Michigan Ave', city: 'Chicago', state: 'IL', country: 'USA', post: '60611', rev: 890000000 },
      { id: '22222222-2005-4000-8000-000000000005', name: 'CloudScale Infrastructure', domain: 'cloudscale.io', street: '400 Pine St', city: 'Seattle', state: 'WA', country: 'USA', post: '98101', rev: 450000000 },
      { id: '22222222-2006-4000-8000-000000000006', name: 'Vanguard Health Tech', domain: 'vanguardhealth.org', street: '75 Cambridge Pkwy', city: 'Boston', state: 'MA', country: 'USA', post: '02142', rev: 1250000000 },
      { id: '22222222-2007-4000-8000-000000000007', name: 'CyberShield Security Labs', domain: 'cybershield.net', street: '1600 17th St', city: 'Denver', state: 'CO', country: 'USA', post: '80202', rev: 320000000 },
      { id: '22222222-2008-4000-8000-000000000008', name: 'Summit Digital Media Group', domain: 'summitmedia.com', street: '9000 Sunset Blvd', city: 'Los Angeles', state: 'CA', country: 'USA', post: '90069', rev: 95000000 },
    ];

    for (let i = 0; i < sampleCompanies.length; i++) {
      const cItem = sampleCompanies[i];
      await c.query(
        `INSERT INTO ${schema}.company (
           id, name, "domainNamePrimaryLinkLabel", "domainNamePrimaryLinkUrl",
           "linkedinLinkPrimaryLinkLabel", "linkedinLinkPrimaryLinkUrl",
           "addressAddressStreet1", "addressAddressCity", "addressAddressState", "addressAddressCountry", "addressAddressPostcode",
           "annualRevenueAmountMicros", "annualRevenueCurrencyCode", "accountOwnerId", position, ${SYS_COLS}, "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, 'https://' || $3, $2 || ' LinkedIn', 'https://linkedin.com/company/' || $3, $4, $5, $6, $7, $8, $9, 'USD', $10, $11, ${SYS_VALS}, NOW(), NOW())`,
        [cItem.id, cItem.name, cItem.domain, cItem.street, cItem.city, cItem.state, cItem.country, cItem.post, cItem.rev * 1000000, ownerMemberId, i],
      );
    }

    // 2. Contacts (person) (8)
    const sampleContacts = [
      { id: '33333333-2001-4000-8000-000000000001', first: 'Sarah', last: 'Jenkins', email: 'sarah.jenkins@stripe.com', phone: '4155550101', title: 'VP Engineering & Architecture', compId: sampleCompanies[0].id },
      { id: '33333333-2002-4000-8000-000000000002', first: 'David', last: 'Miller', email: 'david.miller@acmeglobal.com', phone: '2125550102', title: 'Chief Technology Officer', compId: sampleCompanies[1].id },
      { id: '33333333-2003-4000-8000-000000000003', first: 'Emily', last: 'Zhang', email: 'emily.zhang@novatech.ai', phone: '5125550103', title: 'Head of Applied AI & Workflows', compId: sampleCompanies[2].id },
      { id: '33333333-2004-4000-8000-000000000004', first: 'Marcus', last: 'Thorne', email: 'marcus.thorne@apexlogistics.com', phone: '3125550104', title: 'VP Global Supply Operations', compId: sampleCompanies[3].id },
      { id: '33333333-2005-4000-8000-000000000005', first: 'Jessica', last: 'Taylor', email: 'jessica.taylor@cloudscale.io', phone: '2065550105', title: 'Director of Cloud Platform', compId: sampleCompanies[4].id },
      { id: '33333333-2006-4000-8000-000000000006', first: 'Dr. Daniel', last: 'Bennett', email: 'daniel.bennett@vanguardhealth.org', phone: '6175550106', title: 'Chief Medical Information Officer', compId: sampleCompanies[5].id },
      { id: '33333333-2007-4000-8000-000000000007', first: 'Robert', last: 'Hayes', email: 'robert.hayes@cybershield.net', phone: '3035550107', title: 'Chief Information Security Officer', compId: sampleCompanies[6].id },
      { id: '33333333-2008-4000-8000-000000000008', first: 'Amanda', last: 'Ross', email: 'amanda.ross@summitmedia.com', phone: '3105550108', title: 'Managing Director & Growth Lead', compId: sampleCompanies[7].id },
    ];

    for (let i = 0; i < sampleContacts.length; i++) {
      const ct = sampleContacts[i];
      const slug = `${ct.first}-${ct.last}`.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      await c.query(
        `INSERT INTO ${schema}.person (
           id, "nameFirstName", "nameLastName", "emailsPrimaryEmail",
           "phonesPrimaryPhoneNumber", "phonesPrimaryPhoneCountryCode", "phonesPrimaryPhoneCallingCode",
           "linkedinLinkPrimaryLinkLabel", "linkedinLinkPrimaryLinkUrl",
           "jobTitle", "companyId", position, ${SYS_COLS}, "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, $4, $5, 'US', '+1', $6, $7, $8, $9, $10, ${SYS_VALS}, NOW(), NOW())`,
        [ct.id, ct.first, ct.last, ct.email, ct.phone, `${ct.first} ${ct.last}`, `https://linkedin.com/in/${slug}`, ct.title, ct.compId, i],
      );
    }

    // 3. Leads (note) (8)
    const toBlocknote = (txt) => JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: txt, styles: {} }] }]);
    const sampleLeads = [
      { id: '44444444-2001-4000-8000-000000000001', title: 'Sarah Jenkins - Stripe Platform Expansion', md: 'Source: Inbound Website | Requirement: Enterprise CRM & Multi-Region Workflow Automation | Budget: $120,000 / year | Status: Highly Qualified | Notes: Needs SOC2 compliance and native webhook events.' },
      { id: '44444444-2002-4000-8000-000000000002', title: 'David Miller - Acme Global ERP Modernization', md: 'Source: Partner Ecosystem Referral | Requirement: Global ERP Sync & Customer Account Master | Budget: $240,000 / year | Status: RFP In Progress | Notes: Board approved Q4 software evaluation.' },
      { id: '44444444-2003-4000-8000-000000000003', title: 'Emily Zhang - NovaTech AI Agent Integration', md: 'Source: Y-Combinator Network | Requirement: AI Agents Orchestration and CRM Data Layer | Budget: $85,000 / year | Status: Demo Scheduled | Notes: Seeking scalable GraphQL API endpoints.' },
      { id: '44444444-2004-4000-8000-000000000004', title: 'Marcus Thorne - Apex Logistics Tracking Suite', md: 'Source: Logistics Tech Webinar | Requirement: Freight Tracking CRM & Automated Notifications | Budget: $60,000 / year | Status: Contacted | Notes: Needs driver and dispatcher role permissions.' },
      { id: '44444444-2005-4000-8000-000000000005', title: 'Jessica Taylor - CloudScale Dedicated Cluster', md: 'Source: Outbound SDR Campaign | Requirement: Multi-Region Cloud Deployment with 99.99% SLA | Budget: $175,000 / year | Status: Security Review | Notes: Legal redlines in progress.' },
      { id: '44444444-2006-4000-8000-000000000006', title: 'Dr. Daniel Bennett - Vanguard HIPAA System', md: 'Source: HealthTech Annual Expo | Requirement: Patient Outreach & Healthcare Coordination CRM | Budget: $95,000 / year | Status: Proposal Sent | Notes: Signed Business Associate Agreement (BAA) required.' },
      { id: '44444444-2007-4000-8000-000000000007', title: 'Robert Hayes - CyberShield Security Licensing', md: 'Source: Security Audit RFP | Requirement: Automated Incident Logging & Client Portal | Budget: $110,000 / year | Status: Final Negotiation | Notes: Fast-tracked for year-end procurement.' },
      { id: '44444444-2008-4000-8000-000000000008', title: 'Amanda Ross - Summit Media Client Portal', md: 'Source: Google Search Campaign | Requirement: Marketing Campaign Attribution & Invoicing | Budget: $45,000 / year | Status: Discovery Complete | Notes: Agency with 40+ active brand clients.' },
    ];

    for (let i = 0; i < sampleLeads.length; i++) {
      const ld = sampleLeads[i];
      await c.query(
        `INSERT INTO ${schema}.note (
           id, title, "bodyV2Markdown", "bodyV2Blocknote", position, ${SYS_COLS}, "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, $4, $5, ${SYS_VALS}, NOW(), NOW())`,
        [ld.id, ld.title, ld.md, toBlocknote(ld.md), i],
      );
      await c.query(
        `INSERT INTO ${schema}."noteTarget" (id, "noteId", "targetPersonId", "targetCompanyId", position, ${SYS_COLS}, "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, $2, $3, $4, ${SYS_VALS}, NOW(), NOW())`,
        [ld.id, sampleContacts[i].id, sampleCompanies[i].id, i],
      );
    }

    // 4. Opportunities (8)
    const sampleOpps = [
      { id: '55555555-2001-4000-8000-000000000001', name: 'Enterprise Platform License - Stripe', amount: 120000, stage: 'PROPOSAL', compId: sampleCompanies[0].id, pocId: sampleContacts[0].id, days: 25 },
      { id: '55555555-2002-4000-8000-000000000002', name: 'Global ERP Integration - Acme Global', amount: 240000, stage: 'NEGOTIATION', compId: sampleCompanies[1].id, pocId: sampleContacts[1].id, days: 15 },
      { id: '55555555-2003-4000-8000-000000000003', name: 'AI Workflows Engine - NovaTech AI', amount: 85000, stage: 'MEETING', compId: sampleCompanies[2].id, pocId: sampleContacts[2].id, days: 40 },
      { id: '55555555-2004-4000-8000-000000000004', name: 'Fleet Automation Suite - Apex Logistics', amount: 60000, stage: 'CONTACTED', compId: sampleCompanies[3].id, pocId: sampleContacts[3].id, days: 45 },
      { id: '55555555-2005-4000-8000-000000000005', name: 'Multi-Region Cloud Rollout - CloudScale', amount: 175000, stage: 'CLOSED_WON', compId: sampleCompanies[4].id, pocId: sampleContacts[4].id, days: -5 },
      { id: '55555555-2006-4000-8000-000000000006', name: 'HIPAA Coordination Module - Vanguard', amount: 95000, stage: 'PROPOSAL', compId: sampleCompanies[5].id, pocId: sampleContacts[5].id, days: 30 },
      { id: '55555555-2007-4000-8000-000000000007', name: 'Managed Security Audit - CyberShield', amount: 110000, stage: 'NEGOTIATION', compId: sampleCompanies[6].id, pocId: sampleContacts[6].id, days: 10 },
      { id: '55555555-2008-4000-8000-000000000008', name: 'Attribution CRM Suite - Summit Media', amount: 45000, stage: 'NEW', compId: sampleCompanies[7].id, pocId: sampleContacts[7].id, days: 60 },
    ];

    for (let i = 0; i < sampleOpps.length; i++) {
      const op = sampleOpps[i];
      await c.query(
        `INSERT INTO ${schema}.opportunity (
           id, name, "amountAmountMicros", "amountCurrencyCode", stage, "closeDate",
           "companyId", "pointOfContactId", "ownerId", position, ${SYS_COLS}, "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, 'USD', $4, NOW() + ($5 || ' days')::interval, $6, $7, $8, $9, ${SYS_VALS}, NOW(), NOW())`,
        [op.id, op.name, op.amount * 1000000, op.stage, op.days, op.compId, op.pocId, ownerMemberId, i],
      );
    }

    // 5. Tasks (8)
    const sampleTasks = [
      { id: '66666666-2001-4000-8000-000000000001', title: 'Review SLA terms & security appendix with Sarah Jenkins', status: 'TODO', dueDays: 2, md: 'Prepare standard SLA guarantees including 99.9% uptime and 1-hour ticket response time.' },
      { id: '66666666-2002-4000-8000-000000000002', title: 'Schedule technical deep dive with Acme Global solutions team', status: 'TODO', dueDays: 4, md: 'Coordinate with David Miller and lead architect for PostgreSQL data model sync.' },
      { id: '66666666-2003-4000-8000-000000000003', title: 'Deliver customized demo of AI agent automation to NovaTech', status: 'IN_PROGRESS', dueDays: 1, md: 'Demonstrate automated webhook trigger and real-time LLM classification pipeline.' },
      { id: '66666666-2004-4000-8000-000000000004', title: 'Send volume discount pricing matrix to Marcus Thorne', status: 'DONE', dueDays: -2, md: 'Quotation sent for 150 fleet driver licenses with tiered enterprise discounts.' },
      { id: '66666666-2005-4000-8000-000000000005', title: 'Kickoff customer success onboarding call with CloudScale', status: 'DONE', dueDays: -4, md: 'Account provisioned successfully; executive sponsorship confirmed.' },
      { id: '66666666-2006-4000-8000-000000000006', title: 'Obtain signed HIPAA BAA from Vanguard legal counsel', status: 'IN_PROGRESS', dueDays: 3, md: 'BAA draft reviewed by external compliance officer; awaiting Dr. Bennett countersignature.' },
      { id: '66666666-2007-4000-8000-000000000007', title: 'Finalize SOC2 compliance audit report for Robert Hayes', status: 'TODO', dueDays: 5, md: 'Security questionnaire complete; send audit attestations pack.' },
      { id: '66666666-2008-4000-8000-000000000008', title: 'Scope multi-channel attribution requirements for Summit Media', status: 'TODO', dueDays: 7, md: 'Review Google Ads and Meta Pixel webhook tracking requirements.' },
    ];

    for (let i = 0; i < sampleTasks.length; i++) {
      const tk = sampleTasks[i];
      await c.query(
        `INSERT INTO ${schema}.task (
           id, title, status, "dueAt", "bodyV2Markdown", "bodyV2Blocknote", "assigneeId", position, ${SYS_COLS}, "createdAt", "updatedAt"
         ) VALUES ($1, $2, $3, NOW() + ($4 || ' days')::interval, $5, $6, $7, $8, ${SYS_VALS}, NOW(), NOW())`,
        [tk.id, tk.title, tk.status, tk.dueDays, tk.md, toBlocknote(tk.md), ownerMemberId, i],
      );
      await c.query(
        `INSERT INTO ${schema}."taskTarget" (id, "taskId", "targetPersonId", "targetCompanyId", "targetOpportunityId", position, ${SYS_COLS}, "createdAt", "updatedAt")
         VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, ${SYS_VALS}, NOW(), NOW())`,
        [tk.id, sampleContacts[i].id, sampleCompanies[i].id, sampleOpps[i].id, i],
      );
    }

    // 6. Products (8)
    if (tableMap.product) {
      const sampleProducts = [
        { id: '11111111-2001-4000-8000-000000000001', name: 'Enterprise CRM Core Platform', sku: 'PRD-CRM-ENT', cat: 'SOFTWARE', price: 48000, cost: 12000, status: 'ACTIVE', desc: 'Full-featured enterprise customer relationship management system with unlimited users and API access.' },
        { id: '11111111-2002-4000-8000-000000000002', name: 'AI Autonomous Workflow Suite', sku: 'PRD-AI-AUTO', cat: 'SOFTWARE', price: 36000, cost: 9000, status: 'ACTIVE', desc: 'Intelligent process automation, autonomous agent bots, and real-time triggers.' },
        { id: '11111111-2003-4000-8000-000000000003', name: 'Multi-Region Dedicated Cloud Cluster', sku: 'PRD-CLD-DED', cat: 'SUBSCRIPTION', price: 72000, cost: 24000, status: 'ACTIVE', desc: 'Isolated high-availability cluster with 99.99% uptime guarantee and geo-redundancy.' },
        { id: '11111111-2004-4000-8000-000000000004', name: 'Enterprise Architecture Consulting', sku: 'PRD-CON-ARCH', cat: 'CONSULTING', price: 25000, cost: 10000, status: 'ACTIVE', desc: 'Comprehensive architecture design, legacy database migration, and custom integration roadmap.' },
        { id: '11111111-2005-4000-8000-000000000005', name: 'Premier 24/7 SLA Technical Support', sku: 'PRD-SUP-247', cat: 'SUPPORT', price: 18000, cost: 5000, status: 'ACTIVE', desc: '24/7 dedicated telephone and Slack support with 15-minute emergency response SLA.' },
        { id: '11111111-2006-4000-8000-000000000006', name: 'Custom ERP & API Integration Package', sku: 'PRD-SRV-API', cat: 'SERVICES', price: 30000, cost: 11000, status: 'ACTIVE', desc: 'Tailored connectors for SAP, NetSuite, Salesforce, and custom REST/GraphQL systems.' },
        { id: '11111111-2007-4000-8000-000000000007', name: 'Biometric Access Controller Hardware Hub', sku: 'PRD-HDW-BIO', cat: 'HARDWARE', price: 4500, cost: 2100, status: 'ACTIVE', desc: 'Physical edge gateway hardware for secure workplace access and employee check-ins.' },
        { id: '11111111-2008-4000-8000-000000000008', name: 'HIPAA & SOC2 Compliance Vault', sku: 'PRD-SEC-SOC2', cat: 'SUBSCRIPTION', price: 22000, cost: 6000, status: 'ACTIVE', desc: 'End-to-end encrypted compliance storage, immutable audit logs, and automated compliance reports.' },
      ];

      for (let i = 0; i < sampleProducts.length; i++) {
        const pr = sampleProducts[i];
        await c.query(
          `INSERT INTO ${schema}."${tableMap.product}" (
             id, name, "productCode", category, "unitPriceAmountMicros", "unitPriceCurrencyCode",
             "standardCostAmountMicros", "standardCostCurrencyCode", status, description, position, ${SYS_COLS}, "createdAt", "updatedAt"
           ) VALUES ($1, $2, $3, $4, $5, 'USD', $6, 'USD', $7, $8, $9, ${SYS_VALS}, NOW(), NOW())`,
          [pr.id, pr.name, pr.sku, pr.cat, pr.price * 1000000, pr.cost * 1000000, pr.status, pr.desc, i],
        );
      }
    }

    // 7. Invoices (8)
    if (tableMap.invoice) {
      const sampleInvoices = [
        { id: '77777777-2001-4000-8000-000000000001', num: 'INV-2026-101', sub: 'Q4 Enterprise Licensing & Platform Setup', compId: sampleCompanies[0].id, oppId: sampleOpps[0].id, amt: 120000, issue: '2026-11-01', due: '2026-11-30', status: 'SENT', method: 'BANK_TRANSFER', notes: 'Net 30 terms. Remit payment to Silicon Valley Bank.' },
        { id: '77777777-2002-4000-8000-000000000002', num: 'INV-2026-102', sub: 'Global ERP Integration Milestone 1', compId: sampleCompanies[1].id, oppId: sampleOpps[1].id, amt: 120000, issue: '2026-10-15', due: '2026-11-15', status: 'PAID', method: 'BANK_TRANSFER', notes: 'Wire received with thanks. Milestone 1 signoff approved.' },
        { id: '77777777-2003-4000-8000-000000000003', num: 'INV-2026-103', sub: 'AI Workflows Starter Package', compId: sampleCompanies[2].id, oppId: sampleOpps[2].id, amt: 42500, issue: '2026-11-10', due: '2026-12-10', status: 'DRAFT', method: 'CREDIT_CARD', notes: 'Pending procurement PO confirmation.' },
        { id: '77777777-2004-4000-8000-000000000004', num: 'INV-2026-104', sub: 'Fleet Automation Fleet Licenses (50 Units)', compId: sampleCompanies[3].id, oppId: sampleOpps[3].id, amt: 30000, issue: '2026-10-01', due: '2026-10-31', status: 'PAID', method: 'ACH', notes: 'Automated ACH recurring billing.' },
        { id: '77777777-2005-4000-8000-000000000005', num: 'INV-2026-105', sub: 'Multi-Region Cloud Annual Advance', compId: sampleCompanies[4].id, oppId: sampleOpps[4].id, amt: 175000, issue: '2026-11-05', due: '2026-12-05', status: 'PAID', method: 'BANK_TRANSFER', notes: 'Full annual contract paid in advance.' },
        { id: '77777777-2006-4000-8000-000000000006', num: 'INV-2026-106', sub: 'HIPAA Compliance Module Implementation', compId: sampleCompanies[5].id, oppId: sampleOpps[5].id, amt: 47500, issue: '2026-09-15', due: '2026-10-15', status: 'OVERDUE', method: 'BANK_TRANSFER', notes: 'Friendly reminder sent to accounts payable.' },
        { id: '77777777-2007-4000-8000-000000000007', num: 'INV-2026-107', sub: 'SOC2 Managed Security Audit Retainer', compId: sampleCompanies[6].id, oppId: sampleOpps[6].id, amt: 55000, issue: '2026-11-12', due: '2026-12-12', status: 'SENT', method: 'BANK_TRANSFER', notes: 'Net 30. Payment schedule approved by CISO.' },
        { id: '77777777-2008-4000-8000-000000000008', num: 'INV-2026-108', sub: 'Attribution Tracking Platform Q4', compId: sampleCompanies[7].id, oppId: sampleOpps[7].id, amt: 22500, issue: '2026-11-15', due: '2026-12-15', status: 'SENT', method: 'CREDIT_CARD', notes: 'Credit card on file to be processed upon due date.' },
      ];

      for (let i = 0; i < sampleInvoices.length; i++) {
        const inv = sampleInvoices[i];
        await c.query(
          `INSERT INTO ${schema}."${tableMap.invoice}" (
             id, name, subject, "companyId", "opportunityId", "totalAmountAmountMicros", "totalAmountCurrencyCode",
             "issueDate", "dueDate", status, "paymentMethod", notes, position, ${SYS_COLS}, "createdAt", "updatedAt"
           ) VALUES ($1, $2, $3, $4, $5, $6, 'USD', $7::date, $8::date, $9, $10, $11, $12, ${SYS_VALS}, NOW(), NOW())`,
          [inv.id, inv.num, inv.sub, inv.compId, inv.oppId, inv.amt * 1000000, inv.issue, inv.due, inv.status, inv.method, inv.notes, i],
        );
      }
    }

    // 8. Meetings (8)
    if (tableMap.meeting) {
      const sampleMeetings = [
        { id: '88888888-2001-4000-8000-000000000001', name: 'Stripe Technical Architecture & SLA Review', ctId: sampleContacts[0].id, cpId: sampleCompanies[0].id, date: '2026-11-29 14:00:00+00', dur: 60, type: 'NEGOTIATION', status: 'SCHEDULED', notes: 'Review contract SLA terms with Sarah Jenkins. Target closing date Dec 15.' },
        { id: '88888888-2002-4000-8000-000000000002', name: 'Acme Global ERP Integration Sprint Kickoff', ctId: sampleContacts[1].id, cpId: sampleCompanies[1].id, date: '2026-11-20 16:00:00+00', dur: 45, type: 'QBR', status: 'COMPLETED', notes: 'Reviewed data schemas and API limits. David Miller confirmed database admin access.' },
        { id: '88888888-2003-4000-8000-000000000003', name: 'NovaTech Autonomous AI Demo & Live Test', ctId: sampleContacts[2].id, cpId: sampleCompanies[2].id, date: '2026-11-30 18:00:00+00', dur: 45, type: 'PRODUCT_DEMO', status: 'SCHEDULED', notes: 'Demonstrate custom agent workflows and Webhook responses. Emily Zhang leading.' },
        { id: '88888888-2004-4000-8000-000000000004', name: 'Apex Logistics Fleet Dispatch Discovery', ctId: sampleContacts[3].id, cpId: sampleCompanies[3].id, date: '2026-11-18 15:00:00+00', dur: 30, type: 'DISCOVERY', status: 'COMPLETED', notes: 'Identified pain point: GPS telemetry latency. Proposed real-time message broker solution.' },
        { id: '88888888-2005-4000-8000-000000000005', name: 'CloudScale Post-Launch Executive Check-in', ctId: sampleContacts[4].id, cpId: sampleCompanies[4].id, date: '2026-11-15 17:00:00+00', dur: 30, type: 'CHECK_IN', status: 'COMPLETED', notes: 'Jessica Taylor expressed satisfaction with migration performance. Zero downtime experienced.' },
        { id: '88888888-2006-4000-8000-000000000006', name: 'Vanguard Health Clinical Workflow Review', ctId: sampleContacts[5].id, cpId: sampleCompanies[5].id, date: '2026-12-02 14:30:00+00', dur: 60, type: 'DISCOVERY', status: 'SCHEDULED', notes: 'Dr. Bennett to bring 3 department heads to review appointment scheduling flows.' },
        { id: '88888888-2007-4000-8000-000000000007', name: 'CyberShield Security Committee Audit Presentation', ctId: sampleContacts[6].id, cpId: sampleCompanies[6].id, date: '2026-11-26 19:00:00+00', dur: 60, type: 'SUPPORT', status: 'COMPLETED', notes: 'Passed all 14 SOC2 Type II criteria. Robert Hayes confirmed final purchase approval.' },
        { id: '88888888-2008-4000-8000-000000000008', name: 'Summit Media Q4 Marketing Attribution Review', ctId: sampleContacts[7].id, cpId: sampleCompanies[7].id, date: '2026-12-05 20:00:00+00', dur: 45, type: 'QBR', status: 'SCHEDULED', notes: 'Review multi-touch attribution metrics and conversion tracking dashboards.' },
      ];

      for (let i = 0; i < sampleMeetings.length; i++) {
        const mt = sampleMeetings[i];
        await c.query(
          `INSERT INTO ${schema}."${tableMap.meeting}" (
             id, name, "contactId", "companyId", "meetingDate", "durationMinutes",
             "meetingType", status, "meetingNotes", position, ${SYS_COLS}, "createdAt", "updatedAt"
           ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, ${SYS_VALS}, NOW(), NOW())`,
          [mt.id, mt.name, mt.ctId, mt.cpId, mt.date, mt.dur, mt.type, mt.status, mt.notes, i],
        );
      }
    }

    // 9. Tickets (8)
    if (tableMap.ticket) {
      const sampleTickets = [
        { id: '99999999-2001-4000-8000-000000000001', name: 'TIK-1001', sub: 'Webhook payload delivery intermittent latency', ctId: sampleContacts[0].id, cpId: sampleCompanies[0].id, prio: 'HIGH', status: 'IN_PROGRESS', cat: 'TECHNICAL', res: 'Root cause identified: queue worker backpressure during peak traffic. Autoscaling threshold tuned.' },
        { id: '99999999-2002-4000-8000-000000000002', name: 'TIK-1002', sub: 'Need invoice updated with EU VAT registration number', ctId: sampleContacts[1].id, cpId: sampleCompanies[1].id, prio: 'MEDIUM', status: 'RESOLVED', cat: 'BILLING', res: 'Updated company profile with EU VAT ID and reissued invoice INV-2026-102.' },
        { id: '99999999-2003-4000-8000-000000000003', name: 'TIK-1003', sub: 'Request for custom Python SDK for Agent triggers', ctId: sampleContacts[2].id, cpId: sampleCompanies[2].id, prio: 'LOW', status: 'OPEN', cat: 'FEATURE_REQUEST', res: 'Added to product engineering roadmap for Q1 2027 release.' },
        { id: '99999999-2004-4000-8000-000000000004', name: 'TIK-1004', sub: 'Driver dispatch push notification failures on iOS 18', ctId: sampleContacts[3].id, cpId: sampleCompanies[3].id, prio: 'URGENT', status: 'RESOLVED', cat: 'TECHNICAL', res: 'APNs token renewal updated to support iOS 18 background payload requirements.' },
        { id: '99999999-2005-4000-8000-000000000005', name: 'TIK-1005', sub: 'Configure SSO SAML 2.0 with Okta Identity Provider', ctId: sampleContacts[4].id, cpId: sampleCompanies[4].id, prio: 'MEDIUM', status: 'CLOSED', cat: 'ONBOARDING', res: 'SAML metadata XML imported; test assertions verified successfully.' },
        { id: '99999999-2006-4000-8000-000000000006', name: 'TIK-1006', sub: 'Inquiry regarding encrypted backup retention policy', ctId: sampleContacts[5].id, cpId: sampleCompanies[5].id, prio: 'LOW', status: 'WAITING_ON_CUSTOMER', cat: 'GENERAL', res: 'Provided SOC2 retention policy document (7-year automated WORM storage).' },
        { id: '99999999-2007-4000-8000-000000000007', name: 'TIK-1007', sub: 'Security report download link expired', ctId: sampleContacts[6].id, cpId: sampleCompanies[6].id, prio: 'MEDIUM', status: 'RESOLVED', cat: 'TECHNICAL', res: 'Regenerated signed S3 URL with 72-hour validity.' },
        { id: '99999999-2008-4000-8000-000000000008', name: 'TIK-1008', sub: 'CSV export timeout on 50,000+ lead records', ctId: sampleContacts[7].id, cpId: sampleCompanies[7].id, prio: 'HIGH', status: 'OPEN', cat: 'TECHNICAL', res: 'Switching bulk export job to asynchronous background task with email notification.' },
      ];

      for (let i = 0; i < sampleTickets.length; i++) {
        const tk = sampleTickets[i];
        await c.query(
          `INSERT INTO ${schema}."${tableMap.ticket}" (
             id, name, subject, "contactId", "companyId", priority, status, category,
             "resolutionNotes", position, ${SYS_COLS}, "createdAt", "updatedAt"
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, ${SYS_VALS}, NOW(), NOW())`,
          [tk.id, tk.name, tk.sub, tk.ctId, tk.cpId, tk.prio, tk.status, tk.cat, tk.res, i],
        );
      }
    }

    // 10. Campaigns (8)
    if (tableMap.marketingCampaign) {
      const sampleCampaigns = [
        { id: 'aaaaaaaa-2001-4000-8000-000000000001', name: 'Q4 Enterprise Cloud Transformation Summit', type: 'WEBINAR', status: 'ACTIVE', bud: 25000, rev: 180000, start: '2026-10-15', end: '2026-12-15', aud: 'CTOs, VPs of Infrastructure, and Engineering Leaders', desc: 'Virtual summit showcasing agentic automation and cloud migration case studies.' },
        { id: 'aaaaaaaa-2002-4000-8000-000000000002', name: 'Global Tech World Expo 2026 Showcase', type: 'TRADE_SHOW', status: 'COMPLETED', bud: 50000, rev: 350000, start: '2026-09-10', end: '2026-09-14', aud: 'Enterprise executives and IT decision makers', desc: 'Main floor exhibition booth with interactive live demos and VIP executive dinners.' },
        { id: 'aaaaaaaa-2003-4000-8000-000000000003', name: 'Google High-Intent Search Ads - Enterprise CRM', type: 'GOOGLE_SEARCH_ADS', status: 'ACTIVE', bud: 15000, rev: 95000, start: '2026-11-01', end: '2026-12-31', aud: 'Companies searching for Salesforce / HubSpot enterprise replacements', desc: 'Targeting keywords: open source enterprise CRM, custom CRM database, scalable CRM API.' },
        { id: 'aaaaaaaa-2004-4000-8000-000000000004', name: 'LinkedIn ABM Campaign - Series B+ Founders & CTOs', type: 'LINKEDIN_OUTREACH', status: 'ACTIVE', bud: 18000, rev: 140000, start: '2026-10-01', end: '2026-11-30', aud: 'Series B & C SaaS tech leaders and Heads of Engineering', desc: 'Sponsored InMail and thought leadership content on developer-first CRM.' },
        { id: 'aaaaaaaa-2005-4000-8000-000000000005', name: 'Monthly Engineering & Product Newsletter', type: 'EMAIL_NEWSLETTER', status: 'ACTIVE', bud: 5000, rev: 35000, start: '2026-01-01', end: '2026-12-31', aud: '45,000+ subscriber developer community', desc: 'Monthly feature releases, technical architecture deep-dives, and customer stories.' },
        { id: 'aaaaaaaa-2006-4000-8000-000000000006', name: 'Developer Guide: Building Custom CRM Workflows', type: 'CONTENT_MARKETING', status: 'COMPLETED', bud: 8000, rev: 60000, start: '2026-08-01', end: '2026-09-30', aud: 'Software developers, solutions architects, and technical consultants', desc: 'In-depth 30-page whitepaper and interactive code samples for API workflows.' },
        { id: 'aaaaaaaa-2007-4000-8000-000000000007', name: 'Healthcare & HIPAA Compliance Virtual Workshop', type: 'WEBINAR', status: 'PLANNING', bud: 12000, rev: 80000, start: '2026-12-10', end: '2026-12-11', aud: 'Hospital CIOs, compliance officers, and medical practice executives', desc: 'Live panel on HIPAA-compliant patient communication systems.' },
        { id: 'aaaaaaaa-2008-4000-8000-000000000008', name: 'Year-End Enterprise Software Upgrade Promotion', type: 'EMAIL_NEWSLETTER', status: 'PLANNING', bud: 10000, rev: 110000, start: '2026-12-01', end: '2026-12-31', aud: 'Existing mid-market accounts eligible for enterprise upgrade', desc: 'Exclusive year-end licensing incentive with complimentary migration consulting.' },
      ];

      for (let i = 0; i < sampleCampaigns.length; i++) {
        const cp = sampleCampaigns[i];
        await c.query(
          `INSERT INTO ${schema}."${tableMap.marketingCampaign}" (
             id, name, "campaignType", status, "budgetAmountMicros", "budgetCurrencyCode",
             "expectedRevenueAmountMicros", "expectedRevenueCurrencyCode",
             "startDate", "endDate", "targetAudience", description, position, ${SYS_COLS}, "createdAt", "updatedAt"
           ) VALUES ($1, $2, $3, $4, $5, 'USD', $6, 'USD', $7::date, $8::date, $9, $10, $11, ${SYS_VALS}, NOW(), NOW())`,
          [cp.id, cp.name, cp.type, cp.status, cp.bud * 1000000, cp.rev * 1000000, cp.start, cp.end, cp.aud, cp.desc, i],
        );
      }
    }

    console.log('  [ok] Successfully seeded 8 rich records across ALL 10 modules (Companies, Contacts, Leads, Opportunities, Tasks, Products, Invoices, Meetings, Tickets, Campaigns)!');

    // Update WORKSPACE_INDUSTRY_CONFIG
    const config = {
      industry: 'others',
      updatedAt: new Date().toISOString(),
    };
    await c.query(`DELETE FROM core."keyValuePair" WHERE "workspaceId" = $1 AND key = 'WORKSPACE_INDUSTRY_CONFIG'`, [wsId]);
    await c.query(`
      INSERT INTO core."keyValuePair" (id, "workspaceId", key, value, type, "createdAt", "updatedAt")
      VALUES (gen_random_uuid(), $1, 'WORKSPACE_INDUSTRY_CONFIG', $2::jsonb, 'USER_VARIABLE', NOW(), NOW())
    `, [wsId, JSON.stringify(config)]);

    // Bump metadataVersion
    await c.query(`UPDATE core.workspace SET "metadataVersion" = "metadataVersion" + 1 WHERE id = $1`, [wsId]);

    // Flush Redis cache
    try {
      const r = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
      await r.connect();
      await r.flushAll();
      await r.disconnect();
      console.log('  [ok] Redis cache flushed successfully.');
    } catch (err) {
      console.warn('  [warn] Redis flush warning:', err.message);
    }

    // Evict local cache
    if (workspaceCacheService) {
      await workspaceCacheService.evictWorkspaceFromLocalCache(wsId);
      console.log('  [ok] Evicted local cache for workspace ' + wsId);
    }

    console.log('=========================================================================');
    console.log(`OTHER CRM PROVISIONING COMPLETED SUCCESSFULLY FOR WORKSPACE: ${wsId}!`);
    console.log('=========================================================================');

    return {
      success: true,
      workspaceId: wsId,
      schema,
      modules: 10,
    };
  } finally {
    await c.end();
  }
}

module.exports = {
  provisionOtherModules,
  provisionCompleteOtherWorkspace: provisionOtherModules,
};
