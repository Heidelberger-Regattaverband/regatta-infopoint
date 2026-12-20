import { Button$PressEvent } from "sap/m/Button";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { Route$PatternMatchedEvent } from "sap/ui/core/routing/Route";
import JSONModel from "sap/ui/model/json/JSONModel";
import { EventBusChannels, EventBusEvents } from "../model/EventBus";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { NavigationData, IdRouteArguments } from "../model/Types";
import type { Heat } from "../model/generated/rest/Heat";
import BaseController from "./Base.controller";

/**
 * Heat-entry detail view with keyboard and event-bus navigation through the selected heats list.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class HeatDetailsController extends BaseController {
  private static readonly ENTRIES_MODEL: string = "heatEntries";

  readonly formatter: Formatter = Formatter;
  // bind keyListener method to this context to have access to navigation methods
  private readonly keyListener: (event: KeyboardEvent) => void = this.onKeyDown.bind(this);
  private heatId?: number | string | undefined;

  /** Registers the entries model, visibility delegates, and route-triggered initial loading. */
  override onInit(): void {
    // first initialize the view
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.getView()?.addEventDelegate({ onBeforeShow: this.onBeforeShow, onBeforeHide: this.onBeforeHide }, this);
    super.setViewModel(new JSONModel(), HeatDetailsController.ENTRIES_MODEL);

    super
      .getRouter()
      ?.getRoute(Routes.HeatDetails)
      ?.attachPatternMatched((event: Route$PatternMatchedEvent) => {
        super.runAsync(this.onPatternMatched(event), "Failed to load heat details:");
      }, this);
  }

  /** Releases visibility-scoped navigation listeners on destruction and retains inherited cleanup. */
  override onExit(): void {
    this.onBeforeHide();
    super.onExit?.();
  }

  /**
   * Captures the route's heat ID before awaiting the initial load.
   * Loading starts here, not in {@link onBeforeShow}, so direct links have an ID before the request URL is built.
   * {@link updateNavOnPatternMatched} checks shared selection state before enabling list navigation.
   *
   * @param event - Route match containing `heatId` in its arguments.
   * @returns A promise resolving after the initial heat-detail request settles.
   */
  private async onPatternMatched(event: Route$PatternMatchedEvent): Promise<void> {
    this.heatId = (event.getParameters().arguments as IdRouteArguments<"heatId"> | undefined)?.heatId;
    this.updateNavOnPatternMatched();
    await this.loadHeatModel();
  }

  /**
   * Hides the prev/next/first/last buttons when the user reaches the detail
   * view via a deep link instead of via the heats list — see {@link onPatternMatched}.
   */
  private updateNavOnPatternMatched(): void {
    const heat = super.getComponentJSONModel(ModelNames.Heat).getData() as Heat | undefined;
    const cameFromList = heat?.id != null && String(heat.id) === String(this.heatId);
    if (!cameFromList) {
      const navData: NavigationData = { isFirst: false, isLast: false, disabled: true };
      super.getComponentJSONModel(ModelNames.HeatNavigation).setData(navData);
    }
  }

  /** Enables list-change updates and keyboard navigation only while this detail view is visible. */
  private onBeforeShow(): void {
    super.getEventBus()?.subscribe(EventBusChannels.Heat, EventBusEvents.ItemChanged, this.onItemChanged, this);
    window.addEventListener("keydown", this.keyListener);
  }

  /** Removes visibility-scoped listeners and clears the route ID before leaving the detail view. */
  private onBeforeHide(): void {
    window.removeEventListener("keydown", this.keyListener);
    super.getEventBus()?.unsubscribe(EventBusChannels.Heat, EventBusEvents.ItemChanged, this.onItemChanged, this);
    delete this.heatId;
  }

  /** Uses the stored navigation back target, falling back to the heats list when none is set. */
  onNavBack(): void {
    const navData = super.getComponentJSONModel(ModelNames.HeatNavigation).getData() as NavigationData | undefined;
    if (navData?.back) {
      super.navBack(navData.back);
    } else {
      super.navBack(Routes.Heats);
    }
  }

  /** Publishes the heat-list command to select its first rendered row. */
  onFirstPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Heat, EventBusEvents.First, {});
  }

  /** Publishes the heat-list command to select the preceding row. */
  onPreviousPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Heat, EventBusEvents.Previous, {});
  }

  /** Publishes the heat-list command to select the next row. */
  onNextPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Heat, EventBusEvents.Next, {});
  }

  /** Publishes the heat-list command to expand its growing threshold and select its last rendered row. */
  onLastPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Heat, EventBusEvents.Last, {});
  }

  /**
   * Reloads heat entries and restores the refresh button on both success and failure.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   * @returns A promise resolving after loading, feedback, and button restoration, including handled failures.
   */
  async onRefreshButtonPress(event: Button$PressEvent): Promise<void> {
    await super.refreshWithFeedback(event.getSource(), () => this.loadHeatModel(), "Failed to refresh heat details:");
  }

  /**
   * Starts asynchronous heat-detail reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadHeatModel(), "Failed to refresh heat details:");
  }

  /**
   * Loads heat entries, preferring a selected heat ID from the component model over the captured route ID.
   *
   * @returns Whether the heat-detail request succeeded.
   */
  private async loadHeatModel(): Promise<boolean> {
    const heat = super.getComponentJSONModel(ModelNames.Heat).getData() as Heat | undefined;
    if (heat?.id) {
      this.heatId = heat.id;
    }
    const url = `/api/heats/${this.heatId}`;
    return await super.updateJSONModel(super.getViewJSONModel(HeatDetailsController.ENTRIES_MODEL), url);
  }

  /**
   * Reloads entries after the list controller changes the selected heat.
   *
   * @param _channelId - Publishing channel; unused because this handler only listens to heat changes.
   * @param _eventId - Event name; unused because this handler only listens to selection changes.
   * @param _parametersMap - Event payload; unused because the selected heat is read from the component model.
   */
  private onItemChanged(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    super.runAsync(this.loadHeatModel(), "Failed to load heat details:");
  }

  /**
   * Maps arrow/Home/End keys to list navigation and suppresses the browser's F5 refresh.
   *
   * @param event - Browser keyboard event whose key selects the navigation command.
   */
  private onKeyDown(event: KeyboardEvent): void {
    switch (event.key) {
      case "F5":
        event.preventDefault();
        break;
      case "ArrowLeft":
        this.onPreviousPress();
        break;
      case "ArrowRight":
        this.onNextPress();
        break;
      case "ArrowUp":
      case "Home":
        this.onFirstPress();
        break;
      case "ArrowDown":
      case "End":
        this.onLastPress();
        break;
    }
  }
}
