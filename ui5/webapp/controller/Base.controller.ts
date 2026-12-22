import MyComponent from "de/regatta_hd/infoportal/Component";
import $ from "jquery";
import { LatLng } from "leaflet";
import Button from "sap/m/Button";
import MessageToast from "sap/m/MessageToast";
import PullToRefresh from "sap/m/PullToRefresh";
import type { Table$PopinChangedEvent } from "sap/m/Table";
import type { ToggleButton$PressEvent } from "sap/m/ToggleButton";
import EventBus from "sap/ui/core/EventBus";
import Controller from "sap/ui/core/mvc/Controller";
import View from "sap/ui/core/mvc/View";
import History from "sap/ui/core/routing/History";
import Router from "sap/ui/core/routing/Router";
import type Context from "sap/ui/model/Context";
import JSONModel from "sap/ui/model/json/JSONModel";
import { Model$RequestFailedEventParameters } from "sap/ui/model/Model";
import { ModelNames, type ComponentModelName } from "../model/ModelNames";
import { Routes, type RouteName } from "../model/Routes";
import type { Filters } from "../model/generated/rest/Filters";
import type { Regatta } from "../model/generated/rest/Regatta";
import { EventBusEvents, type EventBusChannel, type EventBusEventId } from "../model/EventBus";
import type { NavigationData } from "../model/Types";

/**
 * Key mappings for list navigation using arrow keys and home/end keys.
 */
const LIST_NAVIGATION_KEYS = new Map<string, EventBusEventId>([
  ["ArrowLeft", EventBusEvents.Previous],
  ["ArrowRight", EventBusEvents.Next],
  ["ArrowUp", EventBusEvents.First],
  ["Home", EventBusEvents.First],
  ["ArrowDown", EventBusEvents.Last],
  ["End", EventBusEvents.Last]
]);

/**
 * Shared model access, translations, navigation, and asynchronous error reporting for view controllers.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class BaseController extends Controller {
  /**
   * Updates one table's details mode from its toggle button's pressed state.
   *
   * @param event - The toggle button press event.
   * @param tableId - The ID of the table whose details mode is being updated.
   */
  onTableDetailsPress(event: ToggleButton$PressEvent, tableId: string): void {
    const mode = event.getParameters().pressed ? "show" : "hide";
    this.getComponentJSONModel(ModelNames.TableSettings).setProperty(`/${tableId}`, mode);
  }

  /**
   * Shows the details toggle only when responsive columns have left the main table row.
   *
   * @param event - The table popin changed event.
   * @param tableId - The ID of the table whose details toggle visibility is being updated.
   */
  onTablePopinChanged(event: Table$PopinChangedEvent, tableId: string): void {
    const { visibleInPopin = [], hiddenInPopin = [] } = event.getParameters();
    this.getComponentJSONModel(ModelNames.TableSettings).setProperty(
      `/required/${tableId}`,
      visibleInPopin.length > 0 || hiddenInPopin.length > 0
    );
  }

  /**
   * Shows a message toast with the result of a data update operation.
   *
   * @param succeeded - Whether the data update completed successfully.
   */
  protected showDataUpdatedMessage(succeeded: boolean): void {
    if (succeeded) {
      this.showInfoMessageToast(this.i18n("msg.dataUpdated"));
    } else {
      this.showErrorMessageToast(this.i18n("msg.dataUpdateFailed"));
    }
  }

  /**
   * Handles promise rejections from work started by synchronous UI5 callbacks.
   * Logs failures and shows update feedback only while the view is still alive; resolved `false` values are not errors.
   *
   * @param task - Work already started by the caller.
   * @param errorContext - Prefix identifying the failed operation in the console.
   */
  protected runAsync(task: Promise<unknown>, errorContext: string): void {
    void task.catch((error: unknown) => {
      console.error(errorContext, error);
      const view = this.getView();
      if (view && !view.isDestroyed()) {
        this.showDataUpdatedMessage(false);
      }
    });
  }

  /**
   * Shows an info message toast with the given message.
   *
   * @param message - Text to display.
   */
  protected showInfoMessageToast(message: string): void {
    MessageToast.show(message);
    $(".sapMMessageToast").addClass("sapMMessageToastInfo");
  }

  /**
   * Shows an error message toast with the given message.
   *
   * @param message - Text to display.
   */
  protected showErrorMessageToast(message: string): void {
    MessageToast.show(message);
    $(".sapMMessageToast").addClass("sapMMessageToastDanger");
  }

  /**
   * Shows a nonblocking success toast with the application's existing success styling.
   *
   * @param message - Text to display.
   */
  protected showSuccessMessageToast(message: string): void {
    MessageToast.show(message);
    $(".sapMMessageToast").addClass("sapMMessageToastSuccess");
  }

  /**
   * Loads data with update feedback and restores the refresh button or pull indicator when loading settles.
   * Loader errors are logged and reported while the view is alive, rather than propagated to the caller.
   *
   * @param control - Refresh button to disable during loading, or pull indicator to reset afterward.
   * @param load - Loader resolving to `true` on success or `false` on a handled loading failure.
   * @param errorContext - Console prefix used when the loader throws or rejects.
   * @returns A promise resolving after loading, feedback, and control restoration, including handled loader failures.
   */
  protected async refreshWithFeedback(
    control: Button | PullToRefresh,
    load: () => Promise<boolean>,
    errorContext: string
  ): Promise<void> {
    if (!(control instanceof PullToRefresh)) {
      control.setEnabled(false);
    }
    try {
      this.showDataUpdatedMessage(await load());
    } catch (error) {
      console.error(errorContext, error);
      const view = this.getView();
      // Preserve runAsync's established behavior for late failures after view destruction.
      if (view && !view.isDestroyed()) {
        this.showDataUpdatedMessage(false);
      }
    } finally {
      if (control instanceof PullToRefresh) {
        control.hide();
      } else {
        control.setEnabled(true);
      }
    }
  }

  /**
   * Exposes the browser's secure-context status to view bindings.
   *
   * @returns Whether the browser considers the current page a secure context.
   */
  isSecureContext(): boolean {
    console.debug(`isSecureContext: ${globalThis.isSecureContext}`);
    return globalThis.isSecureContext;
  }

  /**
   * Reads the component's content density, falling back to cozy sizing if unavailable.
   *
   * @returns The component's density CSS class, or `sapUiSizeCozy` if no class is available.
   */
  protected getContentDensityClass(): string {
    return this.getComponent()?.getContentDensityClass() ?? "sapUiSizeCozy";
  }

  /**
   * Returns the owning component's event bus, or `undefined` when there is no owner.
   *
   * @returns The component-scoped event bus, or `undefined` if the controller has no owner component.
   */
  protected getEventBus(): EventBus | undefined {
    return super.getOwnerComponent()?.getEventBus();
  }

  /**
   * Reads a named component model as a JSON model.
   *
   * @param name - Supported JSON model name registered on the owner component.
   * @returns The existing model, or a new, unattached empty model when no model is registered.
   */
  protected getComponentJSONModel(name: ComponentModelName): JSONModel {
    return (super.getOwnerComponent()?.getModel(name) as JSONModel | undefined) ?? new JSONModel();
  }

  /**
   * Returns the owning application component's router.
   *
   * @returns The router configured by the owner component's manifest.
   * @throws When the controller has no owning application component.
   */
  protected getRouter(): Router {
    return this.requireComponent().getRouter();
  }

  /**
   * Reads a named model available to the view, including models inherited from the component.
   *
   * @param name - Model name used by view bindings.
   * @returns The existing model, or a new, unattached empty model when no model is available.
   */
  protected getViewJSONModel(name: string): JSONModel {
    return (super.getView()?.getModel(name) as JSONModel | undefined) ?? new JSONModel();
  }

  /**
   * Registers a JSON model on this controller's view.
   *
   * @param model - Model to expose to bindings.
   * @param name - Named binding context for the model.
   * @returns The view, or `undefined` if it is unavailable.
   */
  protected setViewModel(model: JSONModel, name: string): View | undefined {
    return super.getView()?.setModel(model, name);
  }

  /**
   * Uses browser history when UI5 reports a previous hash; otherwise navigates to the fallback route.
   *
   * @param target - Named route used when there is no previous hash.
   */
  protected navBack(target: RouteName): void {
    const previousHash = History.getInstance().getPreviousHash();
    if (previousHash) {
      globalThis.history.back();
    } else {
      this.getRouter().navTo(target, {}, undefined, false /* history*/);
    }
  }

  /**
   * Navigates back using the detail selection's stored target or its canonical list route.
   *
   * @param model - Component navigation model containing the optional back route.
   * @param fallback - Route used when the selection has no back target.
   * @returns No value; browser history or route navigation is performed.
   */
  protected navBackFromSelection(model: ComponentModelName, fallback: RouteName): void {
    const navigation = this.getComponentJSONModel(model).getData() as NavigationData | undefined;
    this.navBack(navigation?.back || fallback);
  }

  /**
   * Maps arrow/Home/End keys to list-navigation events and preserves F5 refresh suppression.
   * Unknown keys and missing component event buses leave navigation unchanged.
   *
   * @param event - Browser keyboard event whose key selects a navigation command.
   * @param channel - Race or heat event-bus channel receiving the command.
   * @returns No value; a matching command is published with an empty payload.
   */
  protected handleListNavigationKey(event: KeyboardEvent, channel: EventBusChannel): void {
    if (event.key === "F5") event.preventDefault();
    const command = LIST_NAVIGATION_KEYS.get(event.key);
    if (command) this.getEventBus()?.publish(channel, command, {});
  }

  /**
   * Returns the metric category stored on a statistics or monitoring row.
   *
   * @param context - Binding context of the row being grouped.
   * @returns The row's group key used by its group-header factory.
   */
  getGroup(context: Context): string {
    return context.getProperty("group") as string;
  }

  /**
   * Translates the given key using the resource bundle of the component.
   *
   * @param key - Resource-bundle key.
   * @param args - Values substituted into translation placeholders.
   * @returns Translated text, or the key when its translation is missing; an absent owner, pending bundle, or nullish text yields an empty string.
   */
  protected i18n(key: string, args?: unknown[]): string {
    return this.getComponent()?.getResourceBundle()?.getText(key, args) ?? "";
  }

  /**
   * Loads backend data into a model and logs request failures without rethrowing them.
   *
   * @param model - Destination model updated by UI5's data loader.
   * @param url - Backend endpoint to request.
   * @param button - Optional control kept busy until the request settles.
   * @returns `true` after a successful load; `false` after a failed request.
   */
  protected async updateJSONModel(model: JSONModel, url: string, button?: Button): Promise<boolean> {
    button?.setBusy(true);
    try {
      await model.loadData(url);
      return true;
    } catch (error: unknown) {
      const params = error as Model$RequestFailedEventParameters;
      console.error((params.statusCode ?? "") + ": " + params.statusText);
      return false;
    } finally {
      button?.setBusy(false);
    }
  }

  /** Opens the launchpad route. */
  protected navToStartPage(): void {
    this.getRouter().navTo(Routes.StartPage);
  }

  /** Opens the races list. */
  navToRaces(): void {
    this.getRouter().navTo(Routes.Races);
  }

  /**
   * Opens a race's detail route.
   *
   * @param raceId - Backend race ID substituted into the route pattern.
   */
  protected navToRaceDetails(raceId: number): void {
    this.getRouter().navTo(Routes.RaceDetails, { raceId: raceId });
  }

  /** Opens the heats list. */
  navToHeats(): void {
    this.getRouter().navTo(Routes.Heats);
  }

  /**
   * Opens a heat's detail route.
   *
   * @param heatId - Backend heat ID substituted into the route pattern.
   */
  protected navToHeatDetails(heatId: number): void {
    this.getRouter().navTo(Routes.HeatDetails, { heatId: heatId });
  }

  /** Opens the participating-clubs list. */
  navToClubs(): void {
    this.getRouter().navTo(Routes.Clubs);
  }

  /**
   * Opens a club's detail route.
   *
   * @param clubId - Backend club ID substituted into the route pattern.
   */
  protected navToClubDetails(clubId: number): void {
    this.getRouter().navTo(Routes.ClubDetails, { clubId: clubId }, false /* history*/);
  }

  /** Opens the athletes list without a club-specific route restriction. */
  navToAthletes(): void {
    this.getRouter().navTo(Routes.Athletes);
  }

  /**
   * Opens the athlete list restricted to a club.
   *
   * @param clubId - Backend club ID or string route argument passed to the club-specific athlete route.
   */
  protected navToClubAthletes(clubId: number | string): void {
    this.getRouter().navTo(Routes.ClubAthletes, { clubId: clubId });
  }

  /**
   * Opens an athlete's detail route.
   *
   * @param athleteId - Backend athlete ID substituted into the route pattern.
   */
  protected navToAthleteDetails(athleteId: number): void {
    this.getRouter().navTo(Routes.AthleteDetails, { athleteId: athleteId }, false /* history*/);
  }

  /**
   * Opens the default map route; its current pattern and handler do not consume coordinates.
   *
   * @param location - Legacy location argument; coordinates are passed to the router but are not used by the current route.
   */
  navToMap(location?: LatLng): void {
    let params: Partial<Pick<LatLng, "lat" | "lng">> = {};
    if (location) {
      params = { lat: location.lat, lng: location.lng };
    }
    this.getRouter().navTo(Routes.Map, params);
  }

  /** Opens notification administration. */
  navToNotifications(): void {
    this.getRouter().navTo(Routes.Notifications);
  }

  /**
   * Returns filter-option data from the component's cached model; loading failures propagate to the caller.
   *
   * @returns A promise resolving to the active regatta's filter-option payload, not the JSON model itself.
   */
  protected async getFilters(): Promise<Filters> {
    return (await this.requireComponent().getFilters()).getData() as Filters;
  }

  /**
   * Returns active-regatta data from the component's cached model; loading failures propagate to the caller.
   *
   * @returns A promise resolving to the active-regatta payload, including its backend ID, not the JSON model itself.
   */
  protected async getActiveRegatta(): Promise<Regatta> {
    return (await this.requireComponent().getActiveRegatta()).getData() as Regatta;
  }

  /**
   * Accesses the owner using the application component's API.
   *
   * @returns The application-specific owner component, or undefined when no owner is connected.
   */
  private getComponent(): MyComponent | undefined {
    return super.getOwnerComponent() as MyComponent | undefined;
  }

  /**
   * Requires an application owner for router and backend operations instead of silently skipping them.
   *
   * @returns The connected application component.
   * @throws When the controller has no owning application component.
   */
  private requireComponent(): MyComponent {
    const component = this.getComponent();
    if (!component) {
      throw new Error("Controller has no owning application component");
    }
    return component;
  }
}
