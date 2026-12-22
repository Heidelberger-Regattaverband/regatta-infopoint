/** Component-owned JSON models; the i18n ResourceModel and view-local models are excluded. */
export const ModelNames = {
  /** Session authentication state, username, and authorization scope. */
  Identity: "identity",
  /** UI5 device capabilities used by responsive layout and visibility bindings. */
  Device: "device",
  /** Shared read-only width presets for fixed-size table data columns. */
  ColumnWidths: "columnWidths",
  /** Independent table details selections and responsive toggle visibility. */
  TableSettings: "tableSettings",
  /** Active-regatta metadata shared across application views. */
  Regatta: "regatta",
  /** Backend-provided filter choices for the active regatta. */
  Filters: "filters",
  /** Race selected for the race detail view. */
  Race: "race",
  /** Race list-navigation state: first/last position, disabled flag, and back target. */
  RaceNavigation: "raceNav",
  /** Heat selected for the heat detail view. */
  Heat: "heat",
  /** Heat list-navigation state: first/last position, disabled flag, and back target. */
  HeatNavigation: "heatNav"
} as const;

/** Union of supported component JSON model names, derived from their constants. */
export type ComponentModelName = (typeof ModelNames)[keyof typeof ModelNames];
