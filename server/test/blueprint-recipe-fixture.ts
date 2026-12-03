import type Database from "better-sqlite3";

/**
 * Stores a manufacturing recipe the way fetchers/sde.ts stores a row of CCP's blueprints.jsonl:
 * one blueprint_products row for the product (quantity = units per run) and one
 * blueprint_materials row per material. These tables are the calculator's only recipe source.
 * Throws on an empty materials list: the importer skips blueprints without materials, so a
 * recipe without them never exists in real data.
 */
export function insertBlueprintRecipe(
  db: Database.Database,
  blueprintTypeId: number,
  productTypeId: number,
  materials: Array<{ type_id: number; quantity: number }>,
  productQuantity = 1
): void {
  if (materials.length === 0) {
    throw new Error(
      `insertBlueprintRecipe(${blueprintTypeId}): a recipe needs at least one material; the SDE importer never stores one without`
    );
  }
  db.prepare("INSERT INTO blueprint_products(blueprint_type_id, product_type_id, quantity) VALUES (?, ?, ?)").run(
    blueprintTypeId,
    productTypeId,
    productQuantity
  );
  const insertMaterial = db.prepare(
    "INSERT INTO blueprint_materials(blueprint_type_id, material_type_id, quantity) VALUES (?, ?, ?)"
  );
  for (const material of materials) insertMaterial.run(blueprintTypeId, material.type_id, material.quantity);
}
