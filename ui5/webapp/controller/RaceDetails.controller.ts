import { Button$PressEvent } from "sap/m/Button";
import { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { Route$PatternMatchedEvent } from "sap/ui/core/routing/Route";
import JSONModel from "sap/ui/model/json/JSONModel";
import { EventBusChannels, EventBusEvents } from "../model/EventBus";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { NavigationData, IdRouteArguments } from "../model/Types";
import type { Entry } from "../model/generated/rest/Entry";
import type { Race } from "../model/generated/rest/Race";
import BaseController from "./Base.controller";

/**
 * Race-entry detail view with keyboard and event-bus navigation through the selected races list.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class RaceDetailsController extends BaseController {
  private static readonly RACE_ENTRIES_MODEL: string = "raceEntries";

  readonly formatter: Formatter = Formatter;
  // bind keyListener method to this context to have access to navigation methods
  private readonly keyListener: (event: KeyboardEvent) => void = this.onKeyDown.bind(this);
  private raceId?: number | string | undefined;

  /** Registers the entries model, visibility delegates, and route-triggered initial loading. */
  override onInit(): void {
    // first initialize the view
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.getView()?.addEventDelegate({ onBeforeShow: this.onBeforeShow, onBeforeHide: this.onBeforeHide }, this);
    super.setViewModel(new JSONModel(), RaceDetailsController.RACE_ENTRIES_MODEL);

    super
      .getRouter()
      ?.getRoute(Routes.RaceDetails)
      ?.attachPatternMatched((event: Route$PatternMatchedEvent) => {
        super.runAsync(this.onPatternMatched(event), "Failed to load race details:");
      }, this);
  }

  /** Releases visibility-scoped navigation listeners on destruction and retains inherited cleanup. */
  override onExit(): void {
    this.onBeforeHide();
    super.onExit?.();
  }

  /**
   * Captures the route's race ID before awaiting the initial load.
   * Loading starts here, not in {@link onBeforeShow}, so direct links have an ID before the request URL is built.
   * {@link updateNavOnPatternMatched} checks shared selection state before enabling list navigation.
   *
   * @param event - Route match containing `raceId` in its arguments.
   * @returns A promise resolving after the initial race-detail request settles.
   */
  private async onPatternMatched(event: Route$PatternMatchedEvent): Promise<void> {
    this.raceId = (event.getParameters().arguments as IdRouteArguments<"raceId"> | undefined)?.raceId;
    this.updateNavOnPatternMatched();
    await this.loadRaceModel();
  }

  /**
   * Hides the prev/next/first/last buttons when the user reaches the detail
   * view via a deep link instead of via the races list — see {@link onPatternMatched}.
   */
  private updateNavOnPatternMatched(): void {
    const race = super.getComponentJSONModel(ModelNames.Race).getData() as Race | undefined;
    const cameFromList = race?.id != null && String(race.id) === String(this.raceId);
    if (!cameFromList) {
      const navData: NavigationData = { isFirst: false, isLast: false, disabled: true };
      super.getComponentJSONModel(ModelNames.RaceNavigation).setData(navData);
    }
  }

  /** Enables list-change updates and keyboard navigation only while this detail view is visible. */
  private onBeforeShow(): void {
    super.getEventBus()?.subscribe(EventBusChannels.Race, EventBusEvents.ItemChanged, this.onItemChanged, this);
    globalThis.addEventListener("keydown", this.keyListener);
  }

  /** Removes visibility-scoped listeners and clears the route ID before leaving the detail view. */
  private onBeforeHide(): void {
    globalThis.removeEventListener("keydown", this.keyListener);
    super.getEventBus()?.unsubscribe(EventBusChannels.Race, EventBusEvents.ItemChanged, this.onItemChanged, this);
    delete this.raceId;
  }

  /** Uses the stored navigation back target, falling back to the races list when none is set. */
  onNavBack(): void {
    const navData = super.getComponentJSONModel(ModelNames.RaceNavigation).getData() as NavigationData | undefined;
    if (navData?.back) {
      super.navBack(navData.back);
    } else {
      super.navBack(Routes.Races);
    }
  }

  /** Publishes the race-list command to select its first rendered row. */
  onFirstPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Race, EventBusEvents.First, {});
  }

  /** Publishes the race-list command to select the preceding row. */
  onPreviousPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Race, EventBusEvents.Previous, {});
  }

  /** Publishes the race-list command to select the next row. */
  onNextPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Race, EventBusEvents.Next, {});
  }

  /** Publishes the race-list command to expand its growing threshold and select its last rendered row. */
  onLastPress(): void {
    super.getEventBus()?.publish(EventBusChannels.Race, EventBusEvents.Last, {});
  }

  /**
   * Reloads race entries and restores the refresh button even if loading rejects.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   */
  onRefreshButtonPress(event: Button$PressEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadRaceModel(), "Failed to refresh race details:");
  }

  /**
   * Starts asynchronous race-detail reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadRaceModel(), "Failed to refresh race details:");
  }

  /**
   * Opens an entry's first heat, hiding heat-list navigation and retaining race details as the back target.
   *
   * @param event - Selection event whose list item is bound to an entry with its heat collection.
   */
  onEntriesItemPress(event: ListBase$SelectionChangeEvent): void {
    const entry = event
      .getParameter("listItem")
      ?.getBindingContext(RaceDetailsController.RACE_ENTRIES_MODEL)
      ?.getObject() as Entry | undefined;
    const heat = entry?.heats?.[0];
    if (!heat) {
      return;
    }
    const heatNavData: NavigationData = { isFirst: false, isLast: false, disabled: true, back: Routes.RaceDetails };
    super.getComponentJSONModel(ModelNames.HeatNavigation).setData(heatNavData);
    super.getComponentJSONModel(ModelNames.Heat).setData(heat);
    super.navToHeatDetails(heat.id);
  }

  /**
   * Loads race entries, preferring a selected race ID from the component model over the captured route ID.
   *
   * @returns Whether the race-detail request succeeded.
   */
  private async loadRaceModel(): Promise<boolean> {
    const race = super.getComponentJSONModel(ModelNames.Race).getData() as Race | undefined;
    if (race?.id) {
      this.raceId = race.id;
    }
    const url = `/api/races/${this.raceId}`;
    const entriesModel = super.getViewJSONModel(RaceDetailsController.RACE_ENTRIES_MODEL);
    return await super.updateJSONModel(entriesModel, url);
  }

  /**
   * Reloads entries after the list controller changes the selected race.
   *
   * @param _channelId - Publishing channel; unused because this handler only listens to race changes.
   * @param _eventId - Event name; unused because this handler only listens to selection changes.
   * @param _parametersMap - Event payload; unused because the selected race is read from the component model.
   */
  private onItemChanged(_channelId: string, _eventId: string, _parametersMap: unknown): void {
    super.runAsync(this.loadRaceModel(), "Failed to load race details:");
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
