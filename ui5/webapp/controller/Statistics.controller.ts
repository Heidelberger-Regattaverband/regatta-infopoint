import { Button$PressEvent } from "sap/m/Button";
import GroupHeaderListItem from "sap/m/GroupHeaderListItem";
import type { PullToRefresh$RefreshEvent } from "sap/m/PullToRefresh";
import Table from "sap/m/Table";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import type Context from "sap/ui/model/Context";
import JSONModel from "sap/ui/model/json/JSONModel";
import Formatter from "../model/Formatter";
import { Routes } from "../model/Routes";
import BaseController from "./Base.controller";
import type { MetricRow, TableGroup } from "../model/Types";
import type { Statistics } from "../model/generated/rest/Statistics";

/**
 * Regatta statistics view transforming backend totals into localized, grouped table rows.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class StatisticsController extends BaseController {
  private readonly dataLoader: JSONModel = new JSONModel();
  private readonly statisticsModel: JSONModel = new JSONModel();
  private statisticsTable: Table | undefined;

  /** Registers the display model and loads statistics each time the route matches. */
  override onInit(): void {
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super
      .getRouter()
      ?.getRoute(Routes.Statistics)
      ?.attachMatched((_: Route$MatchedEvent) => {
        super.runAsync(this.loadStatistics(), "Failed to load statistics:");
      }, this);
    super.setViewModel(this.statisticsModel, "statistics");
    this.statisticsTable = this.byId("statisticsTable") as Table | undefined;
  }

  /** Returns to the launchpad. */
  onNavBack(): void {
    super.navToStartPage();
  }

  /**
   * Starts asynchronous statistics reloading after a downward pull and resets the indicator when loading settles.
   *
   * @param event - Pull-to-refresh event providing the indicator to reset after loading.
   */
  onPullToRefresh(event: PullToRefresh$RefreshEvent): void {
    void super.refreshWithFeedback(event.getSource(), () => this.loadStatistics(), "Failed to refresh statistics:");
  }

  /**
   * Refreshes statistics with a table busy indicator that clears even when loading rejects.
   *
   * @param _event - Refresh-button press event; unused because busy state is applied to the table.
   */
  onRefreshButtonPress(_event: Button$PressEvent): void {
    this.setBusy(true);
    super.runAsync(
      this.loadStatistics()
        .then((succeeded: boolean) => {
          super.showDataUpdatedMessage(succeeded);
        })
        .finally(() => {
          this.setBusy(false);
        }),
      "Failed to refresh statistics:"
    );
  }

  /**
   * Loads statistics and flattens available categories into localized rows; request failure clears displayed rows.
   *
   * @returns Whether the statistics request succeeded; active-regatta loading failures still reject.
   */
  private async loadStatistics(): Promise<boolean> {
    const regatta = await super.getActiveRegatta();
    // load statistic data from backend
    const succeeded = await super.updateJSONModel(this.dataLoader, `/api/regattas/${regatta.id}/statistics`);
    const statistics: Partial<Statistics> = succeeded ? (this.dataLoader.getData() as Statistics) : {};

    const all: MetricRow[] = [];

    if (statistics?.heats) {
      all.push(
        { name: this.i18n("common.overall"), value: statistics.heats.all, group: "1" },
        { name: this.i18n("heat.state.official"), value: statistics.heats.official, group: "1" },
        { name: this.i18n("heat.state.finished"), value: statistics.heats.finished, group: "1" },
        { name: this.i18n("heat.state.started"), value: statistics.heats.started, group: "1" },
        { name: this.i18n("common.seeded"), value: statistics.heats.seeded, group: "1" },
        { name: this.i18n("common.scheduled"), value: statistics.heats.scheduled, group: "1" },
        { name: this.i18n("common.cancelled"), value: statistics.heats.cancelled, group: "1" }
      );
    }

    if (statistics?.entries) {
      const seats = statistics.entries.seats + statistics.entries.seatsCox;
      all.push(
        { name: this.i18n("common.overall"), value: statistics.entries.all, group: "2" },
        { name: this.i18n("statistics.entries.cancelled"), value: statistics.entries.cancelled, group: "2" },
        { name: this.i18n("statistics.reportingClubs"), value: statistics.entries.registeringClubs, group: "2" },
        { name: this.i18n("statistics.participatingClubs"), value: statistics.entries.clubs, group: "2" },
        { name: this.i18n("statistics.athletes.overall"), value: statistics.entries.athletes, group: "2" },
        { name: this.i18n("statistics.athletes.female"), value: statistics.entries.athletesFemale, group: "2" },
        { name: this.i18n("statistics.athletes.male"), value: statistics.entries.athletesMale, group: "2" },
        { name: this.i18n("common.seats"), value: seats, group: "2" }
      );
    }

    if (statistics?.races) {
      all.push(
        { name: this.i18n("common.overall"), value: statistics.races.all, group: "3" },
        { name: this.i18n("statistics.races.driven"), value: statistics.races.driven, group: "3" },
        { name: this.i18n("common.cancelled"), value: statistics.races.cancelled, group: "3" }
      );
    }

    if (statistics?.medals) {
      all.push(
        { name: this.i18n("statistics.medals.rowers"), value: statistics.medals.rowers, group: "4" },
        { name: this.i18n("statistics.medals.coxes"), value: statistics.medals.coxes, group: "4" }
      );
    }

    if (statistics?.athletes) {
      if (statistics.athletes.oldestWoman) {
        all.push({
          name: this.i18n("statistics.athletes.oldestWoman"),
          value: Formatter.athleteLabel(statistics.athletes.oldestWoman),
          group: "5"
        });
      }
      if (statistics.athletes.oldestMan) {
        all.push({
          name: this.i18n("statistics.athletes.oldestMan"),
          value: Formatter.athleteLabel(statistics.athletes.oldestMan),
          group: "5"
        });
      }
    }
    this.statisticsModel.setData(all);

    return succeeded;
  }

  /**
   * UI5 grouping callback returning the category key stored on a row's binding context.
   *
   * @param context - Binding context of the statistics row being grouped.
   * @returns The row's `group` category key used by the group-header factory.
   */
  getGroup(context: Context): string {
    return context.getProperty("group") as string;
  }

  /**
   * UI5 group-header factory localizing category keys 1 through 5 for the table.
   *
   * @param group - UI5 grouping descriptor whose `key` identifies the statistics category.
   * @returns A group-header list item with the localized category title, or an empty title for an unknown key.
   */
  getGroupHeader(group: TableGroup | null | undefined): GroupHeaderListItem {
    let title = "";
    switch (group?.key) {
      case "1":
        title = this.i18n("statistics.heats");
        break;
      case "2":
        title = this.i18n("common.entries");
        break;
      case "3":
        title = this.i18n("statistics.races");
        break;
      case "4":
        title = this.i18n("statistics.medals");
        break;
      case "5":
        title = this.i18n("statistics.athletes");
        break;
    }
    return new GroupHeaderListItem({
      title: title
    });
  }

  /**
   * Updates the statistics table's busy indicator if the table is available.
   *
   * @param busy - Whether the table should display its busy indicator.
   */
  private setBusy(busy: boolean): void {
    this.statisticsTable?.setBusy(busy);
  }
}
