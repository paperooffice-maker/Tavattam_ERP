import { defaultLeaveTypeStatements, defaultShiftStatement } from "./employee-attendance-defaults";

// Canonical starter data from migrations 0006, 0008, 0010 and 0044.
// These seeds never read potentially customized data from the active workspace.
const builtInMasters = [
  `INSERT OR IGNORE INTO \`project_types\` (\`id\`, \`name\`, \`code\`, \`description\`, \`is_active\`)
VALUES 
  ('pt_residential', 'Residential', 'RESIDENTIAL', 'Residential homes, villas, and apartments', 1),
  ('pt_commercial', 'Commercial', 'COMMERCIAL', 'Commercial complexes, retail, and offices', 1),
  ('pt_renovation', 'Renovation', 'RENOVATION', 'Remodeling, additions, and restorations', 1),
  ('pt_interior', 'Interior', 'INTERIOR', 'Interior architectural fit-outs', 1);`,
  `INSERT OR IGNORE INTO \`expense_types\` (\`id\`, \`name\`, \`code\`, \`description\`, \`is_active\`)
VALUES
  ('et_material', 'Construction Materials', 'MATERIAL', 'Raw materials, cement, steel, bricks, sand', 1),
  ('et_labour', 'Labour & Wages', 'LABOUR', 'Daily and weekly worker wages, masons, carpenters', 1),
  ('et_transport', 'Transportation & Freight', 'TRANSPORT', 'Freight, logistics, vehicle hire, delivery fees', 1),
  ('et_equipment', 'Equipment Rental', 'EQUIPMENT_RENTAL', 'Machinery, mixer, scaffolding, excavator rentals', 1),
  ('et_fuel', 'Fuel & Power', 'FUEL', 'Diesel, generator fuel, electricity, site power', 1),
  ('et_arch_supplies', 'Architectural Supplies', 'ARCH_SUPPLIES', 'Drafting tools, 3D printing, surveying supplies', 1),
  ('et_office_rent', 'Office Rent', 'OFFICE_RENT', 'Corporate and branch office rental lease', 1),
  ('et_utilities', 'Utilities & Bills', 'UTILITIES', 'Electricity, water, internet, telephone bills', 1),
  ('et_other', 'Miscellaneous & Others', 'OTHER', 'General unforeseen site and project expenses', 1);`,
  `INSERT OR IGNORE INTO \`vendor_types\` (\`id\`, \`name\`, \`code\`, \`description\`, \`is_active\`)
VALUES
  ('vt_bld_mat', 'Building Materials', 'BUILDING_MATERIALS', 'Cement, steel, sand, bricks, aggregate, blocks', 1),
  ('vt_electrical', 'Electrical', 'ELECTRICAL', 'Wires, conduits, switches, switchgear, fixtures', 1),
  ('vt_plumbing', 'Plumbing', 'PLUMBING', 'Pipes, fittings, sanitary ware, CPVC, pumps', 1),
  ('vt_painting', 'Painting', 'PAINTING', 'Paints, primers, putty, rollers, thinners', 1),
  ('vt_hardware', 'Hardware', 'HARDWARE', 'Fasteners, nails, locks, tools, safety gear', 1),
  ('vt_equip', 'Equipment Rental', 'EQUIPMENT_RENTAL', 'Mixers, vibrators, scaffolding, earthmovers, compactors', 1),
  ('vt_transport', 'Transportation', 'TRANSPORTATION', 'Truck hire, logistics, freight, tractors, tempo delivery', 1),
  ('vt_other', 'Other', 'OTHER', 'Miscellaneous site and trade suppliers', 1);`,
  `INSERT OR IGNORE INTO \`boq_templates\` (\`id\`, \`name\`, \`project_type\`, \`description\`, \`is_default\`) VALUES
('boq_tpl_residential', 'Residential Building Standard BOQ', 'Residential Building', 'Standard building construction work items', 1),
('boq_tpl_commercial', 'Commercial Building Standard BOQ', 'Commercial Building', 'Standard commercial construction work items', 1),
('boq_tpl_industrial', 'Industrial Building Standard BOQ', 'Industrial Building', 'Standard industrial construction work items', 1),
('boq_tpl_renovation', 'Renovation Standard BOQ', 'Renovation', 'Standard renovation work items', 1),
('boq_tpl_custom', 'Custom Project Standard BOQ', 'Custom Project', 'General construction work items', 1);`,
  `WITH \`default_items\` (\`category_code\`,\`category_name\`,\`item_code\`,\`name\`,\`description\`,\`unit\`,\`formula_type\`,\`fields\`,\`deductions\`,\`sort_order\`) AS (VALUES
  ('A','Earthwork','A.1','Earthwork Excavation','Excavation in soil to required lines and levels, including dressing and disposal within site.','m³','COUNT_LWH','["number","length","width","depth"]',1,101),
  ('A','Earthwork','A.2','Earth Filling and Compaction','Approved earth filling in layers, watered and mechanically compacted.','m³','COUNT_LWH','["number","length","width","depth"]',1,102),
  ('A','Earthwork','A.3','Backfilling Around Foundation','Selected excavated earth returned around foundations and compacted in layers.','m³','COUNT_LWH','["number","length","width","depth"]',1,103),
  ('A','Earthwork','A.4','Disposal of Surplus Earth','Loading and disposal of surplus excavated material to an approved location.','m³','COUNT_LWH','["number","length","width","depth"]',0,104),
  ('B','Foundation Works','B.1','Plain Cement Concrete (PCC)','PCC levelling course below foundations, complete to specified thickness.','m³','COUNT_LWH','["number","length","width","thickness"]',1,201),
  ('B','Foundation Works','B.2','RCC Footing','Reinforced cement concrete in isolated or combined footings, excluding reinforcement.','m³','COUNT_LWH','["number","length","width","depth"]',1,202),
  ('B','Foundation Works','B.3','Foundation Masonry','Stone or block masonry in foundation and plinth in specified mortar.','m³','COUNT_LWH','["number","length","width","height"]',1,203),
  ('C','RCC Works','C.1','Columns','RCC columns including placing, vibrating and curing; reinforcement and formwork measured separately.','m³','COUNT_LWH','["number","length","width","height"]',1,301),
  ('C','RCC Works','C.2','Beams','RCC beams including placing, vibrating and curing; reinforcement and formwork measured separately.','m³','COUNT_LWH','["number","length","width","height"]',1,302),
  ('C','RCC Works','C.3','Roof Slabs','RCC roof slab including placing, vibrating and curing.','m³','COUNT_LWH','["number","length","width","thickness"]',1,303),
  ('C','RCC Works','C.4','Lintels','RCC lintels over openings, excluding reinforcement and formwork.','m³','COUNT_LWH','["number","length","width","height"]',1,304),
  ('C','RCC Works','C.5','Staircases','RCC waist slab and landings measured by concrete volume.','m³','COUNT_LWH','["number","length","width","thickness"]',1,305),
  ('D','Reinforcement and Formwork','D.1','Reinforcement Steel','Cutting, bending, placing and binding reinforcement; weight calculated from actual bar diameter and cutting length.','kg','REINFORCEMENT','["diameter","quantity","cuttingLength"]',0,401),
  ('D','Reinforcement and Formwork','D.2','Foundation Formwork','Centering and shuttering to sides of footings and foundations.','m²','COUNT_LH','["number","length","height"]',1,402),
  ('D','Reinforcement and Formwork','D.3','Column, Beam and Slab Formwork','Centering, shuttering, propping and removal for RCC members.','m²','COUNT_LW','["number","length","width"]',1,403),
  ('E','Masonry Works','E.1','External Wall Masonry','Brick or block masonry in external walls in specified mortar.','m³','COUNT_LWH','["number","length","width","height"]',1,501),
  ('E','Masonry Works','E.2','Internal Partition Masonry','Brick or block masonry in internal partitions.','m²','COUNT_LH','["number","length","height"]',1,502),
  ('F','Plastering Works','F.1','Internal Wall Plaster','Cement plaster to internal wall surfaces including scaffolding and curing.','m²','COUNT_LH','["number","length","height"]',1,601),
  ('F','Plastering Works','F.2','External Wall Plaster','Weather-resistant cement plaster to external wall surfaces.','m²','COUNT_LH','["number","length","height"]',1,602),
  ('G','Waterproofing Works','G.1','Terrace Waterproofing','Approved waterproofing treatment to terrace including protective screed.','m²','COUNT_LW','["number","length","width"]',1,701),
  ('G','Waterproofing Works','G.2','Toilet Waterproofing','Waterproofing treatment to toilet floors and wet-area upturns.','m²','COUNT_LW','["number","length","width"]',1,702),
  ('H','Flooring and Tiling','H.1','Floor Tiling','Supply and laying of specified floor tiles including adhesive, joints and cleaning.','m²','COUNT_LW','["number","length","width"]',1,801),
  ('H','Flooring and Tiling','H.2','Wall Tiling','Supply and fixing of wall tiles including adhesive and grouting.','m²','COUNT_LH','["number","length","height"]',1,802),
  ('I','Doors and Windows','I.1','Doors','Supply and installation of complete door units including frame, shutter and standard hardware.','No.','MANUAL','["quantity"]',0,901),
  ('I','Doors and Windows','I.2','Windows and Ventilators','Supply and installation of complete window or ventilator units including glazing and hardware.','m²','COUNT_LH','["number","length","height"]',0,902),
  ('J','Painting Works','J.1','Internal Painting','Surface preparation, primer and approved coats of interior paint.','m²','COUNT_LH','["number","length","height"]',1,1001),
  ('J','Painting Works','J.2','External Painting','Surface preparation, primer and approved coats of exterior-grade paint.','m²','COUNT_LH','["number","length","height"]',1,1002),
  ('K','Plumbing and Sanitary Works','K.1','Water Supply Piping','Supply, laying, jointing and testing of water supply pipework.','m','COUNT_L','["number","length"]',0,1101),
  ('K','Plumbing and Sanitary Works','K.2','Sanitary Fixtures','Supply, fixing, connection and testing of sanitary fixtures.','No.','MANUAL','["quantity"]',0,1102),
  ('L','Electrical Works','L.1','Conduit and Wiring','Supply and installation of conduit, wiring and accessories by measured circuit length.','m','COUNT_L','["number","length"]',0,1201),
  ('L','Electrical Works','L.2','Electrical Points','Complete light, fan, socket or power points including accessories.','Point','MANUAL','["quantity"]',0,1202),
  ('M','External Development Works','M.1','External Paving','Prepared sub-base and approved paving to external areas.','m²','COUNT_LW','["number","length","width"]',1,1301),
  ('M','External Development Works','M.2','Stormwater Drain','Excavation and construction of stormwater drain to specified section.','m','COUNT_L','["number","length"]',0,1302),
  ('N','Miscellaneous Works','N.1','Site Cleaning and Handover','Final removal of debris, cleaning and preparation for handover.','LS','MANUAL','["quantity"]',0,1401),
  ('N','Miscellaneous Works','N.2','Provisional Miscellaneous Work','Approved miscellaneous work not included elsewhere, measured as an entered quantity.','LS','MANUAL','["quantity"]',0,1402)
)
INSERT OR IGNORE INTO \`boq_template_items\` (\`id\`,\`template_id\`,\`category_code\`,\`category_name\`,\`item_code\`,\`name\`,\`description\`,\`unit\`,\`formula_type\`,\`measurement_fields_json\`,\`allows_deductions\`,\`display_order\`)
SELECT 'boq_ti_' || substr(t.id,9) || '_' || i.item_code, t.id, i.category_code, i.category_name, i.item_code, i.name, i.description, i.unit, i.formula_type, i.fields, i.deductions, i.sort_order
FROM \`boq_templates\` t CROSS JOIN \`default_items\` i;`
];

export function resetDefaultStatements(db: D1Database, actorId: string) {
  return [
    ...builtInMasters.map(sql => db.prepare(sql)),
    defaultShiftStatement(db),
    ...defaultLeaveTypeStatements(db),
    db.prepare("INSERT INTO financial_accounts (id,project_id,holder_type,name) VALUES ('company-funds',NULL,'COMPANY','Company Funds')"),
    db.prepare("INSERT INTO office_attendance_settings (id,updated_by) VALUES ('default',?)").bind(actorId),
    db.prepare("INSERT INTO attendance_settings (id,tracking_enabled,updated_by) VALUES ('default',0,?)").bind(actorId),
    db.prepare("INSERT INTO employee_tracking_settings (id,is_enabled,mobile_enabled,updated_by) VALUES ('default',0,0,?)").bind(actorId),
    db.prepare("INSERT INTO payroll_approval_revision (id,revision) VALUES (1,0)"),
    db.prepare(`INSERT INTO automated_attendance_no_show_cursor (kind,attendance_date)
      VALUES ('DAY',date('now','+330 minutes')),('OVERNIGHT',date('now','+330 minutes'))`),
  ];
}
