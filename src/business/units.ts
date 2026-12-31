import { z } from "zod";

/**
 * Units a purchase or sale can use. Each unit belongs to one base unit, and stock is kept in that base unit.
 * So goods bought in tons and sold in kgs count against the same stock, and goods bought in dozens are sold in pieces.
 * `factor` is how many base units one of this unit is.
 *
 * A box has no fixed factor: it holds as many pieces as the purchase says, so its factor comes with the
 * quantity rather than from this table.
 */
export const UNIT_BASES = {
  pieces: { base: "pieces", factor: 1 },
  dozens: { base: "pieces", factor: 12 },
  boxes: { base: "pieces", factor: null },
  kgs: { base: "kgs", factor: 1 },
  tons: { base: "kgs", factor: 1000 },
  liters: { base: "liters", factor: 1 },
} as const;

export type Unit = keyof typeof UNIT_BASES;

export const UNITS = Object.keys(UNIT_BASES) as [Unit, ...Unit[]];

export const unitSchema = z.enum(UNITS, {
  error: "Choose a unit: pieces, dozens, boxes, kgs, tons or liters.",
});

/**
 * What a good physically is, which decides how it can be counted: grain by weight, liquid by volume,
 * a package by the number of items. Every unit belongs to exactly one kind.
 */
export const PRODUCT_KINDS = {
  grain: { label: "Grain", units: ["kgs", "tons"] },
  liquid: { label: "Liquid", units: ["liters"] },
  package: { label: "Package", units: ["pieces", "dozens", "boxes"] },
} as const satisfies Record<string, { label: string; units: readonly Unit[] }>;

export type ProductKind = keyof typeof PRODUCT_KINDS;

export const PRODUCT_KIND_VALUES = Object.keys(PRODUCT_KINDS) as [ProductKind, ...ProductKind[]];

export const productKindSchema = z.enum(PRODUCT_KIND_VALUES, {
  error: "Choose what the product is: grain, liquid or package.",
});

/** The units a good of this kind can be bought or sold in. */
export function unitsForKind(kind: ProductKind): readonly Unit[] {
  return PRODUCT_KINDS[kind].units;
}

const KIND_BY_UNIT = new Map<string, ProductKind>(
  PRODUCT_KIND_VALUES.flatMap((kind) => PRODUCT_KINDS[kind].units.map((unit) => [unit as string, kind])),
);

/** The kind a unit belongs to. Base units are units too, so a stock line's unit also resolves. */
export function kindForUnit(unit: string): ProductKind | null {
  return KIND_BY_UNIT.get(unit) ?? null;
}

/** True when a quantity in this unit means nothing until the pieces in a box are known. */
export function needsBoxSize(unit: string): boolean {
  return Object.hasOwn(UNIT_BASES, unit) && UNIT_BASES[unit as Unit].factor === null;
}

/**
 * The base unit for a unit and the quantity converted to it. Both stay integers in thousandths.
 * `piecesPerBox` is required for boxes, and ignored for every other unit.
 */
export function toBaseQuantity(
  quantityMilli: number,
  unit: Unit,
  piecesPerBox?: number,
): { baseUnit: string; baseQuantityMilli: number } {
  const { base, factor } = UNIT_BASES[unit];
  const perUnit = factor ?? piecesPerBox;
  if (!perUnit) throw new Error(`A quantity in ${unit} needs to know how many pieces are in a box.`);
  return { baseUnit: base, baseQuantityMilli: quantityMilli * perUnit };
}
