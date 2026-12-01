import * as chat from "#compiled/chat/index.js";

/** Visual style of a {@link Button} or {@link LinkButton}. */
export type ButtonStyle = "primary" | "danger" | "default";

/** Clickable button inside an {@link Actions} row, created with {@link Button}. */
export interface ButtonElement {
  actionType?: "action" | "modal";
  callbackUrl?: string;
  disabled?: boolean;
  id: string;
  label: string;
  style?: ButtonStyle;
  tooltip?: string;
  type: "button";
  value?: string;
  visibleTo?: string[];
}

/** Button that opens a URL, created with {@link LinkButton}. */
export interface LinkButtonElement {
  id?: string;
  label: string;
  style?: ButtonStyle;
  tooltip?: string;
  type: "link-button";
  url: string;
  visibleTo?: string[];
}

/** One choice in a {@link Select} or {@link RadioSelect}, created with {@link SelectOption}. */
export interface SelectOptionElement {
  description?: string;
  label: string;
  value: string;
}

/** Dropdown menu of fixed choices, created with {@link Select}. */
export interface SelectElement {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
  placeholder?: string;
  type: "select";
}

/** Radio button group of fixed choices, created with {@link RadioSelect}. */
export interface RadioSelectElement {
  dispatchAction?: boolean;
  id: string;
  initialOption?: string;
  label: string;
  optional?: boolean;
  options: SelectOptionElement[];
  type: "radio_select";
}

/** Row of buttons and select controls, created with {@link Actions}. */
export interface ActionsElement {
  children: (ButtonElement | LinkButtonElement | SelectElement | RadioSelectElement)[];
  type: "actions";
}

type CardWidth = "default" | "full";

/** Display style of a {@link CardText} block. */
export type TextStyle = "plain" | "bold" | "muted";

/** Horizontal alignment of a {@link Table} column. */
export type TableAlignment = "left" | "center" | "right";
type TableGridStyle = "default" | "emphasis" | "accent" | "good" | "attention" | "warning";
type TableVerticalAlignment = "top" | "center" | "bottom";

/** Options for {@link Table}: column headers, rows of cell text, and optional layout settings. */
export interface TableOptions {
  align?: TableAlignment[];
  caption?: string;
  gridLines?: boolean;
  gridStyle?: TableGridStyle;
  headers: string[];
  pageSize?: number;
  rows: string[][];
  verticalAlign?: TableVerticalAlignment;
  widths?: number[];
}

type ChartDefinition =
  | { segments: { label: string; value: number }[]; type: "pie" }
  | {
      categories: string[];
      series: { data: { label: string; value: number }[]; name: string }[];
      type: "area" | "bar" | "line";
      xLabel?: string;
      yLabel?: string;
    };

/** Options for {@link Card}: an optional title, subtitle, header image, width, and child elements. */
export interface CardOptions {
  children?: CardChild[];
  imageUrl?: string;
  subtitle?: string;
  title?: string;
  width?: CardWidth;
}

/** Any element that can appear inside a {@link Card} or {@link Section}. */
export type CardChild =
  | TextElement
  | ImageElement
  | DividerElement
  | ActionsElement
  | SectionElement
  | FieldsElement
  | LinkElement
  | TableElement
  | ChartElement;

/** Block of Slack mrkdwn text, created with {@link CardText}. */
export interface TextElement {
  content: string;
  style?: TextStyle;
  type: "text";
}

/** Image shown in a card, created with {@link Image}. */
export interface ImageElement {
  alt?: string;
  type: "image";
  url: string;
}

/** Horizontal rule between card elements, created with {@link Divider}. */
export interface DividerElement {
  type: "divider";
}

/** Group of card elements, created with {@link Section}. */
export interface SectionElement {
  children: CardChild[];
  type: "section";
}

/** One labeled value inside {@link Fields}, created with {@link Field}. */
export interface FieldElement {
  label: string;
  type: "field";
  value: string;
}

/** Group of labeled values, created with {@link Fields}. */
export interface FieldsElement {
  children: FieldElement[];
  type: "fields";
}

/** Inline link in a card, created with {@link CardLink}. */
export interface LinkElement {
  label: string;
  type: "link";
  url: string;
}

/** Table of rows and columns, created with {@link Table}. */
export interface TableElement extends TableOptions {
  type: "table";
}

interface ChartElement {
  chart: ChartDefinition;
  title: string;
  type: "chart";
}

/** Root card layout, created with {@link Card} and posted with `thread.post({ card })`. */
export interface CardElement {
  children: CardChild[];
  imageUrl?: string;
  subtitle?: string;
  title?: string;
  type: "card";
  width?: CardWidth;
}

/** Options for {@link Button}. `id` identifies the button in `onInteraction`, and `value` is passed back when it is clicked. */
export type ButtonOptions = Omit<ButtonElement, "type">;

/** Options for {@link LinkButton}: the label and the URL to open. */
export type LinkButtonOptions = Omit<LinkButtonElement, "type">;

/** Options for {@link Select}. `id` identifies the control in `onInteraction`. */
export type SelectOptions = Omit<SelectElement, "type">;

/** Options for {@link RadioSelect}. `id` identifies the control in `onInteraction`. */
export type RadioSelectOptions = Omit<RadioSelectElement, "type">;

/** File to attach to a posted card. */
export interface FileUpload {
  data: Buffer | Blob | ArrayBuffer;
  filename: string;
  mimeType?: string;
}

/** Message that posts a card with `thread.post`. When `fallbackText` is omitted, eve derives the notification text from the card. */
export interface PostableCard {
  aiGenerated?: boolean;
  card: CardElement;
  fallbackText?: string;
  files?: FileUpload[];
}

/** Groups buttons, link buttons, and select controls into one row of a card. */
export const Actions: (children: ActionsElement["children"]) => ActionsElement = chat.Actions as (
  children: ActionsElement["children"],
) => ActionsElement;
/** Creates a button whose clicks reach your channel's `onInteraction` handler. */
export const Button: (options: ButtonOptions) => ButtonElement = chat.Button as (
  options: ButtonOptions,
) => ButtonElement;
/** Creates a card, the root layout for a rich Slack message built from typed elements. */
export const Card: (options?: CardOptions) => CardElement = chat.Card as (
  options?: CardOptions,
) => CardElement;
/** Creates a link with a label for use inside a card. */
export const CardLink: (options: { url: string; label: string }) => LinkElement =
  chat.CardLink as (options: { url: string; label: string }) => LinkElement;
/** Creates a block of Slack mrkdwn text, optionally styled bold or muted. */
export const CardText: (content: string, options?: { style?: TextStyle }) => TextElement =
  chat.CardText as (content: string, options?: { style?: TextStyle }) => TextElement;
/** Creates a horizontal rule between card elements. */
export const Divider: () => DividerElement = chat.Divider;
/** Creates one labeled value for {@link Fields}. */
export const Field: (options: { label: string; value: string }) => FieldElement = chat.Field;
/** Groups {@link Field} values into a compact labeled list. */
export const Fields: (children: FieldElement[]) => FieldsElement = chat.Fields as (
  children: FieldElement[],
) => FieldsElement;
/** Creates an image element from a URL with optional alt text. */
export const Image: (options: { url: string; alt?: string }) => ImageElement = chat.Image;
/** Creates a button that opens a URL. */
export const LinkButton: (options: LinkButtonOptions) => LinkButtonElement = chat.LinkButton as (
  options: LinkButtonOptions,
) => LinkButtonElement;
/** Creates a radio button group of fixed choices for use inside {@link Actions}. */
export const RadioSelect: (options: RadioSelectOptions) => RadioSelectElement =
  chat.RadioSelect as (options: RadioSelectOptions) => RadioSelectElement;
/** Groups card elements together. */
export const Section: (children: CardChild[]) => SectionElement = chat.Section as (
  children: CardChild[],
) => SectionElement;
/** Creates a dropdown menu of fixed choices for use inside {@link Actions}. */
export const Select: (options: SelectOptions) => SelectElement = chat.Select as (
  options: SelectOptions,
) => SelectElement;
/** Creates one choice for {@link Select} or {@link RadioSelect}. */
export const SelectOption: (options: {
  label: string;
  value: string;
  description?: string;
}) => SelectOptionElement = chat.SelectOption;
/** Creates a table from column headers and rows of cell text. */
export const Table: (options: TableOptions) => TableElement = chat.Table;
