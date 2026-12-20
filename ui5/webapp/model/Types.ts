import type { RouteName } from "./Routes";
import type { Race as ApiRace } from "./generated/rest/Race";
import type { Heat as ApiHeat } from "./generated/rest/Heat";
import type { Entry as ApiEntry } from "./generated/rest/Entry";
import type { HeatResult } from "./generated/rest/HeatResult";
import type { Athlete as ApiAthlete } from "./generated/rest/Athlete";
import type { Club as ApiClub } from "./generated/rest/Club";
import type { Crew as ApiCrew } from "./generated/rest/Crew";
import type { AgeClass } from "./generated/rest/AgeClass";

export type { Regatta } from "./generated/rest/Regatta";
export type { Filters } from "./generated/rest/Filters";
export type { Race as RaceRow } from "./generated/rest/Race";
export type { Heat as HeatRow } from "./generated/rest/Heat";
export type { Athlete as AthleteRow } from "./generated/rest/Athlete";
export type { Club as ClubRow, Club as MapClub } from "./generated/rest/Club";
export type { Entry as EntryRow } from "./generated/rest/Entry";
export type { Notification } from "./generated/rest/Notification";
export type { Statistics } from "./generated/rest/Statistics";
export type { Monitoring as MonitoringData } from "./generated/monitoring/Monitoring";
export type { MonitoringEvent as MonitoringServerEvent } from "./generated/ws/MonitoringEvent";
export type { ClubConflictRace } from "./generated/rest/ClubConflictRace";

/**
 * UI-only models and formatter inputs derived from generated Rust contracts.
 * Complete communication types are re-exported from `generated`; do not duplicate their field types here.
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

/** Formatter inputs may contain only the fields needed for a label or highlight. */
export type Race = Partial<
  Pick<ApiRace, "number" | "shortLabel" | "comment" | "cancelled" | "state" | "distance" | "heatsCount" | "groupMode">
>;

export type Heat = Partial<Pick<ApiHeat, "label" | "dateTime" | "cancelled" | "state" | "roundCode" | "groupValue">> & {
  race?: { ageClass?: Partial<Pick<AgeClass, "numSubClasses">> };
};

export type Entry = Partial<
  Pick<ApiEntry, "shortLabel" | "cancelled" | "groupValue" | "boatNumber" | "comment" | "bib">
>;

export interface HeatEntry {
  entry: Entry;
  result?: Partial<Pick<HeatResult, "rankSort">>;
}

export interface Athlete extends Pick<ApiAthlete, "firstName" | "lastName" | "year"> {
  club: Club;
}

export type Club = Partial<Pick<ApiClub, "id" | "abbreviation" | "shortName" | "longName">>;

export interface Crew extends Partial<Pick<ApiCrew, "cox" | "pos">> {
  athlete: Athlete;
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

/** Credentials shared by the launchpad login model and the JSON login request. */
export type { Credentials as LoginCredentials } from "./generated/rest/Credentials";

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
