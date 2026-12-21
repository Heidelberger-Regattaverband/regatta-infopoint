import Log from "sap/base/Log";
import Column from "sap/m/Column";
import Table from "sap/m/Table";
import Text from "sap/m/Text";
import ViewSettingsDialog, { ViewSettingsDialog$ConfirmEvent } from "sap/m/ViewSettingsDialog";
import ViewSettingsItem from "sap/m/ViewSettingsItem";
import CustomData from "sap/ui/core/CustomData";
import { SortOrder } from "sap/ui/core/library";
import Filter from "sap/ui/model/Filter";
import FilterOperator from "sap/ui/model/FilterOperator";
import ListBinding from "sap/ui/model/ListBinding";
import Sorter from "sap/ui/model/Sorter";
import { EventBusEvents, type EventBusChannel } from "../model/EventBus";
import type { ComponentModelName } from "../model/ModelNames";
import type { NavigationData } from "../model/Types";
import BaseController from "./Base.controller";

/**
 * Reusable table filtering, sorting, dialog loading, and list-to-detail navigation.
 * Subclasses initialize the table and implement {@link onItemChanged} for their selected data.
 * The Row type parameter describes the bound data passed to the subclass's selection hook.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default abstract class BaseTableController<Row = unknown> extends BaseController {
  /**
   * Memoises in-flight {@link Fragment.load} promises per fragment name so that
   * concurrent callers of {@link getViewSettingsDialog} share the same load and
   * do not each create a duplicate dialog. Cached per controller because dialogs belong to its view.
   */
  private readonly viewSettingsDialogPromises: Map<string, Promise<ViewSettingsDialog>> = new Map<
    string,
    Promise<ViewSettingsDialog>
  >();

  // Each subclass assigns its view's table through init() during UI5's onInit hook.
  protected table!: Table;
  private filters: Filter[] = [];
  private searchFilters: Filter[] = [];
  private filterDialogPromise: Promise<void> | undefined;
  private bindingModel = "";
  /**
   * Identifier of the event-bus channel this controller subscribed to in {@link init}.
   * Stored so {@link onExit} can unsubscribe symmetrically and avoid memory leaks
   * across view destroy/recreate cycles.
   */
  private channelId: EventBusChannel | undefined;
  /**
   * Name of the component-level navigation `JSONModel` (`raceNav` / `heatNav`)
   * that {@link setCurrentItem} updates with `{ isFirst, isLast }`. Keeping the
   * navigation state in a dedicated model — rather than mutating the bound data
   * objects with a `_nav` property — avoids leaking UI metadata into the
   * backend payload.
   */
  private navModelName: ComponentModelName | undefined;

  /**
   * Configures the table binding and optional event-bus navigation.
   *
   * @param table - Table whose items are bound to the list model.
   * @param channelId - Optional supported channel for first, previous, next, and last selection commands.
   * @param navModelName - Optional component model receiving detail-navigation state.
   */
  protected init(table: Table, channelId?: EventBusChannel, navModelName?: ComponentModelName): void {
    this.table = table;

    // Store the named model bound to the items, e.g. races or heats, not the binding path.
    this.bindingModel = this.table.getBindingInfo("items").model ?? "";

    if (channelId) {
      this.channelId = channelId;
      const bus = super.getEventBus();
      bus?.subscribe(channelId, EventBusEvents.First, this.onFirstItemEvent, this);
      bus?.subscribe(channelId, EventBusEvents.Previous, this.onPreviousItemEvent, this);
      bus?.subscribe(channelId, EventBusEvents.Next, this.onNextItemEvent, this);
      bus?.subscribe(channelId, EventBusEvents.Last, this.onLastItemEvent, this);
    }

    this.navModelName = navModelName;
  }

  /**
   * Unsubscribes from the event-bus channel registered in {@link init} so that
   * the controller (and the `Table` it references) can be garbage-collected
   * when the view is destroyed.
   */
  override onExit(): void {
    Log.debug(`BaseTableController.onExit: unsubscribing from event bus channel ${this.channelId}`);
    if (this.channelId) {
      const bus = super.getEventBus();
      bus?.unsubscribe(this.channelId, EventBusEvents.First, this.onFirstItemEvent, this);
      bus?.unsubscribe(this.channelId, EventBusEvents.Previous, this.onPreviousItemEvent, this);
      bus?.unsubscribe(this.channelId, EventBusEvents.Next, this.onNextItemEvent, this);
      bus?.unsubscribe(this.channelId, EventBusEvents.Last, this.onLastItemEvent, this);
      this.channelId = undefined;
    }
    // UI5's abstract lifecycle hook has no guaranteed runtime implementation.
    super.onExit?.();
  }

  /**
   * Selects the first rendered table row in response to a navigation command.
   *
   * @param _channelId - Publishing event-bus channel; unused because the table is already configured.
   * @param _eventId - Navigation event name; unused by this dedicated handler.
   * @param _parametersMap - Event payload; unused because selection needs no additional arguments.
   */
  private onFirstItemEvent(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    const index = this.table.indexOfItem(this.table.getSelectedItem());
    if (index !== 0) {
      this.setCurrentItem(0);
    }
  }

  /**
   * Expands the growing threshold and selects the last currently rendered table row.
   *
   * @param _channelId - Publishing event-bus channel; unused because the table is already configured.
   * @param _eventId - Navigation event name; unused by this dedicated handler.
   * @param _parametersMap - Event payload; unused because selection needs no additional arguments.
   */
  private onLastItemEvent(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    this.growTable(400);
    const index = this.table.indexOfItem(this.table.getSelectedItem());
    const lastIndex = this.table.getItems().length - 1;
    if (index !== lastIndex) {
      this.setCurrentItem(lastIndex);
    }
  }

  /**
   * Selects the preceding table row without moving before the first row.
   *
   * @param _channelId - Publishing event-bus channel; unused because the table is already configured.
   * @param _eventId - Navigation event name; unused by this dedicated handler.
   * @param _parametersMap - Event payload; unused because selection needs no additional arguments.
   */
  private onPreviousItemEvent(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    const index = this.table.indexOfItem(this.table.getSelectedItem());
    const previousIndex = index > 1 ? index - 1 : 0;
    if (index !== previousIndex) {
      this.setCurrentItem(previousIndex);
    }
  }

  /**
   * Selects the next table row and expands the growing threshold near the loaded boundary.
   *
   * @param _channelId - Publishing event-bus channel; unused because the table is already configured.
   * @param _eventId - Navigation event name; unused by this dedicated handler.
   * @param _parametersMap - Event payload; unused because selection needs no additional arguments.
   */
  private onNextItemEvent(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    const index = this.table.indexOfItem(this.table.getSelectedItem());
    const items = this.table.getItems();
    const nextIndex = index < items.length - 1 ? index + 1 : index;
    if (index !== nextIndex) {
      this.growTable(nextIndex);
      this.setCurrentItem(nextIndex);
    }
  }

  /**
   * Loads a settings dialog once per view and attaches it as a dependent.
   * Concurrent calls share the same promise; failed loads are discarded so later calls can retry.
   *
   * @param dialogFragmentName - Fully qualified fragment module name.
   * @returns The cached or newly loaded dialog.
   * @throws The fragment-loading error when loading fails.
   */
  protected async getViewSettingsDialog(dialogFragmentName: string): Promise<ViewSettingsDialog> {
    // Memoise the in-flight load so concurrent callers share the same promise
    // instead of each kicking off a duplicate Fragment.load.
    let pending = this.viewSettingsDialogPromises.get(dialogFragmentName);
    if (!pending) {
      pending = this.loadFragment({ name: dialogFragmentName })
        .then((loaded) => {
          const dialog = loaded as ViewSettingsDialog;
          dialog.addStyleClass(super.getContentDensityClass());
          return dialog;
        })
        .catch((error: unknown) => {
          // Drop the rejected promise so a future call can retry the load.
          this.viewSettingsDialogPromises.delete(dialogFragmentName);
          throw error;
        });
      this.viewSettingsDialogPromises.set(dialogFragmentName, pending);
    }
    return pending;
  }

  /**
   * Shares filter-category initialization between route and button callbacks.
   * A failed initialization is discarded so a later call can retry it.
   *
   * @param populate - Loader that adds this controller's dynamic filter categories.
   * @returns The cached promise resolving when all categories are ready.
   * @throws The population error when initialization fails.
   */
  protected initializeFilterDialog(populate: () => Promise<void>): Promise<void> {
    this.filterDialogPromise ??= populate().catch((error: unknown) => {
      this.filterDialogPromise = undefined;
      throw error;
    });
    return this.filterDialogPromise;
  }

  /**
   * Opens a filtering dialog only after its categories are ready.
   * Initialization/loading failures are logged and reported without opening an incomplete dialog.
   *
   * @param name - Fully qualified filter-dialog fragment name.
   * @param initialize - Callback ensuring that the dynamic categories have been populated.
   * @returns A promise resolving after opening or handled failure feedback.
   */
  protected async openFilterDialog(name: string, initialize: () => Promise<void>): Promise<void> {
    try {
      await initialize();
      (await this.getViewSettingsDialog(name)).open();
    } catch (error) {
      console.error("Failed to load filter dialog:", error);
      this.showDataUpdatedMessage(false);
    }
  }

  /**
   * Clears dialog filters and reapplies the current text search.
   * Local filters are cleared even when the dialog fragment cannot load.
   *
   * @param name - Fully qualified filter-dialog fragment name.
   * @returns A promise resolving after the reset attempt and binding update.
   */
  protected async clearFilterDialog(name: string): Promise<void> {
    try {
      (await this.getViewSettingsDialog(name)).clearFilters();
    } catch (error) {
      console.error("Failed to load filter dialog:", error);
    }
    this.clearFilters();
    this.applyFilters();
  }

  /**
   * Opens a sorting dialog without altering the table's existing sort on loading failure.
   *
   * @param name - Fully qualified sort-dialog fragment name.
   * @returns A promise resolving after opening or logging a handled loading failure.
   */
  protected async openSortDialog(name: string): Promise<void> {
    try {
      (await this.getViewSettingsDialog(name)).open();
    } catch (error) {
      console.error("Failed to load sort dialog:", error);
    }
  }

  /**
   * Applies encoded dialog filters together with search filters and updates the visible filter summary.
   *
   * @param event - Confirmation event containing selected filter items and their display summary.
   */
  onHandleFilterDialogConfirm(event: ViewSettingsDialog$ConfirmEvent): void {
    this.filters = [];

    event.getParameters().filterItems?.forEach((filterItem: ViewSettingsItem) => {
      const customData = filterItem.getCustomData();
      if (customData) {
        customData.forEach((data: CustomData) => {
          if (data.getKey() === "filter") {
            const value: unknown = data.getValue();
            if (typeof value === "string") {
              this.filters.push(this.createFilter(value));
            }
          }
        });
      }
      const filter = this.createFilter(filterItem.getKey());
      this.filters.push(filter);
    });

    // apply filters
    this.applyFilters();

    this.updateFilterBar(event.getParameters().filterString);
  }

  /**
   * Updates the filter-summary toolbar and hides it when no dialog filters are selected.
   *
   * @param text - Human-readable filter summary; an empty string or undefined resets the summary text.
   */
  private updateFilterBar(text: string | undefined): void {
    // update filter bar
    const infoToolbar = this.table.getInfoToolbar();
    if (infoToolbar?.getContent()[0]) {
      infoToolbar.setVisible(this.filters.length > 0);
      (infoToolbar.getContent()[0] as Text).setText(text);
    }
  }

  /**
   * Decodes a dialog key in `path___operator___value1[___value2]` format.
   * Only `value1` strings `true` and `false` are converted to booleans; other first values and `value2` remain strings.
   *
   * @param value - Encoded binding path, operator, and one or two comparison values from a dialog item.
   * @returns A UI5 filter built from the decoded components.
   */
  private createFilter(value: string): Filter {
    const split = value.split("___");
    // Splitting a string always includes its first component, even when the key is empty.
    const path = split[0] ?? "";
    const operator = split[1] as FilterOperator;
    const value1 = split[2] === "true" || (split[2] === "false" ? false : split[2]);
    const value2: string | undefined = split[3];
    return new Filter(path, operator, value1, value2);
  }

  /**
   * Replaces search filters without applying them; call {@link applyFilters} to update the binding.
   *
   * @param searchFilters - Replacement search constraints; an empty array removes text-search restrictions.
   */
  protected setSearchFilters(searchFilters: Filter[]): void {
    this.searchFilters = searchFilters;
  }

  /** Clears dialog filters and their summary, leaving search filters unchanged until the next application. */
  protected clearFilters(): void {
    this.filters = [];
    this.updateFilterBar("");
  }

  /** Applies the combined dialog and search filters to the table's items binding. */
  protected applyFilters(): void {
    // combine search and filters from dialog
    const allFilters = this.filters.concat(this.searchFilters);
    (this.table.getBinding("items") as ListBinding).filter(allFilters);
  }

  /**
   * Reads the selected column's custom data and applies its sort direction and binding path.
   *
   * @param event - Confirmation event containing the chosen sort item and descending flag.
   */
  onSortDialogConfirm(event: ViewSettingsDialog$ConfirmEvent): void {
    const params = event.getParameters();
    const path = params.sortItem?.getKey();

    const customData = params.sortItem?.getCustomData()?.find((data: CustomData) => data.getKey() === "column");
    const columnName: unknown = customData?.getValue();
    if (typeof columnName === "string" && columnName) {
      this.sortTable(columnName, params.sortDescending ?? false, path);
    }
  }

  /**
   * Updates column sort indicators and sorts the items binding.
   *
   * @param columnName - Suffix identifying the selected column's control ID.
   * @param sortDescending - Whether to sort in descending order.
   * @param path - Binding property to sort; omitting it clears binding sorters.
   */
  protected sortTable(columnName: string, sortDescending: boolean, path?: string) {
    this.table.getColumns().forEach((col: Column) => {
      if (col.getId().endsWith(columnName)) {
        col.setSortIndicator(sortDescending ? SortOrder.Descending : SortOrder.Ascending);
      } else {
        col.setSortIndicator(SortOrder.None);
      }
    });

    const sorters: Sorter[] = [];
    if (path) {
      sorters.push(new Sorter(path, sortDescending));
    }
    // apply the selected sort and group settings
    (this.table.getBinding("items") as ListBinding).sort(sorters);
  }

  /**
   * Selects a bound rendered row, resets detail-navigation state, and passes its data to the subclass.
   * Missing indices, binding contexts, or row data leave selection and navigation state unchanged.
   *
   * @param index - Zero-based rendered-item index; missing or unbound items are ignored.
   */
  private setCurrentItem(index: number): void {
    const items = this.table.getItems();
    const selectedItem = items[index];
    if (!selectedItem) {
      return;
    }

    const item = selectedItem.getBindingContext(this.bindingModel)?.getObject() as Row | undefined;
    if (item == null) {
      return;
    }
    this.table.setSelectedItem(selectedItem);

    // Store navigation meta-information in the dedicated nav model,
    // not on the data object. The disabled/back fields are reset because navigating
    // through the table always re-enables the nav buttons in the detail view.
    this.updateNavModel({ isFirst: index === 0, isLast: index === items.length - 1, disabled: false });

    this.onItemChanged(item);
  }

  /**
   * Writes the navigation state to the configured nav `JSONModel` (e.g. `raceNav`
   * or `heatNav`). No-op when no nav model name was passed to {@link init}.
   *
   * @param state - Complete replacement navigation state for the configured component model.
   */
  protected updateNavModel(state: NavigationData): void {
    if (!this.navModelName) {
      return;
    }
    super.getComponentJSONModel(this.navModelName).setData(state);
  }

  /**
   * Subclass hook invoked after list navigation selects a row.
   *
   * @param item - Data object from the selected row's binding context.
   */
  protected abstract onItemChanged(item: Row): void;

  /**
   * Raises the growing threshold when selection approaches the end of the currently loaded rows.
   *
   * @param index - Zero-based row index that navigation is preparing to reach.
   */
  private growTable(index: number): void {
    const actual = this.table.getGrowingInfo()?.actual || 0;
    if (index >= actual - 5) {
      this.table.setGrowingThreshold(index + 5);
      const allFilters = this.filters.concat(this.searchFilters);
      (this.table.getBinding("items") as ListBinding).filter(allFilters);
    }
  }
}
