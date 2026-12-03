import type { Db } from "../db.js";
import { prepareCached } from "../lib/prepare-cache.js";

export interface MaterialLine {
  type_id: number;
  quantity: number;
}

export interface BlueprintRecipe {
  blueprint_type_id: number;
  product_type_id: number;
  runs: number;
  materials: MaterialLine[];
}

/** Null-safe runs coercion: any non-positive/absent value falls back to 1 run. */
function coerceRuns(n: number | null | undefined): number {
  return n && n > 0 ? n : 1;
}

/** Assemble a recipe from already-fetched product data and a materials list,
 * applying the shared runs coercion. Pure — shared with the snapshot bulk loader
 * so getBlueprintRecipe and loadRecipes produce byte-identical records. */
export function buildRecipe(
  blueprintTypeId: number,
  productTypeId: number,
  runs: number | null | undefined,
  materials: MaterialLine[]
): BlueprintRecipe {
  return {
    blueprint_type_id: blueprintTypeId,
    product_type_id: productTypeId,
    runs: coerceRuns(runs),
    materials
  };
}

/** Recipes come only from the SDE blueprint tables (blueprint_products/blueprint_materials,
 * written by fetchers/sde.ts). There is deliberately no other source: a blueprint the SDE
 * has no manufacturing recipe for gets no manufacture row. */
export function getBlueprintRecipe(db: Db, blueprintTypeId: number): BlueprintRecipe | null {
  const product = prepareCached(db, `
    SELECT blueprint_type_id, product_type_id, quantity AS runs
    FROM blueprint_products
    WHERE blueprint_type_id=?
    ORDER BY product_type_id
    LIMIT 1
  `).get(blueprintTypeId) as
    | { blueprint_type_id: number; product_type_id: number; runs: number }
    | undefined;
  if (!product) return null;
  const materials = prepareCached(db, `
    SELECT material_type_id AS type_id, quantity
    FROM blueprint_materials
    WHERE blueprint_type_id=?
    ORDER BY material_type_id
  `).all(blueprintTypeId) as MaterialLine[];
  return buildRecipe(product.blueprint_type_id, product.product_type_id, product.runs, materials);
}
