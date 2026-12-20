import type { RouteName } from "./Routes";

/**
 * UI-only models, navigation state, and display constants.
 * Import REST and WebSocket contracts directly from `generated`; do not redefine or alias them here.
 *
 * @namespace de.regatta_hd.infoportal.model.Types
 */

/** List-selection state stored separately from backend race/heat payloads. */
export interface NavigationData {
  isFirst: boolean;
  isLast: boolean;
  disabled: boolean;
  /** Fallback back-navigation route; defaults to the canonical list route when omitted. */
  back?: RouteName;
}

/** Editable notification fields; UI5's selector can write a string key into the dialog model. */
export interface NotificationDraft {
  title: string;
  text?: string | null;
  priority: number | string;
  visible: boolean;
}

/** String identifiers supplied by UI5 route matching, before caller-specific conversion. */
export type IdRouteArguments<Key extends string> = Record<Key, string>;

export interface TableGroup {
  key: string;
}

/** Localized row produced from statistics or monitoring data. */
export interface MetricRow {
  name: string;
  value: number | string;
  group: string;
}

/** Flattened problem row with joined bib numbers. */
export interface ClubConflictRow {
  raceId: number;
  raceNumber: string;
  raceShortLabel: string;
  raceLongLabel: string;
  heatNumber: number;
  clubId: number;
  clubName: string;
  bibs: string;
}

/** Display constants for raw Aquarius race-state codes, not serialized Rust enums. */
export enum RaceState {
  Initial = 0,
  Scheduled = 1,
  Started = 2,
  Unknown = 3,
  Official = 4,
  Finished = 5,
  PhotoFinish = 6
}

/** Aquarius heat-state codes; the absence of value 3 is intentional. */
export enum HeatState {
  Initial = 0,
  Seeded = 1,
  Started = 2,
  Official = 4,
  Finished = 5,
  PhotoFinish = 6
}

/** Encoded age-group values displayed with localized age-class labels. */
export enum GroupValue {
  A = 0,
  B = 4,
  C = 8,
  D = 12,
  E = 16,
  F = 20,
  G = 24,
  H = 28,
  I = 32,
  J = 36
}
