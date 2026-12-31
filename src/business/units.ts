import { z } from "zod";

/**
 * Units a purchase or sale can use. Each unit belongs to one base unit, and stock is kept in that base unit.
 * So goods bought in tons and sold in kgs count against the same stock, and goods bought in dozens are sold in pieces.
 * `factor` is how many base units one of this unit is.
 *
 * Boxes are their own base: a box holds whatever the supplier put in it, so there is no honest factor between
 * boxes and pieces. Goods bought in boxes are sold in boxes.
 */
export const UNIT_BASES = {
  pieces: { base: "pieces", factor: 1 },
  dozens: { base: "pieces", factor: 12 },
  boxes: { base: "boxes", factor: 1 },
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

/** The base unit for a unit and the quantity converted to it. Both stay integers in thousandths. */
export function toBaseQuantity(quantityMilli: number, unit: Unit): { baseUnit: string; baseQuantityMilli: number } {
  const { base, factor } = UNIT_BASES[unit];
  return { baseUnit: base, baseQuantityMilli: quantityMilli * factor };
}
