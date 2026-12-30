import Button, { Button$PressEvent } from "sap/m/Button";
import { ComboBox$ChangeEvent } from "sap/m/ComboBox";
import { ComboBoxBase$LoadItemsEvent } from "sap/m/ComboBoxBase";
import InstanceManager from "sap/m/InstanceManager";
import { InputBase$ChangeEvent } from "sap/m/InputBase";
import type { ListBase$SelectionChangeEvent } from "sap/m/ListBase";
import type { ListBase$UpdateFinishedEvent } from "sap/m/ListBase";
import type { ListBase$UpdateStartedEvent } from "sap/m/ListBase";
import MessageBox from "sap/m/MessageBox";
import ScrollContainer from "sap/m/ScrollContainer";
import Table from "sap/m/Table";
import Control from "sap/ui/core/Control";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import BindingMode from "sap/ui/model/BindingMode";
import JSONModel from "sap/ui/model/json/JSONModel";
import ListBinding from "sap/ui/model/ListBinding";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import type { Regatta } from "../model/generated/rest/Regatta";
import type { Split as TimekeepingSplit } from "../model/generated/timekeeping/Split";
import type { Timestamp as TimekeepingTimestamp } from "../model/generated/timekeeping/Timestamp";
import type { TimekeepingCommand } from "../model/generated/ws/TimekeepingCommand";
import type { TimekeepingServerEvent } from "../model/generated/ws/TimekeepingServerEvent";
import BaseController from "./Base.controller";

const SPLIT_START = "Start";
const SPLIT_FINISH = "Finish";
type TimestripPage = Extract<TimekeepingServerEvent, { TimeStripPage: unknown }>["TimeStripPage"];

interface PageRequest {
  id: number;
  before: string | null;
  updates: Map<string, TimekeepingTimestamp | null>;
}

const PAGE_SIZE = 50;
const INITIAL_PAGE_STATE = { busy: false, atTop: true, connected: false };

/**
 * Live timestrip and Aquarius heat view with WebSocket commands for start/finish timestamps and assignments.
 *
 * @namespace de.regatta_hd.infoportal.controller
 */
export default class TimekeepingController extends BaseController {
  private static readonly TIMESTRIP_MODEL: string = "timestrip";
  private static readonly AQUARIUS_HEATS_MODEL: string = "aquariusHeats";
  private static readonly AQUARIUS_STATUS_MODEL: string = "aquariusStatus";
  private static readonly HEATS_MODEL: string = "heats";
  private static readonly STARTED_HEATS_MODEL: string = "startedHeats";
  private static readonly PAGE_MODEL = "timestripPage";
  private static readonly HEAT_SEND_MODEL = "heatSend";

  readonly formatter: Formatter = Formatter;
  // The XML view's controls are assigned by UI5's onInit hook before event handlers run.
  private table!: Table;
  private timestripScroll!: ScrollContainer;
  private socket?: WebSocket;
  private statusButton: Button | undefined;
  // Retain captures until persistence is confirmed; never replay them automatically after reconnecting.
  private readonly unconfirmedCaptures = new Map<string, TimekeepingTimestamp>();
  private captureStorageKey?: string;
  private browsingOlder = false;
  private pageLoadFailed = false;
  private nextBefore: string | null = null;
  private pageRequest: PageRequest | undefined;
  private pageRequestId = 0;
  private sendingHeat: number | undefined;
  // Keep bound handlers stable for listener registration and removal.
  private readonly keyListener: (event: KeyboardEvent) => void = this.onKeyDown.bind(this);
  private readonly keyUpListener: (event: KeyboardEvent) => void = this.onKeyUp.bind(this);
  private readonly captureKeysDown = new Set<string>();

  /** Registers timekeeping models, visibility-scoped keyboard shortcuts, and route connection. */
  override onInit(): void {
    this.table = this.byId("timestripTable") as Table;
    this.timestripScroll = this.byId("timestripScroll") as ScrollContainer;
    // ScrollContainer has no scroll event; UI5 keeps this root listener across rerenders.
    this.timestripScroll.attachBrowserEvent("scroll", this.onTimestripScroll, this);
    this.statusButton = this.byId("timekeepingStatusButton") as Button | undefined;
    super.getView()?.addStyleClass(super.getContentDensityClass());
    super.getView()?.addEventDelegate({ onBeforeShow: this.onBeforeShow, onBeforeHide: this.onBeforeHide }, this);
    super.setViewModel(
      new JSONModel([]).setDefaultBindingMode(BindingMode.OneWay),
      TimekeepingController.TIMESTRIP_MODEL
    );
    super.setViewModel(new JSONModel(), TimekeepingController.AQUARIUS_HEATS_MODEL);
    super.setViewModel(
      new JSONModel({ connected: null }).setDefaultBindingMode(BindingMode.OneWay),
      TimekeepingController.AQUARIUS_STATUS_MODEL
    );
    super.setViewModel(new JSONModel(), TimekeepingController.HEATS_MODEL);
    super.setViewModel(new JSONModel(), TimekeepingController.STARTED_HEATS_MODEL);
    super.setViewModel(
      new JSONModel({ ...INITIAL_PAGE_STATE }).setDefaultBindingMode(BindingMode.OneWay),
      TimekeepingController.PAGE_MODEL
    );
    super.setViewModel(
      new JSONModel({ busy: false, hasSelection: false }).setDefaultBindingMode(BindingMode.OneWay),
      TimekeepingController.HEAT_SEND_MODEL
    );
    super
      .getRouter()
      ?.getRoute(Routes.Timekeeping)
      ?.attachMatched((_: Route$MatchedEvent) => {
        this.connect();
      }, this);
  }

  /** Releases the visible view's resources on destruction and runs any implemented base cleanup. */
  override onExit(): void {
    this.timestripScroll.detachBrowserEvent("scroll", this.onTimestripScroll, this);
    this.onBeforeHide();
    super.onExit?.();
  }

  /** Registers capture-phase key listeners while the timekeeping page is visible. */
  private onBeforeShow(): void {
    globalThis.addEventListener("keydown", this.keyListener, true);
    globalThis.addEventListener("keyup", this.keyUpListener, true);
  }

  /** Removes timekeeping shortcuts and closes the socket when the page is hidden. */
  private onBeforeHide(): void {
    globalThis.removeEventListener("keydown", this.keyListener, true);
    globalThis.removeEventListener("keyup", this.keyUpListener, true);
    this.captureKeysDown.clear();
    this.disconnect();
  }

  /** Returns to the launchpad. */
  onNavBack(): void {
    super.navToStartPage();
  }

  /** Replaces the timekeeping connection and requests a timestrip when it opens. */
  onStatusButtonPress(): void {
    this.connect();
  }

  /** Captures and buffers the current start timestamp before attempting to send it. */
  onStartButtonPress(): void {
    this.captureTimestamp(SPLIT_START);
  }

  /** Captures and buffers the current finish timestamp before attempting to send it. */
  onFinishButtonPress(): void {
    this.captureTimestamp(SPLIT_FINISH);
  }

  /**
   * Requests a fresh latest timestrip page over the current socket.
   *
   * @param _event - Refresh-button press event; unused because the command needs no source-specific arguments.
   */
  onRefreshButtonPress(_event: Button$PressEvent): void {
    this.requestTimestripPage(null);
  }

  /**
   * Updates send-button selection state after user selection or a timestrip binding update.
   *
   * @param _event - Selection-change or update-finished event; the table provides its current selection.
   */
  onTimestripSelectionChange(_event: ListBase$SelectionChangeEvent | ListBase$UpdateFinishedEvent): void {
    super
      .getViewJSONModel(TimekeepingController.HEAT_SEND_MODEL)
      .setProperty("/hasSelection", Boolean(this.table.getSelectedItem()));
  }

  /**
   * Confirms submission of all saved timestamps for the selected row's heat, not just the loaded page.
   *
   * @param _event - Toolbar-button press event; the selected table row identifies the heat.
   */
  onSendHeat(_event: Button$PressEvent): void {
    if (this.sendingHeat !== undefined || InstanceManager.hasOpenDialog()) return;
    const timestamp = this.table
      .getSelectedItem()
      ?.getBindingContext(TimekeepingController.TIMESTRIP_MODEL)
      ?.getObject() as TimekeepingTimestamp | undefined;
    const heatNr = timestamp?.heat_nr;
    if (!timestamp?.persisted || heatNr === null || heatNr === undefined || heatNr < 1) {
      super.showErrorMessageToast(super.i18n("timekeeping.sendHeat.selectHeat"));
      return;
    }
    if (super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).getProperty("/connected") !== true) {
      super.showErrorMessageToast(super.i18n("timekeeping.aquarius.disconnected"));
      return;
    }
    const socket = this.socket;
    MessageBox.confirm(super.i18n("timekeeping.sendHeat.message", [String(heatNr)]), {
      title: super.i18n("timekeeping.sendHeat.title"),
      emphasizedAction: MessageBox.Action.CANCEL,
      initialFocus: MessageBox.Action.CANCEL,
      actions: [MessageBox.Action.OK, MessageBox.Action.CANCEL],
      onClose: (action: string | null) => {
        if (action !== MessageBox.Action.OK || this.socket !== socket || this.sendingHeat !== undefined) return;
        if (this.sendCommand({ SendHeat: { heat_nr: heatNr } })) {
          this.sendingHeat = heatNr;
          super.getViewJSONModel(TimekeepingController.HEAT_SEND_MODEL).setProperty("/busy", true);
        }
      }
    });
  }

  /** Clears submission state without changing or discarding any saved timestamps. */
  private resetHeatSend(): void {
    this.sendingHeat = undefined;
    super.getViewJSONModel(TimekeepingController.HEAT_SEND_MODEL).setProperty("/busy", false);
  }

  /** Lost WebSocket replies leave delivery uncertain; the operator must inspect Aquarius before retrying. */
  private interruptHeatSend(): void {
    if (this.sendingHeat !== undefined) {
      super.showErrorMessageToast(super.i18n("timekeeping.sendHeat.connectionLost"));
    }
    this.resetHeatSend();
  }

  private onTimestripScroll(event: Event): void {
    this.setPageState({ atTop: (event.currentTarget as HTMLElement).scrollTop <= 0 });
  }

  /** Fetch before a growing request exhausts the rows already loaded in JSONModel. */
  onTimestripUpdateStarted(event: ListBase$UpdateStartedEvent): void {
    if (event.getParameter("reason") !== "Growing" || this.socket?.readyState !== WebSocket.OPEN) {
      return;
    }
    this.browsingOlder = true;
    const loadedRows = (
      super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData() as TimekeepingTimestamp[]
    ).length;
    if ((event.getParameter("actual") ?? 0) + this.table.getGrowingThreshold() >= loadedRows) {
      this.loadOlderTimestamps();
    }
  }

  private loadOlderTimestamps(): void {
    if (!this.pageRequest && !this.pageLoadFailed && this.nextBefore !== null) {
      this.requestTimestripPage(this.nextBefore);
    }
  }

  onLatestPage(_event: Button$PressEvent): void {
    this.resetTimestripView();
    if (!this.pageRequest) {
      this.requestTimestripPage(null);
    }
  }

  private resetTimestripView(): void {
    // Public binding sort resets growing without destroying the binding-owned template.
    (this.table.getBinding("items") as ListBinding | undefined)?.sort([]);
    this.timestripScroll.scrollTo(0, 0, 0);
    this.setPageState({ atTop: true });
  }

  private setPageState(state: Partial<typeof INITIAL_PAGE_STATE>): void {
    const model = super.getViewJSONModel(TimekeepingController.PAGE_MODEL);
    model.setData({ ...(model.getData() as typeof INITIAL_PAGE_STATE), ...state });
  }

  private requestTimestripPage(before: string | null): void {
    const id = ++this.pageRequestId;
    this.pageRequest = { id, before, updates: new Map() };
    this.pageLoadFailed = false;
    this.setPageState({ busy: true });
    if (!this.sendCommand({ GetTimestripPage: { before, request_id: id } })) {
      this.pageRequest = undefined;
      this.pageLoadFailed = true;
      this.setPageState({ busy: false });
    }
  }

  private applyTimestripPage(page: TimestripPage): void {
    const request = this.pageRequest;
    if (request?.id !== page.request_id) {
      return;
    }
    let rows =
      request.before === null
        ? [...page.time_stamps]
        : [
            ...(super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData() as TimekeepingTimestamp[]),
            ...page.time_stamps
          ];
    for (const [key, update] of request.updates) {
      const index = rows.findIndex((timestamp) => this.timestampKey(timestamp.time) === key);
      if (update === null) {
        rows = rows.filter((timestamp) => this.timestampKey(timestamp.time) !== key);
      } else if (index >= 0) {
        rows[index] = update;
      } else {
        rows.push(update);
      }
    }
    if (request.before === null) {
      this.resetTimestripView();
    }
    this.pageRequest = undefined;
    if (request.before === null) {
      this.browsingOlder = false;
    }
    this.nextBefore = page.next_before;
    this.setPageState({ busy: false });
    this.replaceTimestrip(rows);
  }

  /** Compare UTC wire values without rounding away sub-millisecond precision. */
  private compareTimes(left: string, right: string): number {
    const sortable = (time: string) =>
      time.replace(/(?:\.(\d+))?Z$/, (_match, fraction: string = "") => `.${fraction.padEnd(9, "0")}Z`);
    const a = sortable(left);
    const b = sortable(right);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /**
   * After confirmation, requests deletion. The row stays until the server confirms successful persistence.
   *
   * @param event - Delete-button press event whose binding context identifies the timestamp's time key.
   */
  onDeleteTimestamp(event: Button$PressEvent): void {
    const timestamp = event.getSource().getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    this.confirmDeleteTimestamp(timestamp);
  }

  /**
   * Manually retries the original capture without changing its confirmation state before acknowledgement.
   *
   * @param event - Retry-button press event whose binding context identifies an unpersisted timestamp.
   */
  onRetryTimestamp(event: Button$PressEvent): void {
    const timestamp = event.getSource().getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    if (!timestamp?.time || timestamp.persisted) {
      return;
    }
    this.sendCommand({ RetryTimestamp: { time: timestamp.time, split: timestamp.split } });
  }

  /**
   * Uses the same confirmation and acknowledgement flow for row buttons and keyboard deletion.
   * Missing timestamps are ignored; unpersisted timestamps cannot be deleted through this flow.
   *
   * @param timestamp - Selected persisted timestamp to confirm for deletion, if any.
   */
  private confirmDeleteTimestamp(timestamp?: TimekeepingTimestamp): void {
    if (!timestamp?.time) {
      return;
    }
    if (!timestamp.persisted) {
      super.showErrorMessageToast(super.i18n("timekeeping.deleteTimestamp.unconfirmed"));
      return;
    }
    const { time, split } = timestamp;
    const splitLabel = super.i18n(split === SPLIT_START ? "common.start" : "common.finish");
    MessageBox.confirm(super.i18n("timekeeping.deleteTimestamp.message", [Formatter.timestamp(time), splitLabel]), {
      title: super.i18n("timekeeping.deleteTimestamp.title"),
      emphasizedAction: MessageBox.Action.CANCEL,
      initialFocus: MessageBox.Action.CANCEL,
      actions: [MessageBox.Action.OK, MessageBox.Action.CANCEL],
      onClose: (action: string | null) => {
        if (action === MessageBox.Action.OK) {
          this.sendCommand({ DeleteTimestamp: { time } });
        }
      }
    });
  }

  /**
   * Requests seeded heats for Start rows or started heats for Finish rows.
   *
   * @param event - Lazy-load event whose source combo box provides the items binding to resume.
   */
  onLoadHeats(event: ComboBoxBase$LoadItemsEvent): void {
    const timestamp = event.getSource().getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    if (!timestamp) return;
    this.sendCommand(timestamp.split === SPLIT_FINISH ? "GetHeatsStarted" : "GetHeatsReadyToStart");
    const binding = event.getSource().getBinding("items") as ListBinding | undefined;
    if (binding) {
      binding.resume();
    } else {
      console.warn("Failed to load heats for timestrip item: No binding found on ComboBox items aggregation");
    }
  }

  /**
   * Sends a validated heat assignment, keeping the displayed value unchanged until server acknowledgement.
   *
   * @param event - Combo-box change event providing the entered heat number and timestamp binding context.
   */
  onHeatChange(event: ComboBox$ChangeEvent): void {
    const heatNr = (event.getParameters().value || "").trim();
    const source = event.getSource();
    const timestamp = source.getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    if (!timestamp) {
      return;
    }
    const confirmedValue = String(timestamp.heat_nr ?? "");
    source.setSelectedKey(confirmedValue);
    source.setValue(confirmedValue);
    const number = Number(heatNr);
    if (!/^\d+$/.test(heatNr) || number < 1 || number > 32767) {
      super.showErrorMessageToast(super.i18n("timekeeping.invalidHeat"));
      return;
    }
    this.sendCommand({ UpdateTimestamp: { time: timestamp.time, heat_nr: number } });
  }

  /** Sends an entered bib, keeping the last confirmed value until acknowledgement. */
  onBibChange(event: InputBase$ChangeEvent): void {
    const source = event.getSource();
    const timestamp = source.getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    if (!timestamp) return;
    const value = (event.getParameter("value") ?? "").trim();
    source.setValue(String(timestamp.bib ?? ""));
    const heatNr = timestamp.heat_nr;
    if (!timestamp.persisted || timestamp.split !== SPLIT_FINISH || heatNr === null || heatNr < 1) {
      super.showErrorMessageToast(super.i18n("timekeeping.selectHeatFirst"));
      return;
    }
    const bib = Number(value);
    if (!/^\d+$/.test(value) || bib > 32767) {
      super.showErrorMessageToast(super.i18n("timekeeping.invalidBib"));
      return;
    }
    this.sendCommand({ UpdateTimestamp: { time: timestamp.time, heat_nr: heatNr, bib } });
  }

  /**
   * Replaces the timekeeping socket and requests the full timestrip once connected.
   * Only callbacks from the currently owned socket may update status or heat/timestamp models.
   */
  private connect() {
    this.disconnect();
    this.browsingOlder = false;
    this.pageLoadFailed = false;
    this.nextBefore = null;
    this.setPageState({ busy: false });
    this.statusButton?.setIcon("sap-icon://disconnected");

    const location = globalThis.location;
    const proto = location.protocol.startsWith("https") ? "wss" : "ws";

    console.debug("Connecting Timekeeping WebSocket ...");
    const socket = new WebSocket(`${proto}://${location.host}/api/timekeeping`);
    this.socket = socket;
    this.initializeCaptureStorage(socket);

    socket.onopen = (_event: Event) => {
      if (this.socket !== socket) {
        return;
      }
      this.setPageState({ connected: true });
      this.requestTimestripPage(null);
      this.statusButton?.setIcon("sap-icon://connected");
      console.debug("Timekeeping WebSocket Connected");
    };
    socket.onclose = (_event: CloseEvent) => {
      if (this.socket !== socket) {
        return;
      }
      delete this.socket;
      this.interruptHeatSend();
      this.pageRequest = undefined;
      this.setPageState({ busy: false, connected: false });
      this.statusButton?.setIcon("sap-icon://disconnected");
      super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).setData({ connected: null });
      console.debug("Timekeeping WebSocket Disconnected");
    };
    socket.onmessage = (msgEvent: MessageEvent<string>) => {
      if (this.socket !== socket) {
        return;
      }
      const data = JSON.parse(msgEvent.data) as TimekeepingServerEvent;
      if ("Error" in data) {
        console.error("Timekeeping WebSocket error:", data.Error.error);
        super.showErrorMessageToast(data.Error.error);
      } else if ("AquariusConnectionStatus" in data) {
        super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).setData(data.AquariusConnectionStatus);
      } else if ("AquariusHeats" in data) {
        super.getViewJSONModel(TimekeepingController.AQUARIUS_HEATS_MODEL).setData(data.AquariusHeats.heats);
      } else if ("HeatSent" in data) {
        if (this.sendingHeat === data.HeatSent.heat_nr) {
          this.resetHeatSend();
          super.showInfoMessageToast(
            super.i18n("timekeeping.sendHeat.sent", [
              String(data.HeatSent.heat_nr),
              String(data.HeatSent.timestamps_sent)
            ])
          );
        }
      } else if ("HeatSendError" in data) {
        if (this.sendingHeat === data.HeatSendError.heat_nr) {
          if (data.HeatSendError.error !== "InProgress") this.resetHeatSend();
          super.showErrorMessageToast(
            super.i18n(`timekeeping.sendHeat.error.${data.HeatSendError.error}`, [
              String(data.HeatSendError.heat_nr),
              String(data.HeatSendError.timestamps_sent ?? "")
            ])
          );
        }
      } else if ("Timestamp" in data) {
        this.updateTimestamp(data.Timestamp.timestamp);
        if (
          data.Timestamp.timestamp.persisted &&
          !this.unconfirmedCaptures.has(this.timestampKey(data.Timestamp.timestamp.time))
        ) {
          super.showInfoMessageToast(super.i18n("timekeeping.timestampConfirmed"));
        }
      } else if ("TimestampDeleted" in data) {
        this.deleteTimestamp(data.TimestampDeleted.time);
        super.showInfoMessageToast(super.i18n("timekeeping.timestampDeleted"));
      } else if ("TimeStripPage" in data) {
        this.applyTimestripPage(data.TimeStripPage);
      } else if ("TimeStripPageError" in data) {
        if (this.pageRequest?.id === data.TimeStripPageError.request_id) {
          this.pageRequest = undefined;
          this.pageLoadFailed = true;
          this.setPageState({ busy: false });
          super.showErrorMessageToast(data.TimeStripPageError.error);
        }
      } else if ("HeatsReadyToStart" in data) {
        const heats = data.HeatsReadyToStart.heats;
        const heatsModel = super.getViewJSONModel(TimekeepingController.HEATS_MODEL);
        heatsModel.setSizeLimit(Math.max(1, heats.length));
        heatsModel.setData(heats);
      } else if ("HeatsStarted" in data) {
        const heats = data.HeatsStarted.heats;
        const heatsModel = super.getViewJSONModel(TimekeepingController.STARTED_HEATS_MODEL);
        heatsModel.setSizeLimit(Math.max(1, heats.length));
        heatsModel.setData(heats);
      } else {
        console.warn(`Received unknown Timekeeping WebSocket event type: ${JSON.stringify(data)}`);
      }
    };
  }

  /**
   * Replaces a timestamp with the same time key, or prepends a newly received timestamp to the timestrip.
   *
   * @param timestamp - Incoming backend timestamp whose `time` field identifies the existing row, if any.
   */
  private updateTimestamp(timestamp: TimekeepingTimestamp): void {
    const key = this.timestampKey(timestamp.time);
    const capture = this.unconfirmedCaptures.get(key);
    if (timestamp.persisted && capture && capture.split !== timestamp.split) {
      return;
    }
    const timestripModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
    const existingTimestamps = ((timestripModel.getData() as TimekeepingTimestamp[] | undefined) || []).filter(
      (timestamp) => timestamp.persisted !== false
    );
    const timestampIndex = existingTimestamps.findIndex((t) => this.timestampKey(t.time) === key);
    if (timestamp.persisted && timestampIndex < 0 && !capture && (this.browsingOlder || this.pageRequest?.before)) {
      return;
    }
    if (timestamp.persisted && this.unconfirmedCaptures.delete(key)) {
      this.storeUnconfirmedCaptures();
    }
    if (timestamp.persisted) {
      this.pageRequest?.updates.set(key, timestamp);
    } else if (!this.unconfirmedCaptures.has(key)) {
      this.unconfirmedCaptures.set(key, timestamp);
      this.storeUnconfirmedCaptures();
    }
    if (timestamp.persisted && timestampIndex >= 0) {
      existingTimestamps[timestampIndex] = timestamp;
    } else if (timestamp.persisted) {
      existingTimestamps.unshift(timestamp);
    }
    this.replaceTimestrip(existingTimestamps);
  }

  /**
   * Reconciles a server snapshot without dropping captures whose persistence has not been confirmed.
   *
   * @param timestamps - Server-side timestrip snapshot.
   */
  private replaceTimestrip(timestamps: TimekeepingTimestamp[]): void {
    let confirmed = false;
    for (const timestamp of timestamps) {
      if (timestamp.persisted) {
        const key = this.timestampKey(timestamp.time);
        if (this.unconfirmedCaptures.get(key)?.split === timestamp.split) {
          confirmed = this.unconfirmedCaptures.delete(key) || confirmed;
        }
      }
    }
    if (confirmed) {
      this.storeUnconfirmedCaptures();
    }
    const unique = new Map(
      timestamps
        .filter((timestamp) => timestamp.persisted !== false)
        .map((timestamp) => [this.timestampKey(timestamp.time), timestamp])
    );
    const rows = Array.from(unique.values()).sort((left, right) => this.compareTimes(right.time, left.time));
    const browsing = this.browsingOlder || !!this.pageRequest?.before;
    if (!browsing && (this.nextBefore !== null || rows.length > PAGE_SIZE)) {
      this.nextBefore = rows[Math.min(rows.length, PAGE_SIZE) - 1]?.time ?? this.nextBefore;
    }
    if (!browsing) rows.splice(PAGE_SIZE);
    const unconfirmed = Array.from(this.unconfirmedCaptures.values()).reverse();
    // An empty page has no selection, even before updateFinished fires.
    if (!unconfirmed.length && !rows.length) {
      super.getViewJSONModel(TimekeepingController.HEAT_SEND_MODEL).setProperty("/hasSelection", false);
    }
    super
      .getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL)
      .setData([
        ...unconfirmed,
        ...rows.filter((timestamp) => !this.unconfirmedCaptures.has(this.timestampKey(timestamp.time)))
      ]);
  }

  /**
   * Removes a timestamp only after the server acknowledges its successful deletion.
   *
   * @param time - The timestamp to be deleted.
   */
  private deleteTimestamp(time: string): void {
    const timestripModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
    const existingTimestamps = (timestripModel.getData() as TimekeepingTimestamp[] | undefined) || [];
    const key = this.timestampKey(time);
    this.pageRequest?.updates.set(key, null);
    if (this.unconfirmedCaptures.delete(key)) {
      this.storeUnconfirmedCaptures();
    }
    this.replaceTimestrip(existingTimestamps.filter((timestamp) => this.timestampKey(timestamp.time) !== key));
  }

  /**
   * Normalizes trailing fractional zeros in UTC wire times without discarding sub-millisecond precision.
   *
   * @param time - Timestamp string used as a capture/row identity key.
   * @returns The time with trailing fractional zeros before `Z` removed; other timestamp text remains unchanged.
   */
  private timestampKey(time: string): string {
    return time.replace(/\.(\d+)Z$/, (_fraction, digits: string) => {
      const trimmed = digits.replace(/0+$/, "");
      return trimmed ? `.${trimmed}Z` : "Z";
    });
  }

  /**
   * Resolves the regatta scope without delaying the existing connection/capture flow.
   * An asynchronous lookup restores captures only while the supplied socket is still owned by this controller.
   *
   * @param socket - Current connection used to reject an obsolete regatta-lookup completion.
   */
  private initializeCaptureStorage(socket: WebSocket): void {
    if (this.captureStorageKey) {
      return;
    }
    const regatta = super.getComponentJSONModel(ModelNames.Regatta).getData() as Partial<Regatta>;
    const regattaId = regatta.id;
    if (regattaId !== undefined) {
      this.restoreUnconfirmedCaptures(regattaId);
    } else {
      super.runAsync(
        super.getActiveRegatta().then((regatta) => {
          if (this.socket === socket) {
            this.restoreUnconfirmedCaptures(regatta.id);
          }
        }),
        "Failed to resolve the regatta for pending timekeeping captures"
      );
    }
  }

  /**
   * Restores original captures for this regatta; login state is deliberately not part of the key.
   * Current in-memory captures take precedence over restored captures with the same time key.
   *
   * @param regattaId - Backend regatta ID used to scope the session-storage capture buffer.
   */
  private restoreUnconfirmedCaptures(regattaId: number): void {
    const storageKey = `regatta-infopoint.timekeeping.pending.v1.${regattaId}`;
    try {
      const raw = globalThis.sessionStorage.getItem(storageKey);
      const stored: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(stored)) {
        throw new TypeError("Invalid pending timestamp buffer");
      }
      const restored: TimekeepingTimestamp[] = [];
      for (const entry of stored as unknown[]) {
        if (typeof entry !== "object" || entry === null) {
          throw new Error("Invalid pending timestamp");
        }
        const { time, split } = entry as Partial<TimekeepingTimestamp>;
        if (
          typeof time !== "string" ||
          !Number.isFinite(Date.parse(time)) ||
          (split !== SPLIT_START && split !== SPLIT_FINISH)
        ) {
          throw new Error("Invalid pending timestamp time or split");
        }
        restored.push({ time, split, heat_nr: null, bib: null, persisted: false });
      }
      const current = Array.from(this.unconfirmedCaptures.values());
      this.unconfirmedCaptures.clear();
      for (const timestamp of [...restored, ...current]) {
        this.unconfirmedCaptures.set(this.timestampKey(timestamp.time), timestamp);
      }
      this.captureStorageKey = storageKey;
      const timestripModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
      this.replaceTimestrip((timestripModel.getData() as TimekeepingTimestamp[] | undefined) || []);
      this.storeUnconfirmedCaptures();
    } catch (error) {
      console.error("Failed to restore pending timekeeping captures:", error);
      super.showErrorMessageToast(super.i18n("timekeeping.captureStorageFailed"));
    }
  }

  /** Store before sending; remove entries only after persistence acknowledgement. */
  private storeUnconfirmedCaptures(): void {
    try {
      if (!this.captureStorageKey) {
        throw new Error("The capture buffer's regatta is not available yet");
      }
      if (this.unconfirmedCaptures.size) {
        const captures = Array.from(this.unconfirmedCaptures.values(), ({ time, split }) => ({ time, split }));
        globalThis.sessionStorage.setItem(this.captureStorageKey, JSON.stringify(captures));
      } else {
        globalThis.sessionStorage.removeItem(this.captureStorageKey);
      }
    } catch (error) {
      console.error("Failed to store pending timekeeping captures:", error);
      super.showErrorMessageToast(super.i18n("timekeeping.captureStorageFailed"));
    }
  }

  /** Invalidates socket ownership and detaches callbacks before closing; safe to call more than once. */
  private disconnect() {
    this.interruptHeatSend();
    this.pageRequest = undefined;
    this.setPageState({ busy: false, connected: false });
    // Without the WebSocket, the server's Aquarius connection status is unknown.
    super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).setData({ connected: null });
    const socket = this.socket;
    if (socket) {
      delete this.socket;
      socket.onopen = null;
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      console.debug("Disconnecting Timekeeping WebSocket ...");
      socket.close();
    }
  }

  /**
   * Sends a JSON-encoded command only when connected; failed sends are reported rather than silently discarded.
   *
   * @param command - Protocol object containing a command name and its payload, such as `AddTimestamp` or `GetTimestripPage`.
   */
  private sendCommand(command: TimekeepingCommand): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      super.showErrorMessageToast(super.i18n("timekeeping.notConnected"));
      return false;
    }
    try {
      this.socket.send(JSON.stringify(command));
      return true;
    } catch (error) {
      console.error("Failed to send timekeeping command:", error);
      super.showErrorMessageToast(super.i18n("timekeeping.sendFailed"));
      return false;
    }
  }

  /**
   * Captures the current timestamp for the specified split and updates the unconfirmed captures map.
   *
   * @param split - Indicates whether the timestamp is for the start or finish split.
   */
  private captureTimestamp(split: TimekeepingSplit): void {
    const time = new Date().toISOString();
    const timestamp: TimekeepingTimestamp = { time, split, heat_nr: null, bib: null, persisted: false };
    // An explicit capture is a return to live timing, not a history update.
    // Keep an initial/latest read, but ignore an obsolete older-page reply.
    if (this.pageRequest?.before) {
      this.pageRequest = undefined;
    }
    this.browsingOlder = false;
    this.setPageState({ busy: false });
    this.unconfirmedCaptures.set(this.timestampKey(time), timestamp);
    this.storeUnconfirmedCaptures();
    this.updateTimestamp(timestamp);
    this.resetTimestripView();
    this.sendCommand({ AddTimestamp: { time, split } });
  }

  /**
   * Reserves Space/`+` for capture and Delete/Backspace for selected-row confirmation; editors and dialogs keep normal handling.
   *
   * @param event - Browser keyboard event used to choose the timestamp command and stop further key handling.
   */
  private onKeyDown(event: KeyboardEvent): void {
    const key = event.code || event.key;
    const isDeleteKey = event.key === "Delete" || event.key === "Backspace";
    if (event.repeat) {
      if (this.captureKeysDown.has(key)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (
      (event.key !== " " && event.key !== "+" && !isDeleteKey) ||
      event.defaultPrevented ||
      event.isComposing ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      (event.shiftKey && event.key !== "+") ||
      InstanceManager.hasOpenDialog() ||
      // MessageToast registers plain Popup instances here too; only interactive controls should block capture.
      InstanceManager.getOpenPopovers().some((popover) => popover instanceof Control)
    ) {
      return;
    }
    const target = event.target;
    const viewRoot = super.getView()?.getDomRef();
    if (
      !(target instanceof Element) ||
      (!viewRoot?.contains(target) && target !== document.body) ||
      target.closest(
        "input, textarea, select, [contenteditable]:not([contenteditable='false']), " +
          "[role='textbox'], [role='combobox'], [role='spinbutton'], [role='dialog']"
      )
    ) {
      return;
    }
    this.captureKeysDown.add(key);
    event.preventDefault();
    event.stopPropagation();
    if (isDeleteKey) {
      const timestamp = this.table
        .getSelectedItem()
        ?.getBindingContext(TimekeepingController.TIMESTRIP_MODEL)
        ?.getObject() as TimekeepingTimestamp | undefined;
      this.confirmDeleteTimestamp(timestamp);
    } else {
      this.captureTimestamp(event.key === " " ? SPLIT_FINISH : SPLIT_START);
    }
  }

  /**
   * Prevents a handled key's release from activating a focused control, even if focus or Shift has changed.
   *
   * @param event - Key-release event matched against the physical key code or fallback key value captured on keydown.
   */
  private onKeyUp(event: KeyboardEvent): void {
    if (this.captureKeysDown.delete(event.code || event.key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
}
