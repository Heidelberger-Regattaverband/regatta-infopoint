import Button, { Button$PressEvent } from "sap/m/Button";
import { ComboBox$ChangeEvent } from "sap/m/ComboBox";
import { ComboBoxBase$LoadItemsEvent } from "sap/m/ComboBoxBase";
import InstanceManager from "sap/m/InstanceManager";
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
import type { Regatta } from "../model/Types";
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

type TimekeepingCommand =
  | { AddStart: { time: string } }
  | { AddFinish: { time: string } }
  | { RetryTimestamp: { time: string; split: TimekeepingSplit } }
  | { DeleteTimestamp: { time: string } }
  | { UpdateTimestamp: { time: string; heat_nr: number } }
  | { GetTimestrip: null }
  | { GetHeatsReadyToStart: null };

type TimekeepingServerEvent =
  | { Error: { error: string } }
  | { AquariusConnectionStatus: { connected: boolean } }
  | { AquariusHeats: { heats: unknown[] } }
  | { Timestamp: { timestamp: TimekeepingTimestamp } }
  | { TimestampDeleted: { time: string } }
  | { TimeStrip: { time_stamps: TimekeepingTimestamp[] } }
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

  readonly formatter: Formatter = Formatter;
  // The XML view's table is assigned by UI5's onInit hook before event handlers run.
  private table!: Table;
  private socket?: WebSocket;
  private statusButton: Button | undefined;
  // Retain captures until persistence is confirmed; never replay them automatically after reconnecting.
  private readonly unconfirmedCaptures = new Map<string, TimekeepingTimestamp>();
  private captureStorageKey?: string;
  // Failed writes can mutate the server's cached strip. Refresh must open a new actor to reload the database.
  private timestripNeedsReload = false;
  // Keep bound handlers stable for listener registration and removal.
  private readonly keyListener: (event: KeyboardEvent) => void = this.onKeyDown.bind(this);
  private readonly keyUpListener: (event: KeyboardEvent) => void = this.onKeyUp.bind(this);
  private readonly captureKeysDown = new Set<string>();

  /** Registers timekeeping models, visibility-scoped keyboard shortcuts, and route connection. */
  override onInit(): void {
    this.table = this.byId("timestripTable") as Table;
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
    super
      .getRouter()
      ?.getRoute(Routes.Timekeeping)
      ?.attachMatched((_: Route$MatchedEvent) => {
        this.connect();
      }, this);
  }

  /** Releases the visible view's resources on destruction and runs any implemented base cleanup. */
  override onExit(): void {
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

  /** Returns to the launchpad and reduces the timestrip's growing threshold for the next visit. */
  onNavBack(): void {
    super.navToStartPage();
    // reduce table growing threshold to improve performance next time table is shown
    this.table.setGrowingThreshold(30);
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
   * Requests the current actor's timestrip snapshot, or reconnects after a server error for a database reload.
   * A normal snapshot request does not necessarily reload the database.
   *
   * @param _event - Refresh-button press event; unused because the command needs no source-specific arguments.
   */
  onRefreshButtonPress(_event: Button$PressEvent): void {
    if (this.timestripNeedsReload) {
      this.connect();
    } else {
      this.sendCommand({ GetTimestrip: null });
    }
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
   * Requests heats ready to start and resumes the combo box's suspended items binding.
   *
   * @param event - Lazy-load event whose source combo box provides the items binding to resume.
   */
  onLoadHeats(event: ComboBoxBase$LoadItemsEvent): void {
    this.sendCommand({ GetHeatsReadyToStart: null });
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

  /**
   * Replaces the timekeeping socket and requests the full timestrip once connected.
   * Only callbacks from the currently owned socket may update status or heat/timestamp models.
   */
  private connect() {
    this.disconnect();
    this.timestripNeedsReload = false;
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
      this.sendCommand({ GetTimestrip: null });
      this.statusButton?.setIcon("sap-icon://connected");
      console.debug("Timekeeping WebSocket Connected");
    };
    socket.onclose = (_event: CloseEvent) => {
      if (this.socket !== socket) {
        return;
      }
      delete this.socket;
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
      } else if ("TimeStrip" in data) {
        if (!this.timestripNeedsReload) {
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
    const timestripModel = super.getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL);
    const existingTimestamps = (timestripModel.getData() as TimekeepingTimestamp[] | undefined) || [];
    const timestampIndex = existingTimestamps.findIndex((t) => this.timestampKey(t.time) === key);
    if (timestampIndex >= 0) {
      existingTimestamps[timestampIndex] = timestamp;
    } else {
      existingTimestamps.unshift(timestamp);
    }
    timestripModel.setData(existingTimestamps);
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
    const unconfirmed = Array.from(this.unconfirmedCaptures.values()).reverse();
    super
      .getViewJSONModel(TimekeepingController.TIMESTRIP_MODEL)
      .setData([
        ...unconfirmed,
        ...timestamps.filter((timestamp) => !this.unconfirmedCaptures.has(this.timestampKey(timestamp.time)))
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
    if (this.unconfirmedCaptures.delete(key)) {
      this.storeUnconfirmedCaptures();
    }
    timestripModel.setData(existingTimestamps.filter((timestamp) => this.timestampKey(timestamp.time) !== key));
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
        throw new Error("Invalid pending timestamp buffer");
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
  private sendCommand(command: TimekeepingCommand): void {
    if (this.socket?.readyState !== WebSocket.OPEN) {
      super.showErrorMessageToast(super.i18n("timekeeping.notConnected"));
      return;
    }
    try {
      this.socket.send(JSON.stringify(command));
    } catch (error) {
      console.error("Failed to send timekeeping command:", error);
      super.showErrorMessageToast(super.i18n("timekeeping.sendFailed"));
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
    this.unconfirmedCaptures.set(this.timestampKey(time), timestamp);
    this.storeUnconfirmedCaptures();
    this.updateTimestamp(timestamp);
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
