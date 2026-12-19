import type ResourceBundle from "sap/base/i18n/ResourceBundle";
import Device from "sap/ui/Device";
import IconPool from "sap/ui/core/IconPool";
import UIComponent from "sap/ui/core/UIComponent";
import JSONModel from "sap/ui/model/json/JSONModel";
import ResourceModel from "sap/ui/model/resource/ResourceModel";
import Formatter from "./model/Formatter";
import { ModelNames } from "./model/ModelNames";
import { NavigationData } from "./model/Types";

/**
 * Application component owning shared models, routing, localization, and cached regatta data.
 *
 * @namespace de.regatta_hd.infoportal
 */
export default class Component extends UIComponent {
  private contentDensityClass: string;
  private resourceBundle: ResourceBundle;
  private beforeUnloadListener?: (event: BeforeUnloadEvent) => void;

  // Memoised promises ensure concurrent callers share a single in-flight request and the cached model thereafter
  private regattaModelPromise?: Promise<JSONModel>;
  private filtersModelPromise?: Promise<JSONModel>;

  static readonly metadata = {
    manifest: "json",
    interfaces: ["sap.ui.core.IAsyncContentCreation"]
  };

  /**
   * Returns the active-regatta {@link JSONModel}.
   *
   * Concurrent callers share the same in-flight request via a memoised
   * promise; later callers receive the resolved value immediately.
   *
   * On failure (e.g. transient backend outage during bootstrap) the cached
   * promise is **invalidated** so the next call retries the network request,
   * rather than handing every subsequent caller the same rejected promise.
   * Successful loads, including retries, register the model independently as `regatta` for view bindings.
   *
   * @returns A promise resolving to the shared model containing the active regatta's backend payload.
   * @throws The request error if the active regatta cannot be loaded.
   */
  async getActiveRegatta(): Promise<JSONModel> {
    this.regattaModelPromise ??= this.loadActiveRegatta()
      .then((model: JSONModel) => {
        super.setModel(model, ModelNames.Regatta);
        return model;
      })
      .catch((err: unknown) => {
        // Reset the cache so the next caller can retry with a fresh request.
        this.regattaModelPromise = undefined;
        throw err;
      });
    return await this.regattaModelPromise;
  }

  /**
   * Returns the filters {@link JSONModel} for the active regatta.
   *
   * Same memoisation + failure-invalidation contract as {@link getActiveRegatta}.
   * Successful loads, including retries, register the model independently as `filters` for view bindings.
   *
   * @returns A promise resolving to the shared model containing filter options for the active regatta.
   * @throws The regatta-lookup or filter-request error if loading fails.
   */
  async getFilters(): Promise<JSONModel> {
    this.filtersModelPromise ??= this.loadFilters()
      .then((model: JSONModel) => {
        super.setModel(model, ModelNames.Filters);
        return model;
      })
      .catch((err: unknown) => {
        // Reset the cache so the next caller can retry with a fresh request.
        this.filtersModelPromise = undefined;
        throw err;
      });
    return await this.filtersModelPromise;
  }

  /**
   * Registers models and starts backend bootstrap, then initializes routing after translations are ready.
   * The hook remains synchronous; localization and backend failures are logged.
   */
  init(): void {
    super.init();

    // 1. Register all synchronous, view-bindable models *before* the router
    //    starts. The router's `initialize()` triggers route matching, which
    //    instantiates the matched view and its controller; that view may
    //    bind against any of these models on its first render.
    super.setModel(new JSONModel(Device).setDefaultBindingMode("OneWay"), ModelNames.Device);

    // One model, with independent details selections for each table throughout the component's lifetime.
    const defaultDetailsMode = Device.system.phone ? "hide" : "show";
    super.setModel(
      new JSONModel({
        racesTable: defaultDetailsMode,
        heatsTable: defaultDetailsMode,
        athletesTable: defaultDetailsMode,
        clubsTable: defaultDetailsMode,
        scoringTable: defaultDetailsMode,
        scheduleTable: defaultDetailsMode,
        athleteEntriesTable: defaultDetailsMode,
        clubEntriesTable: defaultDetailsMode,
        raceEntriesTable: defaultDetailsMode,
        heatEntriesTable: defaultDetailsMode,
        notificationsTable: defaultDetailsMode,
        problemsTable: defaultDetailsMode,
        statisticsTable: defaultDetailsMode,
        monitoringTable: defaultDetailsMode,
        timestripTable: defaultDetailsMode,
        aquariusHeatsTable: defaultDetailsMode
      }).setDefaultBindingMode("TwoWay"),
      ModelNames.TableSettings
    );

    const identityModel: JSONModel = new JSONModel({
      authenticated: false,
      username: "anonymous",
      roles: []
    }).setDefaultBindingMode("OneWay");
    super.setModel(identityModel, ModelNames.Identity);

    // initial heat / race models, required for navigation over heats and races
    super.setModel(new JSONModel(), ModelNames.Heat);
    super.setModel(new JSONModel(), ModelNames.Race);

    // Dedicated navigation-state models for the race/heat detail views.
    // The state ({@link NavigationData}) is intentionally kept *separate*
    // from the bound data models so that backend payloads are never
    // mutated with UI metadata.
    const initialNavigationData: NavigationData = { isFirst: false, isLast: false, disabled: false, back: undefined };
    super.setModel(new JSONModel({ ...initialNavigationData }), ModelNames.RaceNavigation);
    super.setModel(new JSONModel({ ...initialNavigationData }), ModelNames.HeatNavigation);

    // Register the SAP TNT icon font once, at component start-up.
    Component.registerIconFonts();

    // Cache the asynchronously loaded bundle before routing creates controllers and runs formatters.
    // Promise.resolve also accepts an already loaded bundle without changing the synchronous lifecycle hook.
    const bundle: ResourceBundle | Promise<ResourceBundle> = (
      super.getModel("i18n") as ResourceModel
    ).getResourceBundle();
    void Promise.resolve(bundle).then(
      (resolved: ResourceBundle) => {
        this.resourceBundle = resolved;
        Formatter.init(resolved);
        super.getRouter().initialize();
      },
      (err: unknown) => {
        console.error("Failed to load i18n resource bundle", err as Error);
      }
    );

    this.beforeUnloadListener = (event: BeforeUnloadEvent) => {
      // Cancel the event as stated by the standard.
      event.preventDefault();
    };
    globalThis.addEventListener("beforeunload", this.beforeUnloadListener);

    // Bootstrap backend data in parallel; routing waits for i18n, not for backend availability.
    void this.bootstrap();
  }

  /** Removes the component's browser unload handler before framework destruction. */
  exit(): void {
    if (this.beforeUnloadListener) {
      globalThis.removeEventListener("beforeunload", this.beforeUnloadListener);
      this.beforeUnloadListener = undefined;
    }
    super.exit?.();
  }

  /**
   * Starts shared regatta and filter loading; each getter registers its model independently, including on retries.
   * Runs in the background independently of translation loading and router initialization.
   *
   * Errors are logged. Routing waits only for the translations resolved by {@link init}, not for these requests.
   *
   * @returns A promise resolving after both requests settle and any loading failures have been logged.
   */
  private async bootstrap(): Promise<void> {
    await Promise.all([
      this.getActiveRegatta().catch((err: unknown) => {
        console.error("Failed to load regatta during bootstrap", err as Error);
      }),
      this.getFilters().catch((err: unknown) => {
        console.error("Failed to load filters during bootstrap", err as Error);
      })
    ]);
  }

  /**
   * Caches cozy sizing for touch devices or compact sizing for other devices.
   *
   * @returns `sapUiSizeCozy` for touch devices or `sapUiSizeCompact` otherwise.
   */
  getContentDensityClass(): string {
    if (!this.contentDensityClass) {
      if (Device.support.touch) {
        this.contentDensityClass = "sapUiSizeCozy";
      } else {
        this.contentDensityClass = "sapUiSizeCompact";
      }
    }
    return this.contentDensityClass;
  }

  /**
   * Returns the resource bundle cached during initialization.
   * Routing starts only after this bundle is cached, so route-created controllers can translate immediately.
   *
   * @returns The shared localization bundle; it may still be unset at runtime before async loading completes.
   */
  getResourceBundle(): ResourceBundle {
    return this.resourceBundle;
  }

  /**
   * Fetches the active regatta into a new model; request failures propagate to {@link getActiveRegatta}.
   *
   * @returns A promise resolving to a newly loaded model containing the active-regatta response.
   */
  private async loadActiveRegatta(): Promise<JSONModel> {
    console.debug("Loading active regatta");
    const model: JSONModel = new JSONModel();
    await model.loadData("/api/active_regatta");
    console.debug("Active regatta loaded");
    return model;
  }

  /**
   * Fetches filter options using the ID from the resolved active-regatta model.
   * Request failures propagate to {@link getFilters} so its cached promise can be invalidated.
   *
   * @returns A promise resolving to a newly loaded model containing the active regatta's filter options.
   */
  private async loadFilters(): Promise<JSONModel> {
    const regattaModel: JSONModel = await this.getActiveRegatta();
    console.debug("Loading filters");
    const filtersModel: JSONModel = new JSONModel();
    const regattaId = regattaModel.getData().id;
    await filtersModel.loadData(`/api/regattas/${regattaId}/filters`);
    console.debug("Filters loaded");
    return filtersModel;
  }

  /**
   * Registers icon fonts used by the application. `IconPool.registerFont` is
   * idempotent, but calling it once at component start-up — instead of in
   * every controller's `onInit` — is cheaper and keeps the side-effect in a
   * single, discoverable place.
   */
  private static registerIconFonts(): void {
    IconPool.registerFont({
      fontFamily: "SAP-icons-TNT",
      fontURI: sap.ui.require.toUrl("sap/tnt/themes/base/fonts/")
    });
  }
}
