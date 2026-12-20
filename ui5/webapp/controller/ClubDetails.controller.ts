import { Button$PressEvent } from "sap/m/Button";
import { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { SearchField$LiveChangeEvent } from "sap/m/SearchField";
import Table from "sap/m/Table";
import { Route$PatternMatchedEvent } from "sap/ui/core/routing/Route";
import Filter from "sap/ui/model/Filter";
import FilterOperator from "sap/ui/model/FilterOperator";
import JSONModel from "sap/ui/model/json/JSONModel";
import ListBinding from "sap/ui/model/ListBinding";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { NavigationData, IdRouteArguments } from "../model/Types";
import type { Entry } from "../model/generated/rest/Entry";
import BaseController from "./Base.controller";

/**
 * Displays a club and its entries, with links to club athletes, location, and race details.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class ClubDetailsController extends BaseController {
  private static readonly CLUB_MODEL: string = "club";
  private static readonly ENTRIES_MODEL: string = "entries";

  readonly formatter: Formatter = Formatter;
  private table: Table | undefined;
  private clubId?: number | string;

  /** Registers club and entry models and loads them when the club route matches. */
  override onInit(): void {
    super.getView()?.addStyleClass(super.getContentDensityClass());

    this.table = super.getView()?.byId("clubEntriesTable") as Table | undefined;

    super.setViewModel(new JSONModel(), ClubDetailsController.ENTRIES_MODEL);
    super.setViewModel(new JSONModel(), ClubDetailsController.CLUB_MODEL);

    super
      .getRouter()
      ?.getRoute(Routes.ClubDetails)
      ?.attachPatternMatched((event: Route$PatternMatchedEvent) => {
        super.runAsync(this.onPatternMatched(event), "Failed to load club details:");
      }, this);
  }

  /** Uses browser history to return, falling back to the clubs list, and clears the current club ID. */
  onNavBack(): void {
    super.navBack(Routes.Clubs);
    delete this.clubId;
  }

  /** Opens the map route focused on the current club. */
  onCityPress(): void {
    super.getRouter()?.navTo(Routes.MapClub, { clubId: this.clubId });
  }

  /** Opens the athletes list restricted to the current club. */
  onAthletesPress(): void {
    super.navToClubAthletes(this.clubId!);
  }

  /**
   * Opens the selected entry's race with list-navigation controls hidden and club details as the back target.
   *
   * @param oEvent - Selection event whose list item is bound to a club race entry.
   */
  onSelectionChange(oEvent: ListBase$SelectionChangeEvent): void {
    const entry = oEvent
      .getParameter("listItem")
      ?.getBindingContext(ClubDetailsController.ENTRIES_MODEL)
      ?.getObject() as Entry | undefined;
    if (!entry?.race) {
      return;
    }
    super.getComponentJSONModel(ModelNames.Race).setData(entry.race);
    const navData: NavigationData = { isFirst: false, isLast: false, disabled: true, back: Routes.ClubDetails };
    super.getComponentJSONModel(ModelNames.RaceNavigation).setData(navData);
    super.navToRaceDetails(entry.race.id);
  }

  /**
   * Refreshes both models and restores the triggering button whether loading succeeds or fails.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   * @returns A promise resolving after loading, feedback, and button restoration, including handled failures.
   */
  async onRefreshButtonPress(event: Button$PressEvent): Promise<void> {
    await super.refreshWithFeedback(
      event.getSource(),
      async () => {
        const [entries, club] = await this.loadData();
        return entries && club;
      },
      "Failed to refresh club details:"
    );
  }

  /**
   * Starts asynchronous club/entry reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(
      event.getSource(),
      async () => {
        const [entries, club] = await this.loadData();
        return entries && club;
      },
      "Failed to refresh club details:"
    );
  }

  /**
   * Applies or clears text-search constraints on the club's entries table.
   *
   * @param event - Live-change event containing the new search text; blank text clears search filters.
   */
  onSearchFieldLiveChange(event: SearchField$LiveChangeEvent): void {
    const query = event.getParameters().newValue?.trim();
    const searchFilters = query ? this.createSearchFilters(query) : [];

    const binding = this.table?.getBinding("items") as ListBinding | undefined;
    binding?.filter(searchFilters);
  }

  /**
   * Matches any crew member's name case-insensitively or the entry's race number.
   * Missing/non-array crews and missing/non-text names do not match the crew-name alternative.
   *
   * @param query - Trimmed search text applied to crew names and race numbers.
   * @returns One compound OR filter combining crew-name and race-number alternatives.
   */
  private createSearchFilters(query: string): Filter[] {
    const normalizedQuery = query.toLowerCase();
    return [
      new Filter({
        filters: [
          new Filter({
            path: "crew/",
            test: function (crews: unknown): boolean {
              if (!Array.isArray(crews)) {
                return false;
              }
              return crews.some((crew: unknown) => {
                if (typeof crew !== "object" || crew === null || !("athlete" in crew)) {
                  return false;
                }
                const athlete = crew.athlete;
                if (typeof athlete !== "object" || athlete === null) {
                  return false;
                }
                const firstName = "firstName" in athlete ? athlete.firstName : undefined;
                const lastName = "lastName" in athlete ? athlete.lastName : undefined;
                return (
                  (typeof firstName === "string" && firstName.toLowerCase().includes(normalizedQuery)) ||
                  (typeof lastName === "string" && lastName.toLowerCase().includes(normalizedQuery))
                );
              });
            }
          }),
          new Filter("race/number", FilterOperator.Contains, query)
        ],
        and: false
      })
    ];
  }

  /**
   * Captures the club ID before awaiting the initial detail load.
   *
   * @param event - Route match containing `clubId` in its arguments.
   * @returns A promise resolving after both detail requests settle; regatta-lookup failures reject.
   */
  private async onPatternMatched(event: Route$PatternMatchedEvent): Promise<void> {
    this.clubId = (event.getParameters().arguments as IdRouteArguments<"clubId">).clubId;
    await this.loadData();
  }

  /**
   * Refreshes club details and entries in parallel for the active regatta.
   *
   * @returns Update results in `[entries, club]` order.
   */
  private async loadData(): Promise<[boolean, boolean]> {
    const regatta = await super.getActiveRegatta();

    const clubUrl = `/api/regattas/${regatta.id}/clubs/${this.clubId}`;
    const entriesUrl = `/api/regattas/${regatta.id}/clubs/${this.clubId}/entries`;

    const clubModel = super.getViewJSONModel(ClubDetailsController.CLUB_MODEL);
    const entriesModel = super.getViewJSONModel(ClubDetailsController.ENTRIES_MODEL);

    return await Promise.all([
      super.updateJSONModel(entriesModel, entriesUrl),
      super.updateJSONModel(clubModel, clubUrl)
    ]);
  }
}
