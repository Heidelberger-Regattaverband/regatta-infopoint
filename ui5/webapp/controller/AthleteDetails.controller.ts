import { Button$PressEvent } from "sap/m/Button";
import { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import { Route$PatternMatchedEvent } from "sap/ui/core/routing/Route";
import JSONModel from "sap/ui/model/json/JSONModel";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { NavigationData, IdRouteArguments } from "../model/Types";
import type { Entry } from "../model/generated/rest/Entry";
import BaseController from "./Base.controller";

/**
 * Displays an athlete and their race entries, with navigation to club and race details.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class AthleteDetailsController extends BaseController {
  private static readonly ATHLETE_MODEL: string = "athlete";
  private static readonly ENTRIES_MODEL: string = "entries";

  readonly formatter: Formatter = Formatter;
  private athleteId?: number | string;

  /** Registers detail models and loads them when the athlete route matches. */
  override onInit(): void {
    super.getView()?.addStyleClass(super.getContentDensityClass());

    super.setViewModel(new JSONModel(), AthleteDetailsController.ENTRIES_MODEL);
    super.setViewModel(new JSONModel(), AthleteDetailsController.ATHLETE_MODEL);

    super
      .getRouter()
      ?.getRoute(Routes.AthleteDetails)
      ?.attachPatternMatched((event: Route$PatternMatchedEvent) => {
        super.runAsync(this.onPatternMatched(event), "Failed to load athlete details:");
      }, this);
  }

  /** Uses browser history to return, falling back to the athletes list, and clears the current athlete ID. */
  onNavBack(): void {
    super.navBack(Routes.Athletes);
    delete this.athleteId;
  }

  /** Opens details for the athlete's club when the loaded athlete model provides its ID. */
  onClubPress(): void {
    const clubId: unknown = super.getViewJSONModel(AthleteDetailsController.ATHLETE_MODEL).getProperty("/club/id");
    if (typeof clubId === "number") {
      super.navToClubDetails(clubId);
    }
  }

  /**
   * Opens the selected entry's race without list-navigation controls and uses the athlete list as its back target.
   *
   * @param event - Selection event whose list item is bound to the athlete's race entry.
   */
  onSelectionChange(event: ListBase$SelectionChangeEvent): void {
    const entry = event
      .getParameter("listItem")
      ?.getBindingContext(AthleteDetailsController.ENTRIES_MODEL)
      ?.getObject() as Entry | undefined;
    if (!entry?.race) {
      return;
    }
    super.getComponentJSONModel(ModelNames.Race).setData(entry.race);
    const navData: NavigationData = { isFirst: false, isLast: false, disabled: true, back: Routes.Athletes };
    super.getComponentJSONModel(ModelNames.RaceNavigation).setData(navData);
    super.navToRaceDetails(entry.race.id);
  }

  /**
   * Refreshes both models and restores the triggering button even when loading rejects.
   *
   * @param event - Press event providing the refresh button to disable during loading.
   */
  onRefreshButtonPress(event: Button$PressEvent): void {
    void super.refreshWithFeedback(
      event.getSource(),
      async () => {
        const [entries, athlete] = await this.loadData();
        return entries && athlete;
      },
      "Failed to refresh athlete details:"
    );
  }

  /**
   * Starts asynchronous athlete/entry reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(
      event.getSource(),
      async () => {
        const [entries, athlete] = await this.loadData();
        return entries && athlete;
      },
      "Failed to refresh athlete details:"
    );
  }

  /**
   * Captures the athlete ID before the first await because UI5 route-event parameters may be reused.
   *
   * @param event - Route match containing `athleteId` in its arguments.
   * @returns A promise resolving after both detail requests settle; regatta-lookup failures reject.
   */
  private async onPatternMatched(event: Route$PatternMatchedEvent): Promise<void> {
    this.athleteId = (event.getParameters().arguments as IdRouteArguments<"athleteId">).athleteId;
    await this.loadData();
  }

  /**
   * Refreshes athlete details and race entries in parallel for the active regatta.
   *
   * @returns Update results in `[entries, athlete]` order.
   */
  private async loadData(): Promise<[boolean, boolean]> {
    const regatta = await super.getActiveRegatta();

    const athleteUrl = `/api/regattas/${regatta.id}/athletes/${this.athleteId}`;
    const entriesUrl = `/api/regattas/${regatta.id}/athletes/${this.athleteId}/entries`;

    const athleteModel = super.getViewJSONModel(AthleteDetailsController.ATHLETE_MODEL);
    const entriesModel = super.getViewJSONModel(AthleteDetailsController.ENTRIES_MODEL);

    return await Promise.all([
      super.updateJSONModel(entriesModel, entriesUrl),
      super.updateJSONModel(athleteModel, athleteUrl)
    ]);
  }
}
