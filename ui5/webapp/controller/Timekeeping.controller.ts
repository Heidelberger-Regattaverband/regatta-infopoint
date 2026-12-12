import Button, { Button$PressEvent } from "sap/m/Button";
import { ComboBox$ChangeEvent } from "sap/m/ComboBox";
import { ComboBoxBase$LoadItemsEvent } from "sap/m/ComboBoxBase";
import InstanceManager from "sap/m/InstanceManager";
import type { ListBase$UpdateFinishedEvent } from "sap/m/ListBase";
import MessageBox from "sap/m/MessageBox";
import Table from "sap/m/Table";
import Control from "sap/ui/core/Control";
import { Route$MatchedEvent } from "sap/ui/core/routing/Route";
import BindingMode from "sap/ui/model/BindingMode";
import JSONModel from "sap/ui/model/json/JSONModel";
import ListBinding from "sap/ui/model/ListBinding";
import Formatter from "../model/Formatter";
import { ModelNames } from "../model/ModelNames";
import { Routes } from "../model/Routes";
import BaseController from "./Base.controller";

const SPLIT_START = "Start";
const SPLIT_FINISH = "Finish";
type TimekeepingSplit = typeof SPLIT_START | typeof SPLIT_FINISH;

/** Timestamp payload serialized by the Rust timekeeping endpoint. */
interface TimekeepingTimestamp {
  time: string;
  split: TimekeepingSplit;
  heat_nr: number | null;
  bib: number | null;
  persisted: boolean;
}

interface TimestripPage {
  request_id: number;
  time_stamps: TimekeepingTimestamp[];
  next_before: string | null;
}

interface PageRequest {
  id: number;
  before: string | null;
  updates: Map<string, TimekeepingTimestamp | null>;
}

const PAGE_SIZE = 50;
const INITIAL_PAGE_STATE = { busy: false, latest: true };

type TimekeepingCommand =
  | { AddStart: { time: string } }
  | { AddFinish: { time: string } }
  | { RetryTimestamp: { time: string; split: TimekeepingSplit } }
  | { DeleteTimestamp: { time: string } }
  | { UpdateTimestamp: { time: string; heat_nr: number } }
  | { GetTimestrip: null }
  | { GetTimestripPage: { before: string | null; request_id: number } }
  | { GetHeatsReadyToStart: null };

type TimekeepingServerEvent =
  | { Error: { error: string } }
  | { AquariusConnectionStatus: { connected: boolean } }
  | { AquariusHeats: { heats: unknown[] } }
  | { Timestamp: { timestamp: TimekeepingTimestamp } }
  | { TimestampDeleted: { time: string } }
  | { TimeStrip: { time_stamps: TimekeepingTimestamp[] } }
  | { TimeStripPage: TimestripPage }
  | { TimeStripPageError: { request_id: number; error: string } }
  | { HeatsReadyToStart: { heats: unknown[] } };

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
  private static readonly PAGE_MODEL = "timestripPage";

  readonly formatter: Formatter = Formatter;
  private table: Table;
  private socket?: WebSocket;
  private statusButton?: Button;
  // Retain captures until persistence is confirmed; never replay them automatically after reconnecting.
  private readonly unconfirmedCaptures = new Map<string, TimekeepingTimestamp>();
  private captureStorageKey?: string;
  // Reject legacy cached snapshots after a failed write; paged replies are fresh database reads.
  private timestripNeedsReload = false;
  private browsingOlder = false;
  private liveRowLimit = PAGE_SIZE;
  private pageLoadFailed = false;
  private nextBefore: string | null = null;
  private pageRequest?: PageRequest;
  private pageRequestId = 0;
  private viewVisible = false;
  private scrollRoot?: Element;
  private scrollTarget?: HTMLElement;
  private readonly scrollListener = (event: Event): void => this.onTableScroll(event);
  // Keep bound handlers stable for listener registration and removal.
  private readonly keyListener: (event: KeyboardEvent) => void = this.onKeyDown.bind(this);
  private readonly keyUpListener: (event: KeyboardEvent) => void = this.onKeyUp.bind(this);
  private readonly captureKeysDown = new Set<string>();

  /** Registers timekeeping models, visibility-scoped keyboard shortcuts, and route connection. */
  onInit(): void {
    this.table = this.byId("timestripTable") as Table;
    this.statusButton = this.byId("timekeepingStatusButton") as Button;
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
    super.setViewModel(
      new JSONModel({ ...INITIAL_PAGE_STATE }).setDefaultBindingMode(BindingMode.OneWay),
      TimekeepingController.PAGE_MODEL
    );
    super
      .getRouter()
      ?.getRoute(Routes.Timekeeping)
      ?.attachMatched((_: Route$MatchedEvent) => {
        this.connect();
      }, this);
  }

  /** Releases the visible view's resources on destruction and runs any implemented base cleanup. */
  onExit(): void {
    this.onBeforeHide();
    super.onExit?.();
  }

  private onBeforeShow(): void {
    this.viewVisible = true;
    this.attachTableScrolling();
    globalThis.addEventListener("keydown", this.keyListener, true);
    globalThis.addEventListener("keyup", this.keyUpListener, true);
  }

  /** Removes timekeeping shortcuts and closes the socket when the page is hidden. */
  private onBeforeHide(): void {
    this.viewVisible = false;
    this.detachTableScrolling();
    globalThis.removeEventListener("keydown", this.keyListener, true);
    globalThis.removeEventListener("keyup", this.keyUpListener, true);
    this.captureKeysDown.clear();
    this.disconnect();
  }

  onNavBack(): void {
    super.navToStartPage();
  }

  onStatusButtonPress(): void {
    this.connect();
  }

  onStartButtonPress(): void {
    this.captureTimestamp(SPLIT_START);
  }

  onFinishButtonPress(): void {
    this.captureTimestamp(SPLIT_FINISH);
  }

  /**
   * Requests a fresh timestrip snapshot over the current socket.
   *
   * @param _event - Refresh-button press event; unused because the command needs no source-specific arguments.
   */
  onRefreshButtonPress(_event: Button$PressEvent): void {
    this.requestTimestripPage(null);
  }

  onAfterRendering(): void {
    if (this.viewVisible) {
      this.attachTableScrolling();
    }
  }

  /** Fill unusually tall viewports so users can reach the next page by scrolling. */
  onTimestripUpdateFinished(_event: ListBase$UpdateFinishedEvent): void {
    const table = this.table.getDomRef();
    const loadedRows = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData().length;
    if (
      !this.scrollRoot ||
      !table?.getClientRects().length ||
      this.pageRequest ||
      this.pageLoadFailed ||
      this.nextBefore === null ||
      this.table.getItems().length < loadedRows
    ) {
      return;
    }
    const parent = this.findTableScrollContainer();
    if (parent && parent.clientHeight > 0 && parent.scrollHeight <= parent.clientHeight) {
      this.scrollTarget = parent;
      this.loadOlderTimestamps();
    }
  }

  private findTableScrollContainer(): HTMLElement | undefined {
    const root = this.scrollRoot ?? super.getView()?.getDomRef();
    for (let parent = this.table.getDomRef()?.parentElement; root && parent && root.contains(parent); parent = parent.parentElement) {
      const overflow = globalThis.getComputedStyle(parent).overflowY;
      if (overflow === "auto" || overflow === "scroll") {
        return parent;
      }
    }
    return undefined;
  }

  private attachTableScrolling(): void {
    this.detachTableScrolling();
    this.scrollRoot = super.getView()?.getDomRef() ?? undefined;
    this.scrollRoot?.addEventListener("scroll", this.scrollListener, { capture: true, passive: true });
  }

  private detachTableScrolling(): void {
    this.scrollRoot?.removeEventListener("scroll", this.scrollListener, true);
    this.scrollRoot = undefined;
    this.scrollTarget = undefined;
  }

  private onTableScroll(event: Event): void {
    const target = event.target;
    const table = this.table.getDomRef();
    if (
      !(target instanceof Element) ||
      !this.scrollRoot?.contains(target) ||
      !table ||
      !target.contains(table) ||
      !table.getClientRects().length
    ) {
      return;
    }
    const scroll = target as HTMLElement;
    this.scrollTarget = scroll;
    if (scroll.scrollTop > 0 && !this.browsingOlder) {
      this.browsingOlder = true;
      this.setPageState({ latest: false });
    }
    const loadedRows = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData().length;
    if (
      this.table.getItems().length >= loadedRows &&
      scroll.clientHeight > 0 &&
      scroll.scrollHeight > scroll.clientHeight &&
      scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 100
    ) {
      this.loadOlderTimestamps();
    }
  }

  private loadOlderTimestamps(): void {
    if (!this.pageRequest && !this.pageLoadFailed && this.nextBefore !== null) {
      this.requestTimestripPage(this.nextBefore);
    }
  }

  onLatestPage(_event: Button$PressEvent): void {
    if (!this.pageRequest) {
      this.requestTimestripPage(null);
    }
  }

  private setPageState(state: Partial<typeof INITIAL_PAGE_STATE>): void {
    const model = super.getViewJSONModel(TimekeepingController.PAGE_MODEL);
    model.setData({ ...model.getData(), ...state });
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
        : [...super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData(), ...page.time_stamps];
    for (const [key, update] of request.updates) {
      const index = rows.findIndex((timestamp) => this.timestampKey(timestamp.time) === key);
      if (update === null) {
        rows = rows.filter((timestamp) => this.timestampKey(timestamp.time) !== key);
      } else if (index >= 0) {
        rows[index] = update;
      } else if (request.before === null || this.belongsToLoadedRows(update, rows)) {
        rows.push(update);
      }
    }
    if (request.before === null) {
      // Public binding sort resets UI5's growing window without rebinding or
      // destroying the binding-owned row template. Rows are already sorted.
      (this.table.getBinding("items") as ListBinding | undefined)?.sort([]);
      if (this.scrollTarget) {
        this.scrollTarget.scrollTop = 0;
      }
    }
    this.pageRequest = undefined;
    if (request.before === null) {
      this.browsingOlder = false;
      this.liveRowLimit = PAGE_SIZE;
    } else if (!this.browsingOlder) {
      // Viewport filling keeps the view live, with a bounded window sized to
      // the prefetched rows. User scrolling, unlike filling, pauses prepending.
      this.liveRowLimit = Math.max(
        PAGE_SIZE,
        new Set(rows.filter((row) => row.persisted !== false).map((row) => this.timestampKey(row.time))).size
      );
    }
    this.nextBefore = page.next_before;
    this.timestripNeedsReload = false;
    this.setPageState({
      busy: false,
      latest: !this.browsingOlder
    });
    this.replaceTimestrip(rows);
  }

  private belongsToLoadedRows(timestamp: TimekeepingTimestamp, rows: TimekeepingTimestamp[]): boolean {
    const persisted = rows.filter((row) => row.persisted);
    if (!persisted.length) return false;
    return (
      persisted.some((row) => this.compareTimes(timestamp.time, row.time) >= 0) &&
      persisted.some((row) => this.compareTimes(timestamp.time, row.time) <= 0)
    );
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

  /** Manually retries the original capture without changing its confirmation state before acknowledgement. */
  onRetryTimestamp(event: Button$PressEvent): void {
    const timestamp = event.getSource().getBindingContext(TimekeepingController.TIMESTRIP_MODEL)?.getObject() as
      TimekeepingTimestamp | undefined;
    if (!timestamp?.time || timestamp.persisted) {
      return;
    }
    this.sendCommand({ RetryTimestamp: { time: timestamp.time, split: timestamp.split } });
  }

  /** Uses the same confirmation and acknowledgement flow for row buttons and keyboard deletion. */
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
   * Requests heats ready to start and resumes the combo box's suspended items binding.
   *
   * @param event - Lazy-load event whose source combo box provides the items binding to resume.
   */
  onLoadHeats(event: ComboBoxBase$LoadItemsEvent): void {
    this.sendCommand({ GetHeatsReadyToStart: null });
    const binding: ListBinding | undefined = event.getSource().getBinding("items") as ListBinding;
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
    const heatNr: string = (event.getParameter("value") || "").trim();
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

  /**
   * Replaces the timekeeping socket and requests the full timestrip once connected.
   * Only callbacks from the currently owned socket may update status or heat/timestamp models.
   */
  private connect() {
    this.disconnect();
    this.timestripNeedsReload = false;
    this.browsingOlder = false;
    this.liveRowLimit = PAGE_SIZE;
    this.pageLoadFailed = false;
    this.nextBefore = null;
    super.getViewJSONModel(TimekeepingController.PAGE_MODEL).setData({ ...INITIAL_PAGE_STATE });
    this.statusButton?.setIcon("sap-icon://disconnected");

    const location: Location = globalThis.location;
    const proto = location.protocol.startsWith("https") ? "wss" : "ws";

    console.debug("Connecting Timekeeping WebSocket ...");
    const socket = new WebSocket(`${proto}://${location.host}/api/timekeeping`);
    this.socket = socket;
    this.initializeCaptureStorage(socket);

    socket.onopen = (_event: Event) => {
      if (this.socket !== socket) {
        return;
      }
      this.requestTimestripPage(null);
      this.statusButton?.setIcon("sap-icon://connected");
      console.debug("Timekeeping WebSocket Connected");
    };
    socket.onclose = (_event: CloseEvent) => {
      if (this.socket !== socket) {
        return;
      }
      delete this.socket;
      this.pageRequest = undefined;
      this.setPageState({ busy: false });
      this.statusButton?.setIcon("sap-icon://disconnected");
      super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).setData({ connected: null });
      console.debug("Timekeeping WebSocket Disconnected");
    };
    socket.onmessage = (msgEvent: MessageEvent) => {
      if (this.socket !== socket) {
        return;
      }
      const data: TimekeepingServerEvent = JSON.parse(msgEvent.data);
      if ("Error" in data) {
        this.timestripNeedsReload = true;
        console.error("Timekeeping WebSocket error:", data.Error.error);
        super.showErrorMessageToast(data.Error.error);
      } else if ("AquariusConnectionStatus" in data) {
        super.getViewJSONModel(TimekeepingController.AQUARIUS_STATUS_MODEL).setData(data.AquariusConnectionStatus);
      } else if ("AquariusHeats" in data) {
        super.getViewJSONModel(TimekeepingController.AQUARIUS_HEATS_MODEL).setData(data.AquariusHeats.heats);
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
      } else if ("TimeStrip" in data) {
        if (!this.timestripNeedsReload && !this.browsingOlder) {
          this.replaceTimestrip(data.TimeStrip.time_stamps);
        }
      } else if ("HeatsReadyToStart" in data) {
        const heats = data.HeatsReadyToStart.heats;
        const heatsModel = super.getViewJSONModel(TimekeepingController.HEATS_MODEL);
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
    if (timestamp.persisted && this.unconfirmedCaptures.delete(key)) {
      this.storeUnconfirmedCaptures();
    }
    const timestripModel: JSONModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
    const existingTimestamps: TimekeepingTimestamp[] = (timestripModel.getData() || []).filter(
      (timestamp: TimekeepingTimestamp) => timestamp.persisted !== false
    );
    const timestampIndex: number = existingTimestamps.findIndex((t) => this.timestampKey(t.time) === key);
    if (timestamp.persisted) {
      this.pageRequest?.updates.set(key, timestamp);
    } else if (!this.unconfirmedCaptures.has(key)) {
      this.unconfirmedCaptures.set(key, timestamp);
      this.storeUnconfirmedCaptures();
    }
    if (timestamp.persisted && timestampIndex >= 0) {
      existingTimestamps[timestampIndex] = timestamp;
    } else if (
      timestamp.persisted &&
      (capture !== undefined || (!this.browsingOlder && !this.pageRequest?.before) || this.belongsToLoadedRows(timestamp, existingTimestamps))
    ) {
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
    if (!browsing && (this.nextBefore !== null || rows.length > this.liveRowLimit)) {
      this.nextBefore = rows[Math.min(rows.length, this.liveRowLimit) - 1]?.time ?? this.nextBefore;
    }
    if (!browsing) rows.splice(this.liveRowLimit);
    const unconfirmed = Array.from(this.unconfirmedCaptures.values()).reverse();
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
    const timestripModel: JSONModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
    const existingTimestamps: TimekeepingTimestamp[] = timestripModel.getData() || [];
    const key = this.timestampKey(time);
    this.pageRequest?.updates.set(key, null);
    if (this.unconfirmedCaptures.delete(key)) {
      this.storeUnconfirmedCaptures();
    }
    this.replaceTimestrip(existingTimestamps.filter((timestamp) => this.timestampKey(timestamp.time) !== key));
  }

  /** Normalizes trailing fractional zeros in UTC wire times without discarding sub-millisecond precision. */
  private timestampKey(time: string): string {
    return time.replace(/\.(\d+)Z$/, (_fraction, digits: string) => {
      const trimmed = digits.replace(/0+$/, "");
      return trimmed ? `.${trimmed}Z` : "Z";
    });
  }

  /** Resolve the regatta scope without delaying the existing connection/capture flow. */
  private initializeCaptureStorage(socket: WebSocket): void {
    if (this.captureStorageKey) {
      return;
    }
    const regattaId = super.getComponentJSONModel(ModelNames.Regatta).getData().id as number | undefined;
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

  /** Restore original captures for this regatta; login state is deliberately not part of the key. */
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
      this.replaceTimestrip(super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL).getData() || []);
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
    this.pageRequest = undefined;
    this.setPageState({ busy: false });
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
   * @param command - Protocol object containing a command name and its payload, such as `AddStart` or `GetTimestrip`.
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
    this.setPageState({ busy: false, latest: true });
    this.unconfirmedCaptures.set(this.timestampKey(time), timestamp);
    this.storeUnconfirmedCaptures();
    this.updateTimestamp(timestamp);
    const scroll = this.scrollTarget ?? this.findTableScrollContainer();
    if (scroll) {
      this.scrollTarget = scroll;
      scroll.scrollTop = 0;
    }
    this.sendCommand(split === SPLIT_START ? { AddStart: { time } } : { AddFinish: { time } });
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

  /** Prevents a handled key's release from activating a focused control, even if focus or Shift has changed. */
  private onKeyUp(event: KeyboardEvent): void {
    if (this.captureKeysDown.delete(event.code || event.key)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
}
