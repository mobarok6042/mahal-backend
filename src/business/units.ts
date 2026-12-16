import { z } from "zod";

/**
 * Units a purchase or sale can use. Each unit belongs to one base unit, and stock is kept in that base unit.
 * So goods bought in tons and sold in kgs count against the same stock, and goods bought in dozens are sold in pieces.
 * `factor` is how many base units one of this unit is.
 */
export const UNIT_BASES = {
  pieces: { base: "pieces", factor: 1 },
  dozens: { base: "pieces", factor: 12 },
  kgs: { base: "kgs", factor: 1 },
  tons: { base: "kgs", factor: 1000 },
  liters: { base: "liters", factor: 1 },
} as const;

export type Unit = keyof typeof UNIT_BASES;

export const UNITS = Object.keys(UNIT_BASES) as [Unit, ...Unit[]];

export const unitSchema = z.enum(UNITS, { error: "Choose a unit: pieces, dozens, kgs, tons or liters." });

/** The base unit for a unit and the quantity converted to it. Both stay integers in thousandths. */
export function toBaseQuantity(quantityMilli: number, unit: Unit): { baseUnit: string; baseQuantityMilli: number } {
  const { base, factor } = UNIT_BASES[unit];
  return { baseUnit: base, baseQuantityMilli: quantityMilli * factor };
}
