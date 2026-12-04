// Options menu of the Gratis plan: shapes and limits (no zod here, so the browser editor stays light).
// Validation lives in ./schema.ts; the walk through the tree in ./step.ts.
export const MENU_MAX_DEPTH = 3;
export const MENU_MAX_OPTIONS = 9;
export const MENU_LABEL_MAX = 60;
export const MENU_ANSWER_MAX = 1000;
export const MENU_TEXT_MAX = 500;

export interface MenuOption {
  /** Stable id (the conversation remembers the path by id, so editing labels does not lose a customer's place). */
  id: string;
  label: string;
  /** Fixed answer sent when the customer picks this option ("" = only opens the sub-menu). */
  answer: string;
  /** Sub-menu (max MENU_MAX_DEPTH levels counting the root). */
  options: MenuOption[];
}

export interface Menu {
  /** First message: greeting + the root options. */
  greeting: string;
  /** Label of the "talk to a person" option added at the end of every level. */
  handoffLabel: string;
  options: MenuOption[];
}
