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
import { NavigationData, type Filters, type HeatRow, type Regatta } from "../model/Types";
import BaseTableController from "./BaseTable.controller";
import { insertFilterCategory } from "./FilterCategory";

/**
 * Heat list with schedule-based sorting, search, dynamic filters, and selection shared with heat details.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class HeatsTableController extends BaseTableController {
  private static readonly FILTER_DIALOG: string = "de.regatta_hd.infoportal.view.HeatsFilterDialog";
  private static readonly SORT_DIALOG: string = "de.regatta_hd.infoportal.view.HeatsSortDialog";
  private static readonly HEATS_MODEL: string = "heats";

  // Share category initialization across route/button calls; discard failures so a later visit can retry.
  private filterDialogPromise?: Promise<void>;

  readonly formatter: Formatter = Formatter;

  /** Configures table navigation, route-triggered loading, chronological sorting, and dynamic filter options. */
  onInit(): void {
    super.init(super.getView()?.byId("heatsTable") as Table, EventBusChannels.Heat, ModelNames.HeatNavigation);

    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.setViewModel(new JSONModel(), HeatsTableController.HEATS_MODEL);
    super
      .getRouter()
      ?.getRoute(Routes.Heats)
      ?.attachMatched((_: Route$MatchedEvent) => {
        super.runAsync(this.loadHeatsModel(), "Failed to load heats:");
        super.runAsync(this.initFilterDialog(), "Failed to initialize heat filter dialog:");
      }, this);

    super.sortTable("heatDateTime", false, "dateTime");
  }

  /**
   * Stores the selected heat and its list position before opening details.
   *
   * @param event - Selection event whose list item is bound to the heat to display.
   */
  onItemPress(event: ListBase$SelectionChangeEvent): void {
    const selectedItem = event.getParameter("listItem");
    const heat = selectedItem?.getBindingContext(HeatsTableController.HEATS_MODEL)?.getObject() as HeatRow | undefined;
    if (!selectedItem || !heat) {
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
    this.onItemChanged(heat);
    super.navToHeatDetails(heat.id);
  }

  /** Returns to the launchpad and reduces the growing threshold for the next visit. */
  onNavBack(): void {
    super.navToStartPage();
    // reduce table growing threshold to improve performance next time table is shown
    this.table.setGrowingThreshold(30);
  }

  /**
   * Applies trimmed race-related text search together with the active heat-dialog filters.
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
   * Reloads heats and restores the refresh button on both success and failure.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   * @returns A promise resolving after loading, feedback, and button restoration, including handled failures.
   */
  async onRefreshButtonPress(event: Button$PressEvent): Promise<void> {
    await super.refreshWithFeedback(event.getSource(), () => this.loadHeatsModel(), "Failed to refresh heats:");
  }

  /**
   * Starts asynchronous heat reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadHeatsModel(), "Failed to refresh heats:");
  }

  /**
   * Updates the shared heat model and notifies the visible detail view through the `heat` event-bus channel.
   *
   * @param item - Selected heat data to place in the component's shared heat model.
   */
  protected onItemChanged(item: HeatRow): void {
    super.getComponentJSONModel(ModelNames.Heat).setData(item);
    super.getEventBus()?.publish(EventBusChannels.Heat, EventBusEvents.ItemChanged, {});
  }

  /**
   * Opens the heat sorting dialog, logging fragment-loading failures.
   *
   * @param _event - Sort-button press event; unused because the dialog is fixed for this controller.
   * @returns A promise resolving after the dialog opens or a loading failure is logged.
   */
  async onSortButtonPress(_event: Button$PressEvent): Promise<void> {
    try {
      const dialog = await super.getViewSettingsDialog(HeatsTableController.SORT_DIALOG);
      dialog.open();
    } catch (error) {
      console.error("Failed to load sort dialog:", error);
    }
  }

  /**
   * Ensures dynamic categories are ready before opening the heat filtering dialog; retries failed initialization.
   *
   * @param _event - Filter-button press event; unused because the dialog is fixed for this controller.
   * @returns A promise resolving after the dialog opens or a loading failure is logged.
   */
  async onFilterButtonPress(_event: Button$PressEvent): Promise<void> {
    try {
      await this.initFilterDialog();
      const dialog = await super.getViewSettingsDialog(HeatsTableController.FILTER_DIALOG);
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
      const dialog = await super.getViewSettingsDialog(HeatsTableController.FILTER_DIALOG);
      dialog.clearFilters();
    } catch (error) {
      console.error("Failed to load filter dialog:", error);
    }
    super.clearFilters();
    super.applyFilters();
  }

  /**
   * Builds an OR search across the heat's race number, labels, and comment.
   *
   * @param query - Trimmed search text applied to each race search field.
   * @returns One compound OR filter combining all supported race search fields for the heat list.
   */
  private createSearchFilters(query: string): Filter[] {
    return [
      new Filter({
        filters: [
          new Filter("race/number", FilterOperator.Contains, query),
          new Filter("race/shortLabel", FilterOperator.Contains, query),
          new Filter("race/longLabel", FilterOperator.Contains, query),
          new Filter("race/comment", FilterOperator.Contains, query)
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
   * Adds multi-choice date, block, and race categories using keys decoded by the base table controller.
   *
   * @returns A promise resolving after the categories are populated; filter-data or dialog-loading failures reject.
   */
  private async populateFilterDialog(): Promise<void> {
    const filters: Filters = await super.getFilters();
    const viewSettingsDialog: ViewSettingsDialog = await super.getViewSettingsDialog(
      HeatsTableController.FILTER_DIALOG
    );
    if (filters.dates && filters.dates.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "day", text: "{i18n>common.day}" },
        filters.dates.map((date) => ({
          text: Formatter.weekDayDateLabel(date),
          key: `dateTime___Contains___${date}`
        })),
        0
      );
    }
    if (filters.blocks && filters.blocks.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "block", text: "Block" },
        filters.blocks.map((block) => ({
          text: `${Formatter.dayTimeIsoLabel(block.begin)} - ${Formatter.dayTimeIsoLabel(block.end)}: ${block.heats} {i18n>common.heats}`,
          key: `dateTime___BT___${block.begin}___${block.end}`
        })),
        1
      );
    }
    if (filters.boatClasses && filters.boatClasses.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "boatClass", text: "{i18n>common.boatClass}" },
        filters.boatClasses.map((boatClass) => ({
          text: `${boatClass.caption} (${boatClass.abbreviation})`,
          key: `race/boatClass/id___EQ___${boatClass.id}`
        })),
        2
      );
    }
    if (filters.ageClasses && filters.ageClasses.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "ageClass", text: "{i18n>common.ageClass}" },
        filters.ageClasses.map((ageClass) => ({
          text: `${ageClass.caption} ${ageClass.suffix}`,
          key: `race/ageClass/id___EQ___${ageClass.id}`
        })),
        3
      );
    }
    if (filters.distances && filters.distances.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "distance", text: "{i18n>common.distance}" },
        filters.distances.map((distance) => ({ text: distance + "m", key: `race/distance___EQ___${distance}` })),
        5
      );
    }
    if (filters.rounds && filters.rounds.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: true, key: "round", text: "{i18n>common.round}" },
        filters.rounds.map((round) => ({
          text: Formatter.roundLabel(round.code),
          key: `roundCode___EQ___${round.code}`
        })),
        6
      );
    }
    if (filters.lightweight && filters.lightweight.length > 1) {
      insertFilterCategory(
        viewSettingsDialog,
        { multiSelect: false, key: "lightweight", text: "{i18n>common.lightweight}" },
        filters.lightweight.map((lightweight) => ({
          text: lightweight ? this.i18n("common.yes") : this.i18n("common.no"),
          key: `race/lightweight___EQ___${lightweight}`
        })),
        7
      );
    }
  }

  /**
   * Loads heats for the active regatta into the view's list model.
   *
   * @returns Whether the list request succeeded; active-regatta loading failures still reject.
   */
  private async loadHeatsModel(): Promise<boolean> {
    const regatta: Regatta = await super.getActiveRegatta();
    const url: string = `/api/regattas/${regatta.id}/heats`;
    const heatsModel: JSONModel = super.getViewJSONModel(HeatsTableController.HEATS_MODEL);
    return await super.updateJSONModel(heatsModel, url);
  }
}
