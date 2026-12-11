/**
 * Shared types/constants for the screenshot annotation canvas.
 * Mirrors the WorkBuddy desktop screenshot editor toolbar exactly.
 */

/** The six tools exposed by the WorkBuddy overlay (there is no `blur` tool). */
export type AnnotationTool =
  | 'rectangle'
  | 'ellipse'
  | 'arrow'
  | 'freedraw'
  | 'mosaic'
  | 'text';

/** Fixed palette (order matters: matches the toolbar swatch order). */
export const ANNOTATION_COLORS = [
  '#fc5a4e',
  '#fcbb03ff',
  '#009172',
  '#2f80ed',
] as const;

/** Red is the initial colour of the WorkBuddy editor. */
export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_COLORS[0];

/** Fixed shape stroke width (CSS px). No line-width UI exists. */
export const ANNOTATION_STROKE_WIDTH = 3;

/** Fixed text font size (CSS px). */
export const ANNOTATION_FONT_SIZE = 20;

export interface Point {
  x: number;
  y: number;
}
