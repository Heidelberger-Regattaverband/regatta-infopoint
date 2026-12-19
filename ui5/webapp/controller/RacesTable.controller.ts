import { Button$PressEvent } from "sap/m/Button";
import { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { SearchField$LiveChangeEvent } from "sap/m/SearchField";
import Table from "sap/m/Table";
import ViewSettingsDialog from "sap/m/ViewSettingsDialog";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import Filter from "sap/ui/model/Filter";
import FilterOperator from "sap/ui/model/FilterOperator";
import JSONModel from "sap/ui/model/json/JSONModel";
import { EventBusChannels, EventBusEvents } from "../model/EventBus";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import { NavigationData, type Filters, type RaceRow, type Regatta } from "../model/Types";
import BaseTableController from "./BaseTable.controller";
import { insertFilterCategory } from "./FilterCategory";

/**
 * Race list with search, regatta-specific filters, sorting, and selection shared with race details.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class RacesTableController extends BaseTableController {
  private static readonly FILTER_DIALOG: string = "de.regatta_hd.infoportal.view.RacesFilterDialog";
  private static readonly SORT_DIALOG: string = "de.regatta_hd.infoportal.view.RacesSortDialog";
  private static readonly RACES_MODEL: string = "races";

  // Share category initialization across route/button calls; discard failures so a later visit can retry.
  private filterDialogPromise?: Promise<void>;

  readonly formatter: Formatter = Formatter;

  /** Configures table navigation, route-triggered loading, default sorting, and dynamic filter options. */
  onInit(): void {
    super.init(super.getView()?.byId("racesTable") as Table, EventBusChannels.Race, ModelNames.RaceNavigation);

    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.setViewModel(new JSONModel(), RacesTableController.RACES_MODEL);
    super
      .getRouter()
      ?.getRoute(Routes.Races)
      ?.attachMatched((_: Route$MatchedEvent) => {
        super.runAsync(this.loadRacesModel(), "Failed to load races:");
        super.runAsync(this.initFilterDialog(), "Failed to initialize race filter dialog:");
      }, this);

    super.sortTable("raceNumber", false, "number");
  }

  /**
   * Stores the selected race and its list position before opening details.
   *
   * @param event - Selection event whose list item is bound to the race to display.
   */
  onItemPress(event: ListBase$SelectionChangeEvent): void {
    const selectedItem = event.getParameter("listItem");
    const race = selectedItem?.getBindingContext(RacesTableController.RACES_MODEL)?.getObject() as RaceRow | undefined;
    if (!selectedItem || !race) {
      return;
    }
    const index = this.table.indexOfItem(selectedItem);
    const count = this.table.getItems().length;
    const navData: NavigationData = {
      isFirst: index === 0,
      isLast: index === count - 1,
      disabled: false,
      back: undefined
    };
    super.updateNavModel(navData);
    this.onItemChanged(race);
    super.navToRaceDetails(race.id);
  }

  /** Returns to the launchpad and reduces the growing threshold for the next visit. */
  onNavBack(): void {
    super.navToStartPage();
    // reduce table growing threshold to improve performance next time table is shown
    this.table.setGrowingThreshold(30);
  }

  /**
   * Applies trimmed text search together with the active dialog filters.
   *
   * @param event - Live-change event containing new search text; blank text removes only the search constraint.
   */
  onSearchFieldLiveChange(event: SearchField$LiveChangeEvent): void {
    const query: string | undefined = event.getParameters().newValue?.trim();
    if (query) {
      super.setSearchFilters(this.createSearchFilters(query));
    } else {
      super.setSearchFilters([]);
    }
    super.applyFilters();
  }

  /**
   * Ensures dynamic categories are ready before opening the race filtering dialog; retries failed initialization.
   *
   * @param _event - Filter-button press event; unused because the dialog is fixed for this controller.
   * @returns A promise resolving after the dialog opens or a loading failure is logged.
   */
  async onFilterButtonPress(_event: Button$PressEvent): Promise<void> {
    try {
      await this.initFilterDialog();
      const dialog = await super.getViewSettingsDialog(RacesTableController.FILTER_DIALOG);
      dialog.open();
    } catch (error) {
      console.error("Failed to load filter dialog:", error);
      super.showDataUpdatedMessage(false);
    }
  }

  /**
   * Clears dialog filters without discarding the current text search, even if the dialog cannot load.
   *
   * @param _event - Clear-filter press event; unused because all dialog filters are reset.
   * @returns A promise resolving after dialog reset is attempted and the remaining search filters are applied.
   */
  async onClearFilterPress(_event: Button$PressEvent): Promise<void> {
    try {
      const dialog = await super.getViewSettingsDialog(RacesTableController.FILTER_DIALOG);
      dialog.clearFilters();
    } catch (error) {
      console.error("Failed to load filter dialog:", error);
    }
    super.clearFilters();
    super.applyFilters();
  }

  /**
   * Opens the race sorting dialog, logging fragment-loading failures.
   *
   * @param _event - Sort-button press event; unused because the dialog is fixed for this controller.
   * @returns A promise resolving after the dialog opens or a loading failure is logged.
   */
  async onSortButtonPress(_event: Button$PressEvent): Promise<void> {
    try {
      const dialog = await super.getViewSettingsDialog(RacesTableController.SORT_DIALOG);
      dialog.open();
    } catch (error) {
      console.error("Failed to load sort dialog:", error);
    }
  }

  /**
   * Reloads races and restores the refresh button on both success and failure.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   * @returns A promise resolving after loading, feedback, and button restoration, including handled failures.
   */
  async onRefreshButtonPress(event: Button$PressEvent): Promise<void> {
    await super.refreshWithFeedback(event.getSource(), () => this.loadRacesModel(), "Failed to refresh races:");
  }

  /**
   * Starts asynchronous race reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadRacesModel(), "Failed to refresh races:");
  }

  /**
   * Updates the shared race model and notifies the visible detail view through the `race` event-bus channel.
   *
   * @param item - Selected race data to place in the component's shared race model.
   */
  protected onItemChanged(item: RaceRow): void {
    super.getComponentJSONModel(ModelNames.Race).setData(item);
    super.getEventBus()?.publish(EventBusChannels.Race, EventBusEvents.ItemChanged, {});
  }

  /**
   * Builds an OR search across race number, labels, and comment.
   *
   * @param query - Trimmed search text applied to each race search field.
   * @returns One compound OR filter combining all supported race search fields.
   */
  private createSearchFilters(query: string): Filter[] {
    return [
      new Filter({
        filters: [
          new Filter("number", FilterOperator.Contains, query),
          new Filter("shortLabel", FilterOperator.Contains, query),
          new Filter("longLabel", FilterOperator.Contains, query),
          new Filter("comment", FilterOperator.Contains, query)
        ],
        and: false
      })
    ];
  }

  /**
   * Initializes dynamic categories once, sharing in-flight work and permitting retries after failure.
   *
   * @returns A promise resolving after initialization; loading failures reject and clear the cached promise.
   */
  private initFilterDialog(): Promise<void> {
    this.filterDialogPromise ??= this.populateFilterDialog().catch((error: unknown) => {
      this.filterDialogPromise = undefined;
      throw error;
    });
    return this.filterDialogPromise;
  }

  /**
   * Adds backend-provided filter categories only when they contain multiple choices.
   *
   * @returns A promise resolving after the categories are populated; filter-data or dialog-loading failures reject.
   */
  private async populateFilterDialog(): Promise<void> {
    const filters: Filters = await super.getFilters();
    const viewSettingsDialog: ViewSettingsDialog = await super.getViewSettingsDialog(
      RacesTableController.FILTER_DIALOG
    );
    if (filters.boatClasses && filters.boatClasses.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "boatClass", text: "{i18n>common.boatClass}" },
        filters.boatClasses.map((boatClass) => ({
          text: `${boatClass.caption} (${boatClass.abbreviation})`,
          key: `boatClass/id___EQ___${boatClass.id}`
        })),
        0
      );
    }
    if (filters.ageClasses && filters.ageClasses.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "ageClass", text: "{i18n>common.ageClass}" },
        filters.ageClasses.map((ageClass) => ({
          text: `${ageClass.caption} ${ageClass.suffix}`,
          key: `ageClass/id___EQ___${ageClass.id}`
        })),
        1
      );
    }
    if (filters.distances && filters.distances.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "distance", text: "{i18n>common.distance}" },
        filters.distances.map((distance) => ({ text: distance + "m", key: `distance___EQ___${distance}` })),
        2
      );
    }
    if (filters.lightweight && filters.lightweight.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: false, key: "lightweight", text: "{i18n>common.lightweight}" },
        filters.lightweight.map((lightweight) => ({
          text: lightweight ? this.i18n("common.yes") : this.i18n("common.no"),
          key: `lightweight___EQ___${lightweight}`
        })),
        5
      );
    }
  }

  /**
   * Loads races for the active regatta into the view's list model.
   *
   * @returns Whether the list request succeeded; active-regatta loading failures still reject.
   */
  private async loadRacesModel(): Promise<boolean> {
    const regatta: Regatta = await super.getActiveRegatta();
    const url: string = `/api/regattas/${regatta.id}/races`;
    const racesModel: JSONModel = super.getViewJSONModel(RacesTableController.RACES_MODEL);
    return await super.updateJSONModel(racesModel, url);
  }
}
