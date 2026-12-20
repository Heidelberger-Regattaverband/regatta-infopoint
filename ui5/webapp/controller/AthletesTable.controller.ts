import { Button$PressEvent } from "sap/m/Button";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import ComboBox, { ComboBox$SelectionChangeEvent } from "sap/m/ComboBox";
import { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import { SearchField$LiveChangeEvent } from "sap/m/SearchField";
import Table from "sap/m/Table";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import Filter from "sap/ui/model/Filter";
import FilterOperator from "sap/ui/model/FilterOperator";
import JSONModel from "sap/ui/model/json/JSONModel";
import { Routes } from "../model/Routes";
import type { IdRouteArguments } from "../model/Types";
import type { Athlete } from "../model/generated/rest/Athlete";
import BaseTableController from "./BaseTable.controller";

/**
 * Athlete list supporting text search, club selection, and club-specific route navigation.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class AthletesTable extends BaseTableController<Athlete> {
  private static readonly ATHLETES_MODEL: string = "athletes";
  private static readonly CLUB_FILTER_MODEL: string = "clubFilter";

  private clubFilter: Filter | undefined;
  private selectedClubId: number | undefined;
  private textSearchFilters: Filter[] = [];

  /**
   * Registers list models and both athlete routes.
   * Club restrictions are applied synchronously, even if the requested club has no loaded athletes.
   */
  override onInit(): void {
    super.init(super.getView()?.byId("athletesTable") as Table);

    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.setViewModel(new JSONModel(), AthletesTable.ATHLETES_MODEL);
    super.setViewModel(new JSONModel([]), AthletesTable.CLUB_FILTER_MODEL);
    super
      .getRouter()
      ?.getRoute(Routes.Athletes)
      ?.attachMatched((_: Route$MatchedEvent) => {
        this.applyClubFilter();
        super.runAsync(this.loadModel(), "Failed to load athletes:");
      }, this);

    super
      .getRouter()
      ?.getRoute(Routes.ClubAthletes)
      ?.attachMatched((event: Route$MatchedEvent) => {
        const clubId = Number((event.getParameters().arguments as IdRouteArguments<"clubId"> | undefined)?.clubId);
        this.applyClubFilter(clubId);
        super.runAsync(this.loadModel(), "Failed to load club athletes:");
      }, this);

    super.sortTable("athleteLastNameCol", false, "lastName");
  }

  /** Uses browser history to return, falling back to the launchpad. */
  onNavBack(): void {
    super.navBack(Routes.StartPage);
  }

  /**
   * Updates text search while preserving the current club selection.
   *
   * @param event - Live-change event containing the new search text; blank text clears the text constraint.
   */
  onSearchFieldLiveChange(event: SearchField$LiveChangeEvent): void {
    const query = event.getParameters().newValue?.trim();
    this.textSearchFilters = query ? this.createSearchFilters(query) : [];
    this.applyAllFilters();
  }

  /**
   * Filters by the selected club's ID, combining it with the current text search.
   *
   * @param event - Selection event providing a club ID key; no selection removes the club constraint.
   */
  onClubSelectionChange(event: ComboBox$SelectionChangeEvent): void {
    const key = event.getParameters().selectedItem?.getKey() ?? "";
    this.applyClubFilter(key ? Number(key) : undefined);
  }

  /**
   * Opens the athlete sorting dialog, logging fragment-loading failures.
   *
   * @param _event - Sort-button press event; unused because the dialog has no source-specific configuration.
   * @returns A promise resolving after the dialog opens or a loading failure is logged.
   */
  async onSortButtonPress(_event: Button$PressEvent): Promise<void> {
    try {
      const dialog = await super.getViewSettingsDialog("de.regatta_hd.infoportal.view.AthletesSortDialog");
      dialog.open();
    } catch (error) {
      console.error("Failed to load sort dialog:", error);
    }
  }

  /**
   * Reloads athletes and club choices, restoring the refresh button even when loading fails.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   * @returns A promise resolving after loading, feedback, and button restoration, including handled failures.
   */
  async onRefreshButtonPress(event: Button$PressEvent): Promise<void> {
    await super.refreshWithFeedback(event.getSource(), () => this.loadModel(), "Failed to refresh athletes:");
  }

  /**
   * Starts asynchronous athlete reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadModel(), "Failed to refresh athletes:");
  }

  /**
   * Opens details for the selected athlete.
   *
   * @param event - Selection event whose list item is bound to an athlete with a backend ID.
   */
  onItemPress(event: ListBase$SelectionChangeEvent): void {
    const athlete = event.getParameters().listItem?.getBindingContext(AthletesTable.ATHLETES_MODEL)?.getObject() as
      Athlete | undefined;
    if (!athlete) {
      return;
    }
    super.navToAthleteDetails(athlete.id);
  }

  /**
   * No-op base-table hook; selecting an athlete navigates directly rather than updating shared detail state.
   *
   * @param _item - Selected athlete data; unused because no shared detail state is maintained.
   */
  protected onItemChanged(_item: Athlete): void {
    // nothing to do yet
  }

  /**
   * Replaces the club restriction independently of the loaded athletes and synchronizes the selector.
   *
   * @param clubId - Backend club ID to match; omitted to remove the restriction.
   */
  private applyClubFilter(clubId?: number): void {
    this.selectedClubId = clubId;
    this.clubFilter = clubId !== undefined ? new Filter("club/id", FilterOperator.EQ, clubId) : undefined;
    this.synchronizeClubSelection();
    this.applyAllFilters();
  }

  /** Uses the current selection, not a completed request's route, when club choices change. */
  private synchronizeClubSelection(): void {
    const comboBox = super.getView()?.byId("clubComboBox") as ComboBox | undefined;
    // A nonexistent key alone leaves the previous visual selection intact in UI5.
    comboBox?.setSelectedKey("");
    if (this.selectedClubId !== undefined) {
      comboBox?.setSelectedKey(String(this.selectedClubId));
    }
  }

  /** Applies text-search alternatives and the optional club constraint together through the base table binding. */
  private applyAllFilters(): void {
    const allFilters = [...this.textSearchFilters];
    if (this.clubFilter) {
      allFilters.push(this.clubFilter);
    }
    super.setSearchFilters(allFilters);
    super.applyFilters();
  }

  /**
   * Builds an OR search over athlete and club names, city, abbreviation, and exact birth year.
   *
   * @param query - Trimmed search text applied to each search alternative.
   * @returns One compound OR filter combining all supported athlete and club search fields.
   */
  private createSearchFilters(query: string): Filter[] {
    return [
      new Filter({
        filters: [
          new Filter("lastName", FilterOperator.Contains, query),
          new Filter("firstName", FilterOperator.Contains, query),
          new Filter("year", FilterOperator.EQ, query),
          new Filter("club/shortName", FilterOperator.Contains, query),
          new Filter("club/longName", FilterOperator.Contains, query),
          new Filter("club/abbreviation", FilterOperator.Contains, query),
          new Filter("club/city", FilterOperator.Contains, query)
        ],
        and: false
      })
    ];
  }

  /**
   * Builds alphabetically sorted club choices, deduplicated by ID, from the loaded athletes.
   * Equal display names include their IDs so that users can distinguish the choices.
   * The choice model's list-binding limit follows the collection size so every club can be selected.
   *
   * @param athletesModel - Model containing the athlete array from which club choices are derived.
   */
  private populateClubFilterModel(athletesModel: JSONModel): void {
    const data: unknown = athletesModel.getData();
    const athletes = Array.isArray(data) ? (data as (Athlete | null)[]) : [];
    const clubs = new Map<number, string>();
    athletes.forEach((athlete) => {
      const club = athlete?.club;
      if (club?.id != null) {
        clubs.set(club.id as number, club.shortName || club.longName || String(club.id));
      }
    });
    const nameCounts = new Map<string, number>();
    clubs.forEach((name) => nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1));
    const items: { key: string; text: string }[] = [];
    clubs.forEach((name, id) => {
      items.push({ key: String(id), text: (nameCounts.get(name) ?? 0) > 1 ? `${name} (${id})` : name });
    });
    items.sort((a, b) => a.text.localeCompare(b.text));

    const clubFilterModel = super.getViewJSONModel(AthletesTable.CLUB_FILTER_MODEL);
    clubFilterModel.setSizeLimit(Math.max(1, items.length));
    clubFilterModel.setData(items);
    this.synchronizeClubSelection();
  }

  /**
   * Loads athletes for the active regatta and rebuilds club choices only after a successful request.
   *
   * @returns Whether the athlete request succeeded for a still-live view; active-regatta loading failures still reject.
   */
  private async loadModel(): Promise<boolean> {
    const view = super.getView();
    const regatta = await super.getActiveRegatta();
    if (view?.isDestroyed() !== false) {
      return false;
    }
    const url = `/api/regattas/${regatta.id}/athletes`;
    const athletesModel = super.getViewJSONModel(AthletesTable.ATHLETES_MODEL);
    const succeeded = await super.updateJSONModel(athletesModel, url);

    if (succeeded && !view.isDestroyed()) {
      this.populateClubFilterModel(athletesModel);
      return true;
    }

    return false;
  }
}
